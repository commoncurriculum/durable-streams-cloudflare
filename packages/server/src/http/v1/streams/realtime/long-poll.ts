import {
  HEADER_STREAM_CLOSED,
  HEADER_STREAM_NEXT_OFFSET,
  HEADER_STREAM_UP_TO_DATE,
  HEADER_STREAM_CURSOR,
  HEADER_STREAM_WRITE_TIMESTAMP,
  baseHeaders,
} from "../../../shared/headers";
import { errorResponse, ErrorCode } from "../../../shared/errors";
import { applyExpiryHeaders } from "../../../shared/expiry";
import {
  LONG_POLL_CACHE_SECONDS,
  LONGPOLL_STAGGER_MS,
  MAX_CHUNK_BYTES,
} from "../../../shared/limits";
import { logWarn } from "../../../../log";
import type { StreamMeta } from "../../../../storage/stream-do";
import { buildEtag } from "../shared/etag";
import { ZERO_OFFSET } from "../shared/offsets";
import type { StreamContext } from "../types";
import { generateResponseCursor } from "./cursor";

// The Durable Object's half of long-polling. It never waits: when there is no
// new data it hands the edge worker (middleware/long-poll-bridge.ts) a
// hibernatable WebSocket and goes to sleep. An object that waited itself would
// stay awake, and billed, for the whole poll.
//
// When data arrives, the object only says so. The edge worker lets more data
// gather, then asks for all of it at once, because each answer costs the reader
// another billed poll.

/** Tags the sockets that hold waiting long-polls, apart from SSE sockets. */
export const LONG_POLL_TAG = "long-poll";
const MAX_LONG_POLL_WAITERS = 10_000;
const LONG_POLL_RETRY_AFTER_SECONDS = 5;

/** What a waiting socket needs to be answered. Survives hibernation. */
type LongPollWaiter = {
  streamId: string;
  offset: number;
  cursor: string | null;
  cacheControl: string;
  /** The edge worker knows there is data, and will ask for it. */
  notified: boolean;
};

/**
 * What the object sends to the edge worker, as text frames.
 *
 * `ready`: there is an answer. The edge worker sends any message to get it.
 * `final` means that the stream is closed or gone, so no more data will come.
 * `answer`: the answer. Its body, if it has one, is the binary frame before it,
 * so an answer that has arrived is always complete.
 */
export type LongPollMessage =
  | { type: "ready"; staggerMs: number; final: boolean }
  | { type: "answer"; status: number; headers: [string, string][] };

export function buildLongPollHeaders(params: {
  meta: StreamMeta;
  nextOffsetHeader: string;
  upToDate: boolean;
  closedAtTail: boolean;
  cursor: string | null;
  writeTimestamp?: number;
}): Headers {
  const headers = baseHeaders({
    "Content-Type": params.meta.content_type,
    [HEADER_STREAM_NEXT_OFFSET]: params.nextOffsetHeader,
  });
  if (params.cursor) headers.set(HEADER_STREAM_CURSOR, params.cursor);
  if (params.upToDate) headers.set(HEADER_STREAM_UP_TO_DATE, "true");
  if (params.closedAtTail) headers.set(HEADER_STREAM_CLOSED, "true");
  if (params.writeTimestamp && params.writeTimestamp > 0) {
    headers.set(HEADER_STREAM_WRITE_TIMESTAMP, String(params.writeTimestamp));
  }
  applyExpiryHeaders(headers, params.meta);
  return headers;
}

/** Read from `offset` and build the 200, or a 204 when there is nothing new. */
async function readLongPollResponse(
  ctx: StreamContext,
  streamId: string,
  meta: StreamMeta,
  waiter: LongPollWaiter,
): Promise<Response> {
  const read = await ctx.readFromOffset(streamId, meta, waiter.offset, MAX_CHUNK_BYTES);
  if (read.error) return read.error;

  const headers = buildLongPollHeaders({
    meta,
    nextOffsetHeader: await ctx.encodeOffset(streamId, meta, read.nextOffset),
    upToDate: read.upToDate,
    closedAtTail: read.closedAtTail,
    cursor: generateResponseCursor(waiter.cursor),
    writeTimestamp: read.writeTimestamp,
  });

  if (!read.hasData) {
    headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 204, headers });
  }

  headers.set("Cache-Control", waiter.cacheControl);
  headers.set("ETag", buildEtag(streamId, waiter.offset, read.nextOffset, read.closedAtTail));
  return new Response(read.body, { status: 200, headers });
}

/**
 * Answer straight away when the client has catching up to do. Otherwise return
 * a 101 whose headers are the 204 to send if nothing arrives in time.
 */
// #region docs-long-poll-setup
export async function handleLongPoll(
  ctx: StreamContext,
  streamId: string,
  meta: StreamMeta,
  url: URL,
): Promise<Response> {
  const offsetParam = url.searchParams.get("offset");
  if (!offsetParam) return errorResponse(400, ErrorCode.OFFSET_REQUIRED, "offset is required");
  let cacheControl = `public, max-age=${LONG_POLL_CACHE_SECONDS}`;
  let offset: number;
  if (offsetParam === "now") {
    offset = meta.tail_offset;
    cacheControl = "no-store";
  } else {
    const resolved = await ctx.resolveOffset(
      streamId,
      meta,
      offsetParam === "-1" ? ZERO_OFFSET : offsetParam,
    );
    if (resolved.error) return resolved.error;
    offset = resolved.offset;
  }

  if (meta.closed === 1 && offset >= meta.tail_offset) {
    const headers = buildLongPollHeaders({
      meta,
      nextOffsetHeader: await ctx.encodeTailOffset(streamId, meta),
      upToDate: true,
      closedAtTail: true,
      cursor: null,
    });
    headers.set("Cache-Control", cacheControl);
    return new Response(null, { status: 204, headers });
  }
  // #endregion docs-long-poll-setup

  // #region docs-long-poll-immediate
  const waiter: LongPollWaiter = {
    streamId,
    offset,
    cursor: url.searchParams.get("cursor"),
    cacheControl,
    notified: false,
  };
  if (offset < meta.tail_offset) {
    const response = await readLongPollResponse(ctx, streamId, meta, waiter);
    // Only a client that is following along has a cursor. If it is one step
    // behind, a write landed between its polls. Waiting batches that write too.
    // Otherwise a busy stream would answer every poll at once.
    const following = waiter.cursor && response.headers.get(HEADER_STREAM_UP_TO_DATE) === "true";
    if (!following || response.status !== 200) return response;
  }
  // #endregion docs-long-poll-immediate

  // #region docs-long-poll-wait
  // At capacity, make clients back off. After a 204 they would poll again at
  // once, and each of those requests is billed.
  if (ctx.getWebSockets(LONG_POLL_TAG).length >= MAX_LONG_POLL_WAITERS) {
    const busy = errorResponse(503, ErrorCode.TOO_MANY_READERS, "too many waiting readers");
    busy.headers.set("Retry-After", String(LONG_POLL_RETRY_AFTER_SECONDS));
    return busy;
  }

  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  ctx.state.acceptWebSocket(server, [LONG_POLL_TAG]);
  server.serializeAttachment(waiter);

  // There may be data already, from before this socket could be found.
  await wakeLongPolls(ctx, streamId, [server]);

  const headers = buildLongPollHeaders({
    meta,
    nextOffsetHeader: await ctx.encodeOffset(streamId, meta, offset),
    upToDate: offset >= meta.tail_offset,
    closedAtTail: false,
    cursor: generateResponseCursor(waiter.cursor),
  });
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 101, webSocket: client, headers });
}
// #endregion docs-long-poll-wait

/**
 * Tell every waiting long-poll that a write, close or delete affects. The first
 * waiter gets no stagger, so its response is cached before the others reconnect.
 */
// #region docs-long-poll-wake
export async function wakeLongPolls(
  ctx: StreamContext,
  streamId: string,
  sockets: WebSocket[] = ctx.getWebSockets(LONG_POLL_TAG),
): Promise<void> {
  if (sockets.length === 0) return;

  const meta = await ctx.getStream(streamId);
  const final = !meta || meta.closed === 1;
  let woken = 0;
  for (const ws of sockets) {
    try {
      const waiter = ws.deserializeAttachment() as LongPollWaiter;
      if (waiter.notified) continue;
      if (!final && meta.tail_offset <= waiter.offset) continue;
      ws.serializeAttachment({ ...waiter, notified: true });
      send(ws, {
        type: "ready",
        staggerMs: woken === 0 ? 0 : Math.random() * LONGPOLL_STAGGER_MS,
        final,
      });
      woken += 1;
    } catch (e) {
      logWarn({ streamId, component: "long-poll-wake" }, "failed to wake long-poll", e);
    }
  }
}
// #endregion docs-long-poll-wake

/** The edge worker asked for its answer: send everything there is by now. */
// #region docs-long-poll-answer
export async function answerLongPoll(ctx: StreamContext, ws: WebSocket): Promise<void> {
  const waiter = ws.deserializeAttachment() as LongPollWaiter;
  const { streamId } = waiter;
  try {
    const meta = await ctx.getStream(streamId);
    const response = meta
      ? await readLongPollResponse(ctx, streamId, meta, waiter)
      : errorResponse(404, ErrorCode.STREAM_NOT_FOUND, "stream not found");
    const body = await response.arrayBuffer();
    if (body.byteLength > 0) ws.send(body);
    send(ws, { type: "answer", status: response.status, headers: [...response.headers] });
    ws.close(1000, "answered");
  } catch (e) {
    logWarn({ streamId, component: "long-poll-answer" }, "failed to answer long-poll", e);
    ws.close(1011, "answer error");
  }
}
// #endregion docs-long-poll-answer

function send(ws: WebSocket, message: LongPollMessage): void {
  ws.send(JSON.stringify(message));
}
