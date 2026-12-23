import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createStreamWorker } from "../../../src/http/router";
import { readThroughWorkersCache } from "../../../src/http/workers-cache";

// Miniflare does not emulate Workers Cache, so these tests cover what decides
// whether a response is stored and who may see it, not a real cache HIT.

const SHARED_CACHE_CONTROL = "Cloudflare-CDN-Cache-Control";
const reader = (exports as unknown as { CachedStreamReader: Fetcher }).CachedStreamReader;
const app = createStreamWorker().app;

function url(path: string): string {
  return `https://streams.test/v1/stream/${path}`;
}

async function createStream(id: string, body: string): Promise<string> {
  const stub = env.STREAMS.getByName(`_default/${id}`);
  const response = await stub.routeStreamRequest(
    `_default/${id}`,
    new Request(url(id), { method: "PUT", headers: { "Content-Type": "text/plain" }, body }),
  );
  expect(response.status).toBe(201);
  return response.headers.get("Stream-Next-Offset")!;
}

async function append(id: string, body: string): Promise<void> {
  const response = await env.STREAMS.getByName(`_default/${id}`).routeStreamRequest(
    `_default/${id}`,
    new Request(url(id), { method: "POST", headers: { "Content-Type": "text/plain" }, body }),
  );
  expect(response.status).toBeLessThan(300);
}

describe("CachedStreamReader shared cache policy", () => {
  it("does not store a plain read that reaches the tail", async () => {
    await createStream("wc-tail", "hello");
    const response = await reader.fetch(url("wc-tail?offset=-1"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
    expect(response.headers.get(SHARED_CACHE_CONTROL)).toBe("no-store");
  });

  it("stores a long-poll read that has data, without stale-while-revalidate", async () => {
    const tail = await createStream("wc-longpoll", "hello");
    await append("wc-longpoll", " world");
    const response = await reader.fetch(url(`wc-longpoll?offset=${tail}&live=long-poll`));
    expect(await response.text()).toBe(" world");
    expect(response.headers.get(SHARED_CACHE_CONTROL)).toMatch(/^public, max-age=\d+$/);
  });

  it("does not store a missing stream", async () => {
    const response = await reader.fetch(url("wc-missing?offset=-1"));
    expect(response.status).toBe(404);
    expect(response.headers.get(SHARED_CACHE_CONTROL)).toBe("no-store");
    await response.body?.cancel();
  });

  it("does not store an invalid path", async () => {
    const response = await reader.fetch("https://streams.test/nope");
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await response.body?.cancel();
  });
});

describe("readThroughWorkersCache", () => {
  function fakeReader(headers: Record<string, string> = {}) {
    return { fetch: vi.fn(async (_request: Request) => new Response("data", { headers })) };
  }

  it("forwards the URL without any client headers", async () => {
    const fake = fakeReader();
    const target = url("s?offset=-1");
    await readThroughWorkersCache(
      new Request(target, { headers: { Authorization: "Bearer secret", Range: "bytes=0-1" } }),
      fake,
    );
    const forwarded = fake.fetch.mock.calls[0][0];
    expect(forwarded.url).toBe(target);
    expect([...forwarded.headers]).toEqual([]);
  });

  it("hides the shared cache policy and reports the cache status", async () => {
    const fake = fakeReader({
      [SHARED_CACHE_CONTROL]: "public, max-age=20",
      "Cache-Control": "public, max-age=60",
      "CF-Cache-Status": "HIT",
    });
    const response = await readThroughWorkersCache(new Request(url("s?offset=-1")), fake);
    expect(response!.headers.has(SHARED_CACHE_CONTROL)).toBe(false);
    expect(response!.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(response!.headers.get("X-Workers-Cache")).toBe("HIT");
  });

  it.each([
    ["HEAD", new Request(url("s"), { method: "HEAD" })],
    ["conditional", new Request(url("s?offset=-1"), { headers: { "If-None-Match": '"x"' } })],
    ["offset=now", new Request(url("s?offset=now"))],
    ["SSE", new Request(url("s?offset=-1&live=sse"))],
  ])("sends %s requests straight to the DO", async (_name, request) => {
    const fake = fakeReader();
    expect(await readThroughWorkersCache(request, fake)).toBeNull();
    expect(fake.fetch).not.toHaveBeenCalled();
  });
});

describe("gateway", () => {
  beforeAll(async () => {
    await env.REGISTRY.put("_default", JSON.stringify({ signingSecrets: ["test-secret"] }));
  });

  it("rejects an unauthorized read before it can reach the shared cache", async () => {
    await createStream("wc-private", "secret");
    const response = await app.request(url("wc-private?offset=-1"), {}, env);
    expect(response.status).toBe(401);
    expect(response.headers.has("X-Workers-Cache")).toBe(false);
    expect(await response.text()).not.toContain("secret");
  });
});
