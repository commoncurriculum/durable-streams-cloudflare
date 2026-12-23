import { beforeEach, describe, expect, it } from "vitest";
import {
  createExecutionContext,
  env,
  evictDurableObject,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { Hono } from "hono";
import { SignJWT } from "jose";
import { createEdgeCacheMiddleware } from "../../../../../../src/http/middleware/edge-cache";
import { bridgeLongPollViaWebSocket } from "../../../../../../src/http/middleware/long-poll-bridge";
import type { ReadPath } from "../../../../../../src/http/v1/streams/read/path";
import { wakeLongPolls } from "../../../../../../src/http/v1/streams/realtime/long-poll";
import type { StreamContext } from "../../../../../../src/http/v1/streams/types";
import type { StreamDoStorage } from "../../../../../../src/storage/stream-do";
import { createStreamWorker } from "../../../../../../src/http/router";

// A waiting long-poll must not keep its Durable Object awake, because awake
// time is billed. The edge worker waits, and the object holds only a
// hibernatable WebSocket.

const SECRET = "long-poll-secret";

describe("long-poll waiting", () => {
  let project: string;
  let app: ReturnType<typeof createStreamWorker>["app"];
  let token: string;

  async function request(path: string, init: RequestInit = {}, timeoutMs = 10_000) {
    const ctx = createExecutionContext();
    const response = await app.request(
      `/v1/stream/${project}/${path}`,
      {
        ...init,
        headers: { "Content-Type": "text/plain", Authorization: `Bearer ${token}` },
      },
      { ...env, LONG_POLL_TIMEOUT_MS: String(timeoutMs) },
      ctx,
    );
    const body = await response.arrayBuffer();
    await waitOnExecutionContext(ctx);
    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(body),
      text: new TextDecoder().decode(body),
    };
  }

  const stub = (id: string) => env.STREAMS.getByName(`${project}/${id}`);

  const openSockets = (id: string) =>
    runInDurableObject(
      stub(id),
      (_instance, state) =>
        state.getWebSockets("long-poll").filter((ws) => ws.readyState === WebSocket.OPEN).length,
    );

  async function waitForSockets(id: string, count: number) {
    await expect.poll(() => openSockets(id), { timeout: 3000 }).toBe(count);
  }

  async function createStream(id: string, body = "") {
    const created = await request(id, { method: "PUT", body });
    expect(created.status).toBe(201);
    return created.headers.get("Stream-Next-Offset")!;
  }

  beforeEach(async () => {
    project = `lp-${crypto.randomUUID()}`;
    app = createStreamWorker().app;
    token = await new SignJWT({ scope: "write" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("test-user")
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(SECRET));
    await env.REGISTRY.put(project, JSON.stringify({ signingSecrets: [SECRET] }));
  });

  it("lets the object hibernate mid-poll and still delivers the next write", async () => {
    const tail = await createStream("s", "hello");
    const poll = request(`s?offset=${tail}&live=long-poll`);
    await waitForSockets("s", 1);

    // Drops the object's memory. This waits for in-flight requests to finish,
    // so it would stall if the poll were still pending inside the object.
    const started = Date.now();
    await evictDurableObject(stub("s"));
    expect(Date.now() - started).toBeLessThan(2000);

    await request("s", { method: "POST", body: "world" });
    const result = await poll;
    expect(result.status).toBe(200);
    expect(result.text).toBe("world");
    expect(result.headers.get("Cache-Control")).toBe("public, max-age=20");
    expect(result.headers.get("Stream-Up-To-Date")).toBe("true");
    expect(result.headers.get("ETag")).toBeTruthy();

    const next = result.headers.get("Stream-Next-Offset")!;
    const later = await request(`s?offset=${next}&live=long-poll`, {}, 50);
    expect(later.status).toBe(204);
  });

  it("times out with an uncacheable 204 at the same offset and frees the socket", async () => {
    const tail = await createStream("s", "hello");
    const result = await request(`s?offset=${tail}&live=long-poll`, {}, 100);

    expect(result.status).toBe(204);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(result.headers.get("Stream-Next-Offset")).toBe(tail);
    expect(result.headers.get("Stream-Up-To-Date")).toBe("true");
    expect(result.headers.get("Stream-Cursor")).toBeTruthy();
    expect(result.headers.get("Upgrade")).toBeNull();
    await expect
      .poll(() =>
        runInDurableObject(stub("s"), (_i, state) => state.getWebSockets("long-poll").length),
      )
      .toBe(0);
  });

  it("wakes every reader of one stream with the same write", async () => {
    const tail = await createStream("s", "hello");
    // Different cursors, so the edge doesn't collapse them into one request.
    const polls = [1, 2, 3].map((c) => request(`s?offset=${tail}&live=long-poll&cursor=${c}`));
    await waitForSockets("s", 3);

    await request("s", { method: "POST", body: "world" });
    for (const result of await Promise.all(polls)) {
      expect(result.status).toBe(200);
      expect(result.text).toBe("world");
    }
  });

  it("releases the socket once a write has answered the poll", async () => {
    const tail = await createStream("s", "hello");
    const poll = request(`s?offset=${tail}&live=long-poll`);
    await waitForSockets("s", 1);

    await request("s", { method: "POST", body: "world" });
    expect((await poll).status).toBe(200);
    // Counts closing sockets too: a half-closed one would use up capacity.
    await expect
      .poll(() =>
        runInDurableObject(stub("s"), (_i, state) => state.getWebSockets("long-poll").length),
      )
      .toBe(0);
  });

  it("delivers binary bytes unchanged", async () => {
    const tail = await createStream("s");
    const poll = request(`s?offset=${tail}&live=long-poll`);
    await waitForSockets("s", 1);

    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x00, 0xff, 0xfe, 0x80]);
    await request("s", { method: "POST", body: bytes });
    expect((await poll).bytes).toEqual(bytes);
  });

  it("reports a close to waiting readers", async () => {
    const tail = await createStream("s", "hello");
    const poll = request(`s?offset=${tail}&live=long-poll`);
    await waitForSockets("s", 1);

    await runInDurableObject(stub("s"), (instance) =>
      instance.routeStreamRequest(
        `${project}/s`,
        new Request("https://do/", { method: "POST", headers: { "Stream-Closed": "true" } }),
      ),
    );
    const result = await poll;
    expect(result.status).toBe(204);
    expect(result.headers.get("Stream-Closed")).toBe("true");
  });

  it("returns 404 to waiting readers when the stream is deleted", async () => {
    const tail = await createStream("s", "hello");
    const poll = request(`s?offset=${tail}&live=long-poll`);
    await waitForSockets("s", 1);

    await request("s", { method: "DELETE" });
    expect((await poll).status).toBe(404);
  });

  it("answers with a write that lands while the poll is being set up", async () => {
    const tail = await createStream("s", "hello");
    // Append right after the object accepts the socket, before it returns the 101.
    await runInDurableObject(stub("s"), (instance, state) => {
      const accept = state.acceptWebSocket.bind(state);
      const storage = (instance as unknown as { storage: StreamDoStorage }).storage;
      const getStream = storage.getStream.bind(storage);
      state.acceptWebSocket = (ws, tags) => {
        accept(ws, tags);
        state.acceptWebSocket = accept;
        storage.getStream = async (streamId) => {
          storage.getStream = getStream;
          const appended = await instance.routeStreamRequest(
            `${project}/s`,
            new Request("https://do/", {
              method: "POST",
              headers: { "Content-Type": "text/plain" },
              body: "world",
            }),
          );
          expect(appended.status).toBe(204);
          return getStream(streamId);
        };
      };
    });

    const result = await request(`s?offset=${tail}&live=long-poll`);
    expect(result.status).toBe(200);
    expect(result.text).toBe("world");
  });

  it("answers a poll once when two wakes overlap", async () => {
    const tail = await createStream("s", "hello");
    const poll = request(`s?offset=${tail}&live=long-poll`);
    await waitForSockets("s", 1);

    const sent = await runInDurableObject(stub("s"), async (instance, state) => {
      const { storage, readPath } = instance as unknown as {
        storage: StreamDoStorage;
        readPath: ReadPath;
      };
      const [ws] = state.getWebSockets("long-poll");
      let answers = 0;
      const send = ws.send.bind(ws);
      ws.send = (data) => {
        if (typeof data === "string") answers += 1;
        send(data);
      };
      const id = `${project}/s`;
      const meta = await storage.getStream(id);
      const ctx = {
        getWebSockets: () => [ws],
        getStream: async () => ({ ...meta!, closed: 1 }),
        readFromOffset: readPath.readFromOffset.bind(readPath),
        encodeOffset: async () => tail,
      } as unknown as StreamContext;
      await Promise.all([wakeLongPolls(ctx, id), wakeLongPolls(ctx, id)]);
      return answers;
    });

    expect(sent).toBe(1);
    expect((await poll).status).toBe(204);
  });

  it("outlives a client that disconnects, for readers sharing its request", async () => {
    const tail = await createStream("s", "hello");
    const ctx = createExecutionContext();
    const poll = app.request(
      `/v1/stream/${project}/s?offset=${tail}&live=long-poll`,
      { headers: { Authorization: `Bearer ${token}` } },
      { ...env, LONG_POLL_TIMEOUT_MS: "10000" },
      ctx,
    );
    await waitForSockets("s", 1);

    // Work passed to waitUntil() is what survives a disconnect.
    let finished = false;
    const background = waitOnExecutionContext(ctx).then(() => {
      finished = true;
    });
    await scheduler.wait(100);
    expect(finished).toBe(false);

    await request("s", { method: "POST", body: "world" });
    expect(await (await poll).text()).toBe("world");
    await background;
  });

  it("delivers a message larger than one read chunk", async () => {
    const tail = await createStream("s");
    const poll = request(`s?offset=${tail}&live=long-poll`);
    await waitForSockets("s", 1);

    const body = "x".repeat(1.5 * 1024 * 1024);
    expect((await request("s", { method: "POST", body })).status).toBe(204);
    expect((await poll).text === body).toBe(true);
  });

  it("tells clients to back off when too many are waiting", async () => {
    const tail = await createStream("s", "hello");
    await runInDurableObject(stub("s"), (_instance, state) => {
      state.getWebSockets = () => Array(10_000).fill(null);
    });
    const result = await request(`s?offset=${tail}&live=long-poll`);
    expect(result.status).toBe(503);
    expect(result.headers.get("Retry-After")).toBeTruthy();
  });

  it("forgets a shared response once the request that produced it is done", async () => {
    const inFlight = new Map();
    const edge = new Hono();
    edge.use("*", async (c, next) => {
      c.set("loadStreamMeta" as never, (async () => null) as never);
      await next();
    });
    edge.use("*", createEdgeCacheMiddleware(inFlight));
    edge.get("*", (c) => c.body("data", 200, { "Cache-Control": "public, max-age=20" }));

    const ctx = createExecutionContext();
    await edge.request(`https://edge.test/${project}?live=long-poll`, {}, env, ctx);
    expect(inFlight.size).toBe(1);
    // Timers die with the request, so cleanup must be part of its background work.
    await waitOnExecutionContext(ctx);
    expect(inFlight.size).toBe(0);
  });

  it("does not tie the shared request to the first client's connection", async () => {
    const client = new AbortController();
    let forwarded: Request | undefined;
    const stub = {
      fetch: async (request: Request) => {
        forwarded = request;
        return new Response("ok");
      },
    } as unknown as Parameters<typeof bridgeLongPollViaWebSocket>[0];
    await bridgeLongPollViaWebSocket(
      stub,
      new Request("https://edge.test/?live=long-poll", { signal: client.signal }),
      undefined,
    );
    client.abort();
    expect(forwarded!.signal.aborted).toBe(false);
  });

  it("never delivers half an answer when the poll times out", async () => {
    const frames: (string | ArrayBuffer)[] = [];
    const socket = {
      send: (frame: string | ArrayBuffer) => frames.push(frame),
      close: () => {},
      deserializeAttachment: () => ({ offset: 5, cursor: null, cacheControl: "no-store" }),
      serializeAttachment: () => {},
    } as unknown as WebSocket;

    const tail = await createStream("s", "hello");
    await request("s", { method: "POST", body: "world" });
    await runInDurableObject(stub("s"), async (instance) => {
      const { storage, readPath } = instance as unknown as {
        storage: StreamDoStorage;
        readPath: ReadPath;
      };
      await wakeLongPolls(
        {
          getStream: (id: string) => storage.getStream(id),
          readFromOffset: readPath.readFromOffset.bind(readPath),
          encodeOffset: async () => "next",
        } as unknown as StreamContext,
        `${project}/s`,
        [socket],
      );
    });
    expect(frames).toHaveLength(2);

    // Only the first of the two frames reaches the edge before the timeout.
    const pair = new WebSocketPair();
    pair[1].accept();
    pair[1].send(frames[0]);
    const response = await bridgeLongPollViaWebSocket(
      {
        fetch: async () =>
          new Response(null, {
            status: 101,
            webSocket: pair[0],
            headers: { "Stream-Next-Offset": tail },
          }),
      } as unknown as Parameters<typeof bridgeLongPollViaWebSocket>[0],
      new Request("https://edge.test/"),
      "50",
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("Stream-Next-Offset")).toBe(tail);
  });

  it("asks the client to poll again when the socket drops", async () => {
    const tail = await createStream("s", "hello");
    const poll = request(`s?offset=${tail}&live=long-poll`);
    await waitForSockets("s", 1);

    await evictDurableObject(stub("s"), { webSockets: "close" });
    const result = await poll;
    expect(result.status).toBe(204);
    expect(result.headers.get("Stream-Next-Offset")).toBe(tail);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
  });

  it("does not send long-poll sockets SSE broadcasts", async () => {
    const tail = await createStream("s", "hello");
    const poll = request(`s?offset=${tail}&live=long-poll`);
    await waitForSockets("s", 1);
    const sseSockets = await runInDurableObject(
      stub("s"),
      (_i, state) => state.getWebSockets(`${project}/s`).length,
    );
    expect(sseSockets).toBe(0);
    await request("s", { method: "POST", body: "x" });
    expect((await poll).text).toBe("x");
  });
});
