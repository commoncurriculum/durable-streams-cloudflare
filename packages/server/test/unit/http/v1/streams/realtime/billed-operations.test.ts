import { beforeEach, describe, expect, it, vi } from "vitest";
import { StreamSubscribersDO } from "../../../../../../src/http/v1/estuary/stream-subscribers-do";
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { SignJWT } from "jose";
import { PROJECT_CONFIG_CACHE_MS } from "../../../../../../src/http/shared/limits";
import { createStreamWorker } from "../../../../../../src/http/router";

// Counts everything Cloudflare bills per operation, against the real bindings.
// docs/02-cost-analysis.md multiplies these counts by the price list, so a
// change here changes the bill: update that table too.

const SECRET = "billing-secret";

type Billed = {
  workerRequests: number;
  /** Calls to the stream's object, and to the one that knows its subscribers. */
  objectRequests: number;
  /** Incoming WebSocket messages. Twenty are billed as one object request. */
  objectMessages: number;
  kvReads: number;
  rowsRead: number;
  rowsWritten: number;
};

describe("billed operations", () => {
  let project: string;
  let app: ReturnType<typeof createStreamWorker>["app"];
  let token: string;
  let billed: Billed;

  function counting<T extends object>(target: T, onCall: (method: string) => void): T {
    return new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          onCall(String(key));
          return Reflect.apply(value, object, args);
        };
      },
    });
  }

  async function request(path: string, init: RequestInit = {}, batchMs = 0) {
    billed.workerRequests += 1;
    const ctx = createExecutionContext();
    const bindings = {
      ...env,
      LONG_POLL_TIMEOUT_MS: "2000",
      LONG_POLL_BATCH_MS: String(batchMs),
      REGISTRY: counting(env.REGISTRY, (method) => {
        if (method === "get") billed.kvReads += 1;
      }),
      STREAMS: {
        getByName: (name: string) =>
          counting(env.STREAMS.getByName(name), () => {
            billed.objectRequests += 1;
          }),
      },
    };
    const response = await app.request(
      `/v1/stream/${project}/${path}`,
      { ...init, headers: { "Content-Type": "text/plain", Authorization: `Bearer ${token}` } },
      bindings,
      ctx,
    );
    const text = await response.text();
    await waitOnExecutionContext(ctx);
    return { status: response.status, headers: response.headers, text };
  }

  const append = () => request("s", { method: "POST", body: "x" });

  async function waitForPoll() {
    await expect
      .poll(() =>
        runInDurableObject(
          env.STREAMS.getByName(`${project}/s`),
          (_instance, state) =>
            state.getWebSockets("long-poll").filter((ws) => ws.readyState === WebSocket.OPEN)
              .length,
        ),
      )
      .toBe(1);
  }

  /** Runs `action` and returns only what it was billed. */
  async function measure(action: () => Promise<unknown>): Promise<Billed> {
    billed = {
      workerRequests: 0,
      objectRequests: 0,
      objectMessages: 0,
      kvReads: 0,
      rowsRead: 0,
      rowsWritten: 0,
    };
    cursors.length = 0;
    const fanout = vi.spyOn(StreamSubscribersDO.prototype, "fanoutOnly");
    await action();
    billed.objectRequests += fanout.mock.calls.length;
    fanout.mockRestore();
    for (const cursor of cursors) {
      billed.rowsRead += cursor.rowsRead;
      billed.rowsWritten += cursor.rowsWritten;
    }
    return { ...billed };
  }

  /** A client that is following along: at the tail, with a cursor. */
  const poll = (batchMs = 0) => request(`s?offset=${tail}&live=long-poll&cursor=1`, {}, batchMs);

  const countSegments = () =>
    runInDurableObject(
      env.STREAMS.getByName(`${project}/s`),
      (_instance, state) =>
        state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM segments").one().n,
    );

  // Rows are counted as a cursor is read, so these are added up afterwards.
  const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  let tail: string;

  beforeEach(async () => {
    project = `billing-${crypto.randomUUID()}`;
    app = createStreamWorker().app;
    token = await new SignJWT({ scope: "write" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("test-user")
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(SECRET));
    await env.REGISTRY.put(project, JSON.stringify({ signingSecrets: [SECRET] }));

    // Warm up: the first read in an isolate also looks up the project, and the
    // first answer looks up whether the stream has a reader key.
    await measure(async () => {
      const created = await request("s", { method: "PUT", body: "hello" });
      const start = created.headers.get("Stream-Next-Offset")!;
      await append();
      tail = (await request(`s?offset=${start}&live=long-poll`)).headers.get("Stream-Next-Offset")!;
    });

    await runInDurableObject(env.STREAMS.getByName(`${project}/s`), (instance, state) => {
      const onMessage = instance.webSocketMessage.bind(instance);
      instance.webSocketMessage = (ws, message) => {
        billed.objectMessages += 1;
        return onMessage(ws, message);
      };
      const { sql } = state.storage;
      const exec = sql.exec.bind(sql);
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cursor = exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      }) as typeof sql.exec;
    });
  });

  it("1,000 updates, including moving them to R2", async () => {
    const cost = await measure(async () => {
      for (let i = 0; i < 1_000; i++) await append();
      await expect.poll(countSegments).toBe(1);
    });

    expect(cost).toMatchObject({
      workerRequests: 1_000,
      objectRequests: 2_000,
      objectMessages: 0,
      kvReads: 1_000,
      // Per update: the message, its index entry, the stream's metadata, and
      // deleting the message later. The other three record the segment.
      rowsWritten: 4_003,
    });
  }, 60_000);

  it("a poll that times out", async () => {
    expect(await measure(() => poll())).toEqual({
      workerRequests: 1,
      objectRequests: 1,
      objectMessages: 0,
      kvReads: 0,
      rowsRead: 2,
      rowsWritten: 0,
    });
  }, 10_000);

  it("a poll that gathers five updates", async () => {
    const updates = 5;
    let text = "";
    const cost = await measure(async () => {
      const waiting = poll(700);
      await waitForPoll();
      for (let i = 0; i < updates; i++) await append();
      text = (await waiting).text;
    });

    expect(text).toBe("x".repeat(updates));
    expect(cost).toMatchObject({
      workerRequests: updates + 1,
      objectRequests: updates * 2 + 1,
      objectMessages: 1,
      kvReads: updates,
      rowsWritten: updates * 3,
    });
  });

  it("a poll in a worker that has not seen the project lately", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + PROJECT_CONFIG_CACHE_MS });
    try {
      expect(await measure(() => poll())).toMatchObject({ workerRequests: 1, kvReads: 1 });
    } finally {
      vi.useRealTimers();
    }
  }, 10_000);
});
