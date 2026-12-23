import { HEADER_STREAM_CURSOR } from "../shared/headers";
import { LONG_POLL_TIMEOUT_MS_DEFAULT } from "../shared/limits";
import type { StreamDO } from "../v1/streams";
import { generateResponseCursor } from "../v1/streams/realtime/cursor";
import type { LongPollWakeMessage } from "../v1/streams/realtime/handlers";

export function longPollTimeoutMs(raw: string | undefined): number {
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : LONG_POLL_TIMEOUT_MS_DEFAULT;
}

/**
 * Serve a long-poll without keeping the stream's Durable Object awake.
 *
 * The object answers directly when it can. Otherwise it returns a hibernatable
 * WebSocket, and this worker does the waiting: idle time costs nothing here,
 * while an object with a pending request is billed for every second of it.
 */
export async function bridgeLongPollViaWebSocket(
  stub: DurableObjectStub<StreamDO>,
  url: URL,
  timeoutMs: number,
): Promise<Response> {
  // Must use stub.fetch(): RPC can't return a WebSocket.
  const response = await stub.fetch(
    new Request(url.toString(), { headers: { Upgrade: "websocket" } }),
  );
  const ws = response.webSocket;
  if (response.status !== 101 || !ws) return response;

  const noNewData = (): Response => {
    const headers = new Headers(response.headers);
    // Recomputed because the cursor from before the wait may be out of date.
    headers.set(HEADER_STREAM_CURSOR, generateResponseCursor(url.searchParams.get("cursor")));
    headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 204, headers });
  };

  return new Promise<Response>((resolve) => {
    let wake: LongPollWakeMessage | null = null;
    let settled = false;

    const settle = (result: Response, delayMs = 0): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (delayMs > 0) setTimeout(() => resolve(result), delayMs);
      else resolve(result);
    };

    const timer = setTimeout(() => {
      settle(noNewData());
      ws.close(1000, "timeout");
    }, timeoutMs);

    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        wake = JSON.parse(event.data) as LongPollWakeMessage;
        if (wake.hasBody) return;
      }
      if (!wake) return;
      const body = wake.hasBody ? (event.data as ArrayBuffer) : null;
      settle(new Response(body, { status: wake.status, headers: wake.headers }), wake.delayMs);
    });

    // Closed without an answer, for example by a deploy. The client polls again
    // from the same offset, so nothing is lost.
    ws.addEventListener("close", () => {
      // Our compatibility date doesn't reply to Close frames automatically. A
      // half-closed socket would keep counting towards the waiter limit.
      ws.close();
      settle(noNewData());
    });
    ws.addEventListener("error", () => settle(noNewData()));

    ws.accept();
  });
}
