import {
  HEADER_SSE_DATA_ENCODING,
  HEADER_STREAM_CLOSED,
  HEADER_STREAM_NEXT_OFFSET,
  HEADER_STREAM_UP_TO_DATE,
  HEADER_STREAM_CURSOR,
  HEADER_STREAM_WRITE_TIMESTAMP,
  baseHeaders,
  isTextual,
} from "../../../shared/headers";
import { errorResponse, ErrorCode } from "../../../shared/errors";
import { logError, logWarn } from "../../../../log";
import { buildEtag } from "../shared/etag";
import { generateResponseCursor } from "./cursor";
import { base64Encode } from "../shared/encoding";
import {
  LONG_POLL_CACHE_SECONDS,
  LONGPOLL_STAGGER_MS,
  MAX_CHUNK_BYTES,
  SSE_BROADCAST_BATCH_SIZE,
} from "../../../shared/limits";
import { ZERO_OFFSET } from "../shared/offsets";
import { applyExpiryHeaders } from "../../../shared/expiry";
import type { StreamMeta } from "../../../../storage/stream-do";
import type { StreamContext } from "../types";

// ============================================================================
// WebSocket Types (Internal WS Bridge)
// ============================================================================

export type WsAttachment = {
  offset: number;
  contentType: string;
  useBase64: boolean;
  cursor: string;
  streamId: string;
};

export type WsDataMessage = {
  type: "data";
  payload: string;
  encoding?: "base64";
};

export type WsControlMessage = {
  type: "control";
  streamNextOffset: string;
  upToDate?: boolean;
  streamClosed?: boolean;
  streamCursor?: string;
  streamWriteTimestamp?: number;
};

// ============================================================================
// SSE Types
// ============================================================================

export type SseClient = {
  id: number;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  offset: number;
  contentType: string;
  useBase64: boolean;
  closed: boolean;
  cursor: string;
  closeTimer?: number;
};

export type SseState = {
  clients: Map<number, SseClient>;
  nextId: number;
};

// ============================================================================
// Long-Poll Types (Internal WS Bridge)
// ============================================================================

/** Tags the sockets that hold waiting long-polls, apart from SSE sockets. */
export const LONG_POLL_TAG = "long-poll";
export const MAX_LONG_POLL_WAITERS = 10_000;

export type LongPollAttachment = {
  offset: number;
  cursor: string | null;
  cacheControl: string;
};

/**
 * First frame sent to a waiting edge worker. When `hasBody` is set, one binary
 * frame with the response body follows.
 */
export type LongPollWakeMessage = {
  status: number;
  headers: [string, string][];
  hasBody: boolean;
  /** How long the edge worker holds the response, to spread out reconnects. */
  delayMs: number;
};

const textEncoder = new TextEncoder();

// ============================================================================
// SSE Event Builders
// ============================================================================

// #region docs-sse-data-event
export function buildSseDataEvent(payload: ArrayBuffer, useBase64: boolean): string {
  let output = "event: data\n";

  if (useBase64) {
    const encoded = base64Encode(new Uint8Array(payload));
    output += `data:${encoded}\n\n`;
    return output;
  }

  const text = new TextDecoder().decode(payload);
  const lines = text.split(/\r\n|\n|\r/);
  for (const line of lines) {
    output += `data:${line}\n`;
  }
  output += "\n";
  return output;
}
// #endregion docs-sse-data-event

// #region docs-sse-control-event
export function buildSseControlEvent(params: {
  nextOffset: string;
  upToDate: boolean;
  streamClosed: boolean;
  cursor: string;
  writeTimestamp?: number;
}): { payload: string; nextCursor: string | null } {
  const control: Record<string, unknown> = {
    streamNextOffset: params.nextOffset,
  };

  if (params.writeTimestamp && params.writeTimestamp > 0) {
    control.streamWriteTimestamp = params.writeTimestamp;
  }

  if (params.streamClosed) {
    control.streamClosed = true;
    return {
      payload: `event: control\n` + `data:${JSON.stringify(control)}\n\n`,
      nextCursor: null,
    };
  }

  const nextCursor = generateResponseCursor(params.cursor);
  control.streamCursor = nextCursor;
  if (params.upToDate) control.upToDate = true;

  return {
    payload: `event: control\n` + `data:${JSON.stringify(control)}\n\n`,
    nextCursor,
  };
}
// #endregion docs-sse-control-event

// ============================================================================
// Long-Poll Headers
// ============================================================================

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

// ============================================================================
// Long-Poll Handler
// ============================================================================

/** Read from `offset` and build the 200, or a 204 when there is nothing new. */
async function readLongPollResponse(
  ctx: StreamContext,
  streamId: string,
  meta: StreamMeta,
  waiter: LongPollAttachment,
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
 * Answer a long-poll straight away when there is something to say. Otherwise
 * accept a hibernatable WebSocket and return 101, so the edge worker holds the
 * client's request while this Durable Object sleeps. Waiting in here instead
 * would keep the object awake, and billed, for the whole poll.
 */
// #region docs-long-poll-setup
export async function handleLongPoll(
  ctx: StreamContext,
  streamId: string,
  meta: StreamMeta,
  url: URL,
  request: Request,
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
  const waiter: LongPollAttachment = {
    offset,
    cursor: url.searchParams.get("cursor"),
    cacheControl,
  };
  const immediate = await readLongPollResponse(ctx, streamId, meta, waiter);
  if (immediate.status !== 204) return immediate;
  // #endregion docs-long-poll-immediate

  // #region docs-long-poll-wait
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return errorResponse(426, ErrorCode.WEBSOCKET_UPGRADE_REQUIRED, "WebSocket upgrade required");
  }
  // At capacity: answer now and let the client poll again.
  if (ctx.getWebSockets(LONG_POLL_TAG).length >= MAX_LONG_POLL_WAITERS) return immediate;

  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  ctx.state.acceptWebSocket(server, [LONG_POLL_TAG]);
  server.serializeAttachment(waiter);

  // A write may have landed between the read above and accepting the socket.
  // Any later write finds the socket and wakes it.
  const current = await ctx.getStream(streamId);
  if (!current || current.tail_offset > offset || current.closed === 1) {
    server.serializeAttachment(null);
    server.close(1000, "answered");
    if (!current) return errorResponse(404, ErrorCode.STREAM_NOT_FOUND, "stream not found");
    return readLongPollResponse(ctx, streamId, current, waiter);
  }

  // The edge worker answers with these headers if the poll times out.
  return new Response(null, { status: 101, webSocket: client, headers: immediate.headers });
}
// #endregion docs-long-poll-wait

/**
 * Answer every waiting long-poll that a write, close or delete affects. The
 * edge worker applies the delay, so no timer keeps this object awake. The first
 * waiter gets none, so its response is cached before the others reconnect.
 */
// #region docs-long-poll-wake
export async function wakeLongPolls(ctx: StreamContext, streamId: string): Promise<void> {
  const sockets = ctx.getWebSockets(LONG_POLL_TAG);
  if (sockets.length === 0) return;

  const meta = await ctx.getStream(streamId);
  let woken = 0;
  for (const ws of sockets) {
    try {
      const waiter = ws.deserializeAttachment() as LongPollAttachment | null;
      if (!waiter) continue; // already answered
      if (meta && meta.tail_offset <= waiter.offset && meta.closed !== 1) continue;

      const response = meta
        ? await readLongPollResponse(ctx, streamId, meta, waiter)
        : errorResponse(404, ErrorCode.STREAM_NOT_FOUND, "stream not found");
      const body = await response.arrayBuffer();
      const message: LongPollWakeMessage = {
        status: response.status,
        headers: [...response.headers],
        hasBody: body.byteLength > 0,
        delayMs: woken === 0 ? 0 : Math.random() * LONGPOLL_STAGGER_MS,
      };
      ws.serializeAttachment(null);
      ws.send(JSON.stringify(message));
      if (message.hasBody) ws.send(body);
      ws.close(1000, "answered");
      woken += 1;
    } catch (e) {
      logWarn({ streamId, component: "long-poll-wake" }, "failed to wake long-poll", e);
      try {
        ws.close(1011, "wake error");
      } catch {
        /* already closed */
      }
    }
  }
}
// #endregion docs-long-poll-wake

// ============================================================================
// SSE Broadcast
// ============================================================================

// #region docs-broadcast-sse
export async function broadcastSse(
  ctx: StreamContext,
  streamId: string,
  meta: StreamMeta,
  contentType: string,
  payload: ArrayBuffer | null,
  nextOffset: number,
  streamClosed: boolean,
  writeTimestamp: number = 0,
): Promise<void> {
  if (!payload) return;

  const nextOffsetHeader = await ctx.encodeOffset(streamId, meta, nextOffset);
  const entries = Array.from(ctx.sseState.clients.values());

  // FIX-003: Batch broadcast with Promise.allSettled instead of sequential loop
  for (let i = 0; i < entries.length; i += SSE_BROADCAST_BATCH_SIZE) {
    const batch = entries.slice(i, i + SSE_BROADCAST_BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(async (client) => {
        if (client.closed) return;
        await writeSseData(client, payload, nextOffsetHeader, true, streamClosed, writeTimestamp);
        client.offset = nextOffset;
        if (streamClosed) {
          await closeSseClient(ctx, client);
        }
      }),
    );
    for (let j = 0; j < results.length; j++) {
      if (results[j].status === "rejected") {
        logWarn(
          { streamId, clientId: batch[j].id, component: "sse-broadcast" },
          "SSE broadcast write failed",
          (results[j] as PromiseRejectedResult).reason,
        );
        await closeSseClient(ctx, batch[j]);
      }
    }
  }
}
// #endregion docs-broadcast-sse

export async function broadcastSseControl(
  ctx: StreamContext,
  streamId: string,
  meta: StreamMeta,
  nextOffset: number,
  streamClosed: boolean,
  writeTimestamp: number = 0,
): Promise<void> {
  const nextOffsetHeader = await ctx.encodeOffset(streamId, meta, nextOffset);
  const entries = Array.from(ctx.sseState.clients.values());

  for (let i = 0; i < entries.length; i += SSE_BROADCAST_BATCH_SIZE) {
    const batch = entries.slice(i, i + SSE_BROADCAST_BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(async (client) => {
        if (client.closed) return;
        await writeSseControl(client, nextOffsetHeader, true, streamClosed, writeTimestamp);
        client.offset = nextOffset;
        if (streamClosed) {
          await closeSseClient(ctx, client);
        }
      }),
    );
    for (let j = 0; j < results.length; j++) {
      if (results[j].status === "rejected") {
        logWarn(
          { streamId, clientId: batch[j].id, component: "sse-broadcast" },
          "SSE control broadcast write failed",
          (results[j] as PromiseRejectedResult).reason,
        );
        await closeSseClient(ctx, batch[j]);
      }
    }
  }
}

export async function closeAllSseClients(ctx: StreamContext): Promise<void> {
  const entries = Array.from(ctx.sseState.clients.values());
  for (const client of entries) {
    await closeSseClient(ctx, client);
  }
}

async function closeSseClient(ctx: StreamContext, client: SseClient): Promise<void> {
  if (client.closed) return;
  client.closed = true;
  if (client.closeTimer) clearTimeout(client.closeTimer);
  try {
    await client.writer.close();
  } finally {
    ctx.sseState.clients.delete(client.id);
  }
}

async function writeSseData(
  client: SseClient,
  payload: ArrayBuffer,
  nextOffsetHeader: string,
  upToDate: boolean,
  streamClosed: boolean,
  writeTimestamp: number = 0,
): Promise<void> {
  const dataEvent = buildSseDataEvent(payload, client.useBase64);
  const control = buildSseControlEvent({
    nextOffset: nextOffsetHeader,
    upToDate,
    streamClosed,
    cursor: client.cursor,
    writeTimestamp,
  });
  if (control.nextCursor) client.cursor = control.nextCursor;
  await client.writer.write(textEncoder.encode(dataEvent + control.payload));
}

async function writeSseControl(
  client: SseClient,
  nextOffsetHeader: string,
  upToDate: boolean,
  streamClosed: boolean,
  writeTimestamp: number = 0,
): Promise<void> {
  const control = buildSseControlEvent({
    nextOffset: nextOffsetHeader,
    upToDate,
    streamClosed,
    cursor: client.cursor,
    writeTimestamp,
  });
  if (control.nextCursor) client.cursor = control.nextCursor;
  await client.writer.write(textEncoder.encode(control.payload));
}

// ============================================================================
// WebSocket Internal Bridge — Message Builders
// ============================================================================

export function buildWsDataMessage(payload: ArrayBuffer, useBase64: boolean): WsDataMessage {
  if (useBase64) {
    return {
      type: "data",
      payload: base64Encode(new Uint8Array(payload)),
      encoding: "base64",
    };
  }
  return {
    type: "data",
    payload: new TextDecoder().decode(payload),
  };
}

export function buildWsControlMessage(params: {
  nextOffset: string;
  upToDate: boolean;
  streamClosed: boolean;
  cursor: string;
  writeTimestamp?: number;
}): { message: WsControlMessage; nextCursor: string | null } {
  const msg: WsControlMessage = {
    type: "control",
    streamNextOffset: params.nextOffset,
  };

  if (params.writeTimestamp && params.writeTimestamp > 0) {
    msg.streamWriteTimestamp = params.writeTimestamp;
  }

  if (params.streamClosed) {
    msg.streamClosed = true;
    return { message: msg, nextCursor: null };
  }

  const nextCursor = generateResponseCursor(params.cursor);
  msg.streamCursor = nextCursor;
  if (params.upToDate) msg.upToDate = true;

  return { message: msg, nextCursor };
}

// ============================================================================
// WebSocket Internal Bridge — Upgrade Handler
// ============================================================================

export async function handleWsUpgrade(
  ctx: StreamContext,
  streamId: string,
  meta: StreamMeta,
  url: URL,
  request: Request,
): Promise<Response> {
  const upgradeHeader = request.headers.get("Upgrade");
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
    return errorResponse(426, ErrorCode.WEBSOCKET_UPGRADE_REQUIRED, "WebSocket upgrade required");
  }

  const offsetParam = url.searchParams.get("offset");
  if (!offsetParam) return errorResponse(400, ErrorCode.OFFSET_REQUIRED, "offset is required");

  let offset: number;
  if (offsetParam === "now") {
    offset = meta.tail_offset;
  } else {
    const resolved = await ctx.resolveOffset(
      streamId,
      meta,
      offsetParam === "-1" ? ZERO_OFFSET : offsetParam,
    );
    if (resolved.error) return resolved.error;
    offset = resolved.offset;
  }

  const contentType = meta.content_type;
  const useBase64 = !isTextual(contentType);
  const cursor = url.searchParams.get("cursor") ?? "";

  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];

  const attachment: WsAttachment = {
    offset,
    contentType,
    useBase64,
    cursor,
    streamId,
  };

  ctx.state.acceptWebSocket(server, [streamId]);
  server.serializeAttachment(attachment);

  // Send catch-up data in the background after returning the 101
  ctx.state.waitUntil(
    (async () => {
      await Promise.resolve();
      await sendWsCatchUp(ctx, streamId, meta, server, attachment);
    })(),
  );

  const headers = new Headers();
  headers.set("Content-Type", contentType);
  if (useBase64) headers.set(HEADER_SSE_DATA_ENCODING, "base64");

  return new Response(null, { status: 101, webSocket: client, headers });
}

// ============================================================================
// WebSocket Internal Bridge — Catch-Up + Broadcast
// ============================================================================

async function sendWsCatchUp(
  ctx: StreamContext,
  streamId: string,
  meta: StreamMeta,
  ws: WebSocket,
  attachment: WsAttachment,
): Promise<void> {
  try {
    let currentOffset = attachment.offset;
    let read = await ctx.readFromOffset(streamId, meta, currentOffset, MAX_CHUNK_BYTES);
    if (read.error) return;

    if (read.hasData) {
      sendWsData(ws, attachment, read.body);
      const nextOffsetHeader = await ctx.encodeOffset(streamId, meta, read.nextOffset);
      sendWsControl(
        ws,
        attachment,
        nextOffsetHeader,
        read.upToDate,
        read.closedAtTail,
        read.writeTimestamp,
      );
      currentOffset = read.nextOffset;
      attachment.offset = currentOffset;

      while (!read.upToDate && !read.closedAtTail) {
        read = await ctx.readFromOffset(streamId, meta, currentOffset, MAX_CHUNK_BYTES);
        if (read.error || !read.hasData) break;
        sendWsData(ws, attachment, read.body);
        const header = await ctx.encodeOffset(streamId, meta, read.nextOffset);
        sendWsControl(
          ws,
          attachment,
          header,
          read.upToDate,
          read.closedAtTail,
          read.writeTimestamp,
        );
        currentOffset = read.nextOffset;
        attachment.offset = currentOffset;
      }
    } else {
      const header = await ctx.encodeOffset(streamId, meta, currentOffset);
      const closedAtTail = meta.closed === 1 && currentOffset >= meta.tail_offset;
      sendWsControl(ws, attachment, header, true, closedAtTail);
    }

    ws.serializeAttachment(attachment);

    if (meta.closed === 1 && currentOffset >= meta.tail_offset) {
      ws.close(1000, "stream closed");
    }
  } catch (e) {
    logError({ streamId, component: "ws-catchup" }, "WS catch-up error", e);
    try {
      ws.close(1011, "catch-up error");
    } catch {
      /* already closed */
    }
  }
}

function sendWsData(ws: WebSocket, attachment: WsAttachment, payload: ArrayBuffer): void {
  const msg = buildWsDataMessage(payload, attachment.useBase64);
  ws.send(JSON.stringify(msg));
}

function sendWsControl(
  ws: WebSocket,
  attachment: WsAttachment,
  nextOffsetHeader: string,
  upToDate: boolean,
  streamClosed: boolean,
  writeTimestamp: number = 0,
): void {
  const { message, nextCursor } = buildWsControlMessage({
    nextOffset: nextOffsetHeader,
    upToDate,
    streamClosed,
    cursor: attachment.cursor,
    writeTimestamp,
  });
  if (nextCursor) attachment.cursor = nextCursor;
  ws.send(JSON.stringify(message));
}

// ============================================================================
// WebSocket Internal Bridge — Broadcast (called from write handlers)
// ============================================================================

export async function broadcastWebSocket(
  ctx: StreamContext,
  streamId: string,
  meta: StreamMeta,
  contentType: string,
  payload: ArrayBuffer | null,
  nextOffset: number,
  streamClosed: boolean,
  writeTimestamp: number = 0,
): Promise<void> {
  const sockets = ctx.getWebSockets(streamId);
  if (sockets.length === 0) return;
  if (!payload) return;

  const nextOffsetHeader = await ctx.encodeOffset(streamId, meta, nextOffset);

  for (const ws of sockets) {
    try {
      const attachment = ws.deserializeAttachment() as WsAttachment;
      sendWsData(ws, attachment, payload);

      const { message, nextCursor } = buildWsControlMessage({
        nextOffset: nextOffsetHeader,
        upToDate: true,
        streamClosed,
        cursor: attachment.cursor,
        writeTimestamp,
      });
      if (nextCursor) attachment.cursor = nextCursor;
      attachment.offset = nextOffset;
      ws.serializeAttachment(attachment);
      ws.send(JSON.stringify(message));

      if (streamClosed) {
        ws.close(1000, "stream closed");
      }
    } catch (e) {
      logWarn({ streamId, component: "ws-broadcast" }, "WS broadcast data error", e);
      try {
        ws.close(1011, "broadcast error");
      } catch {
        /* already closed */
      }
    }
  }
}

export async function broadcastWebSocketControl(
  ctx: StreamContext,
  streamId: string,
  meta: StreamMeta,
  nextOffset: number,
  streamClosed: boolean,
  writeTimestamp: number = 0,
): Promise<void> {
  const sockets = ctx.getWebSockets(streamId);
  if (sockets.length === 0) return;

  const nextOffsetHeader = await ctx.encodeOffset(streamId, meta, nextOffset);

  for (const ws of sockets) {
    try {
      const attachment = ws.deserializeAttachment() as WsAttachment;
      const { message, nextCursor } = buildWsControlMessage({
        nextOffset: nextOffsetHeader,
        upToDate: true,
        streamClosed,
        cursor: attachment.cursor,
        writeTimestamp,
      });
      if (nextCursor) attachment.cursor = nextCursor;
      attachment.offset = nextOffset;
      ws.serializeAttachment(attachment);
      ws.send(JSON.stringify(message));

      if (streamClosed) {
        ws.close(1000, "stream closed");
      }
    } catch (e) {
      logWarn({ streamId, component: "ws-broadcast" }, "WS broadcast control error", e);
      try {
        ws.close(1011, "broadcast error");
      } catch {
        /* already closed */
      }
    }
  }
}

export function closeAllWebSockets(ctx: StreamContext): void {
  const sockets = ctx.getWebSockets();
  for (const ws of sockets) {
    try {
      ws.close(1000, "stream deleted");
    } catch {
      /* already closed */
    }
  }
}
