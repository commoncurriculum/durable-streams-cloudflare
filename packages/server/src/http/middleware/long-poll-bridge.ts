import { LONG_POLL_BATCH_MS_DEFAULT, LONG_POLL_TIMEOUT_MS_DEFAULT } from "../shared/limits";
import type { StreamDO } from "../v1/streams";
import type { LongPollMessage } from "../v1/streams/realtime/long-poll";

/** How long the Durable Object gets to answer once it is asked. */
const ANSWER_TIMEOUT_MS = 3_000;

export type LongPollSettings = {
  /** How long an idle long-poll waits before 204. Default: 25000. */
  LONG_POLL_TIMEOUT_MS?: string;
  /** How long to gather more data once some arrives. 0 is off. Default: 5000. */
  LONG_POLL_BATCH_MS?: string;
};

function milliseconds(setting: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(setting ?? "", 10);
  return parsed >= 0 ? parsed : fallback;
}

/**
 * The edge worker's half of long-polling: wait here, so that the stream's
 * Durable Object can sleep. Idle time costs nothing in a worker.
 *
 * The object answers directly when the client is behind. Otherwise it returns a
 * WebSocket and sends `ready` over it when data arrives. This waits a little
 * longer for more data, then asks for the answer. Asking is a WebSocket message,
 * which costs a twentieth of a request.
 */
export async function bridgeLongPollViaWebSocket(
  stub: DurableObjectStub<StreamDO>,
  request: Request,
  settings: LongPollSettings,
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set("Upgrade", "websocket");
  // Must use stub.fetch(): RPC can't return a WebSocket. Copying the request
  // would copy its abort signal, and other readers may share this answer.
  const response = await stub.fetch(new Request(request.url, { headers }));
  const ws = response.webSocket;
  if (!ws) return response;

  const batchMs = milliseconds(settings.LONG_POLL_BATCH_MS, LONG_POLL_BATCH_MS_DEFAULT);
  const deadline =
    Date.now() + milliseconds(settings.LONG_POLL_TIMEOUT_MS, LONG_POLL_TIMEOUT_MS_DEFAULT);

  let answer: Response | undefined;
  await new Promise<void>((resolve) => {
    let timer = setTimeout(resolve, deadline - Date.now());
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    // Newer compatibility dates deliver a Blob, which Response takes as well.
    let body: ArrayBuffer | Blob | null = null;
    ws.addEventListener("message", ({ data }) => {
      if (typeof data !== "string") {
        body = data;
        return;
      }
      const message = JSON.parse(data) as LongPollMessage;
      if (message.type === "answer") {
        answer = new Response(body, message);
        done();
        return;
      }
      const gatherMs = message.final ? 0 : batchMs;
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          ws.send("answer");
          timer = setTimeout(resolve, ANSWER_TIMEOUT_MS);
        },
        Math.min(gatherMs + message.staggerMs, deadline - Date.now()),
      );
    });
    ws.addEventListener("close", done);
    ws.addEventListener("error", done);
    ws.accept();
  });
  // Also replies to the object's own close. Until then the socket would count
  // towards its waiter limit.
  ws.close();

  // Timed out, or dropped by a deploy: the client polls again from this offset.
  return answer ?? new Response(null, { status: 204, headers: response.headers });
}
