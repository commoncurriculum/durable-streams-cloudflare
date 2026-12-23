import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { SignJWT } from "jose";
import { createStreamWorker } from "../../../../src/http/router";
import { PROJECT_CONFIG_CACHE_MS } from "../../../../src/http/shared/limits";

// KV reads are billed per operation, and a long-poll client repeats its read
// all day. These tests pin how many KV reads each kind of read costs.

const SECRET = "kv-reads-secret";

async function createToken(claims: Record<string, unknown> = {}, secret = SECRET) {
  return new SignJWT({ scope: "write", ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("test-user")
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(secret));
}

describe("KV reads per stream read", () => {
  let project: string;
  let app: ReturnType<typeof createStreamWorker>["app"];
  let token: string;
  let kvGet: ReturnType<typeof vi.fn>;

  async function request(path: string, init: RequestInit = {}, auth: string | null = token) {
    const ctx = createExecutionContext();
    const headers = new Headers(init.headers);
    if (auth) headers.set("Authorization", `Bearer ${auth}`);
    // The real KV binding, with its reads counted.
    const REGISTRY = new Proxy(env.REGISTRY, {
      get(target, key) {
        if (key === "get") return kvGet;
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const response = await app.request(
      `/v1/stream/${project}/${path}`,
      { ...init, headers },
      { ...env, REGISTRY },
      ctx,
    );
    const body = await response.text();
    await waitOnExecutionContext(ctx);
    return { status: response.status, headers: response.headers, body };
  }

  async function createStream(id: string, query = "") {
    const created = await request(`${id}${query}`, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: "hello",
    });
    expect(created.status).toBe(201);
    return created.headers.get("Stream-Next-Offset")!;
  }

  beforeEach(async () => {
    project = `kv-${crypto.randomUUID()}`;
    app = createStreamWorker().app;
    token = await createToken();
    kvGet = vi.fn((key: string, type: "json") => env.REGISTRY.get(key, type));
    await env.REGISTRY.put(project, JSON.stringify({ signingSecrets: [SECRET] }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads KV once, then not at all, for authorized tail reads", async () => {
    await createStream("s");
    kvGet.mockClear();

    expect((await request("s?offset=-1")).body).toBe("hello");
    expect(kvGet.mock.calls.map(([key]) => key)).toEqual([project]);

    expect((await request("s?offset=-1")).body).toBe("hello");
    expect(kvGet).toHaveBeenCalledTimes(1);
  });

  it("re-reads the project config once it expires", async () => {
    await createStream("s");
    await request("s?offset=-1");
    kvGet.mockClear();

    vi.useFakeTimers({ now: Date.now() + PROJECT_CONFIG_CACHE_MS, toFake: ["Date"] });
    await request("s?offset=-1");
    expect(kvGet.mock.calls.map(([key]) => key)).toEqual([project]);
  });

  it("stops accepting a removed signing key for reads once the config expires", async () => {
    await createStream("s");
    expect((await request("s?offset=-1")).status).toBe(200);
    await env.REGISTRY.put(project, JSON.stringify({ signingSecrets: ["new-secret"] }));

    vi.useFakeTimers({ now: Date.now() + PROJECT_CONFIG_CACHE_MS, toFake: ["Date"] });
    expect((await request("s?offset=-1")).status).toBe(401);
  });

  it("rejects a write with a removed signing key at once", async () => {
    await createStream("s");
    expect((await request("s?offset=-1")).status).toBe(200);
    await env.REGISTRY.put(project, JSON.stringify({ signingSecrets: ["new-secret"] }));

    const append = await request("s", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "more",
    });
    expect(append.status).toBe(401);
  });

  it("does not remember that a project is missing", async () => {
    await env.REGISTRY.delete(project);
    expect((await request("s?offset=-1")).status).toBe(401);
    await env.REGISTRY.put(project, JSON.stringify({ signingSecrets: [SECRET] }));
    expect((await request("s?offset=-1")).status).toBe(404);
  });

  it("still serves public streams to clients without a covering token", async () => {
    await createStream("open", "?public=true");
    await createStream("private");
    const otherStream = await createToken({ stream_id: "elsewhere" });

    expect((await request("open?offset=-1", {}, null)).status).toBe(200);
    expect((await request("open?offset=-1", {}, otherStream)).status).toBe(200);
    expect((await request("private?offset=-1", {}, null)).status).toBe(401);
    expect((await request("private?offset=-1", {}, otherStream)).status).toBe(403);
  });

  it("returns the reader key on HEAD", async () => {
    await createStream("s");
    const head = await request("s", { method: "HEAD" });
    expect(head.headers.get("Stream-Reader-Key")).toMatch(/^rk_/);
  });

  it("serves a cacheable read, uncached, when the reader key lookup fails", async () => {
    const tail = await createStream("s");
    await request("s", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: " world",
    });
    kvGet.mockImplementation(async (key: string, type: "json") => {
      if (key !== project) throw new Error("KV unavailable");
      return env.REGISTRY.get(key, type);
    });

    const path = `s?offset=${tail}&live=long-poll`;
    for (let i = 0; i < 2; i++) {
      const read = await request(path);
      expect(read.status).toBe(200);
      expect(read.body).toBe(" world");
      expect(read.headers.get("X-Cache")).toBe("MISS");
    }
  });
});
