import { HEADER_SSE_DATA_ENCODING, isTextual } from "../../../shared/headers";
import { errorResponse, ErrorCode } from "../../../shared/errors";
import { logError, logWarn } from "../../../../log";
import { generateResponseCursor } from "./cursor";
import { base64Encode } from "../shared/encoding";
import { MAX_CHUNK_BYTES } from "../../../shared/limits";
import { ZERO_OFFSET } from "../shared/offsets";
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
// SSE Event Builder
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

// #region docs-sse-control-event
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
// #endregion docs-sse-control-event

// ============================================================================
// WebSocket Internal Bridge — Upgrade Handler
// ============================================================================

// #region docs-sse-setup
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
// #endregion docs-sse-setup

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

// #region docs-broadcast-sse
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
// #endregion docs-broadcast-sse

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

/** Close the sockets behind SSE clients. Long-polls get a proper answer instead. */
export function closeSseWebSockets(ctx: StreamContext, streamId: string): void {
  const sockets = ctx.getWebSockets(streamId);
  for (const ws of sockets) {
    try {
      ws.close(1000, "stream deleted");
    } catch {
      /* already closed */
    }
  }
}
