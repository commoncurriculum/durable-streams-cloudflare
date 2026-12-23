import { beforeEach, describe, expect, it } from "vitest";
import {
  createExecutionContext,
  env,
  evictDurableObject,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { SignJWT } from "jose";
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
