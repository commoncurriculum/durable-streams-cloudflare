import { LONG_POLL_TIMEOUT_MS_DEFAULT } from "../shared/limits";
import type { StreamDO } from "../v1/streams";
import type { LongPollAnswer } from "../v1/streams/realtime/long-poll";

/**
 * The edge worker's half of long-polling: wait here, so that the stream's
 * Durable Object can sleep. Idle time costs nothing in a worker.
 *
 * The object answers directly when it can. Otherwise it returns a WebSocket,
 * and sends its answer over that before closing it.
 */
export async function bridgeLongPollViaWebSocket(
  stub: DurableObjectStub<StreamDO>,
  request: Request,
  timeoutSetting: string | undefined,
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set("Upgrade", "websocket");
  // Must use stub.fetch(): RPC can't return a WebSocket.
  const response = await stub.fetch(new Request(request, { headers }));
  const ws = response.webSocket;
  if (!ws) return response;

  let answer: LongPollAnswer | undefined;
  let body: ArrayBuffer | null = null;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, Number(timeoutSetting) || LONG_POLL_TIMEOUT_MS_DEFAULT);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.addEventListener("message", ({ data }) => {
      if (typeof data === "string") answer = JSON.parse(data);
      else body = data;
    });
    ws.addEventListener("close", done);
    ws.addEventListener("error", done);
    ws.accept();
  });
  // Also replies to the object's own close. Until then the socket would count
  // towards its waiter limit.
  ws.close();

  // Timed out, or dropped by a deploy: the client polls again from this offset.
  if (!answer) return new Response(null, { status: 204, headers: response.headers });

  if (answer.delayMs > 0) await scheduler.wait(answer.delayMs);
  return new Response(body, answer);
}
