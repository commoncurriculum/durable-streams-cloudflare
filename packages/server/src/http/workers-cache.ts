import { WorkerEntrypoint, exports as workerExports } from "cloudflare:workers";
import type { BaseEnv } from "./router";
import { isSharedCacheable } from "./middleware/cache";
import { errorResponse, ErrorCode } from "./shared/errors";
import { parseStreamPathFromUrl } from "./shared/stream-path";

// Workers Cache reads this header in preference to Cache-Control, so the shared
// cache policy can differ from the one sent to clients. The gateway strips it.
const HEADER_SHARED_CACHE_CONTROL = "Cloudflare-CDN-Cache-Control";

/** Reports what Workers Cache did, since X-Cache only describes `caches.default`. */
export const HEADER_WORKERS_CACHE = "X-Workers-Cache";

/**
 * Stream reads, with Workers Cache in front (see `[exports.CachedStreamReader]`
 * in wrangler.toml). Concurrent reads of one URL collapse into a single DO
 * round-trip across every isolate in the colo.
 *
 * SECURITY: this entrypoint does no auth, and a cache HIT runs no code at all.
 * It is only reachable through this Worker's own `exports`, from a gateway that has already
 * authorized the request. Never bind a route or a service binding to it.
 */
export class CachedStreamReader extends WorkerEntrypoint<BaseEnv> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const stream = parseStreamPathFromUrl(url.pathname);
    if (!stream) {
      return errorResponse(
        400,
        ErrorCode.MISSING_PROJECT_OR_STREAM_ID,
        "missing project or stream id",
      );
    }

    const stub = this.env.STREAMS.getByName(stream.path);
    const response = await stub.routeStreamRequest(stream.path, request);

    const headers = new Headers(response.headers);
    headers.set(HEADER_SHARED_CACHE_CONTROL, sharedCacheControl(response, isLongPoll(url)));
    return new Response(response.body, { status: response.status, headers });
  }
}

type StreamReader = { fetch(request: Request): Promise<Response> };

/**
 * Read a stream through Workers Cache. Returns null when the request must go
 * straight to the DO: this Worker does not export `CachedStreamReader`, or the
 * request is one whose response cannot be shared.
 *
 * Callers must have authorized the request first.
 */
export async function readThroughWorkersCache(
  request: Request,
  reader = (workerExports as { CachedStreamReader?: StreamReader }).CachedStreamReader,
): Promise<Response | null> {
  if (!reader || !isSharedRead(request)) return null;

  // Forward the URL alone. An Authorization header would affect whether the
  // response is stored, and Range would make the cache slice the body.
  const response = await reader.fetch(new Request(request.url));

  const headers = new Headers(response.headers);
  headers.delete(HEADER_SHARED_CACHE_CONTROL);
  const status = headers.get("CF-Cache-Status");
  if (status) headers.set(HEADER_WORKERS_CACHE, status);
  return new Response(response.body, { status: response.status, headers });
}

function isLongPoll(url: URL): boolean {
  return url.searchParams.get("live") === "long-poll";
}

function isSharedRead(request: Request): boolean {
  if (request.method !== "GET") return false;
  // The DO answers conditional requests with a 304 meant for one client.
  if (request.headers.has("If-None-Match")) return false;
  const url = new URL(request.url);
  if (url.searchParams.has("live") && !isLongPoll(url)) return false;
  return url.searchParams.get("offset") !== "now";
}

/**
 * Always explicit: Workers Cache stores a response that has no cache directives
 * (a 200 for 2 hours). Drops `stale-while-revalidate` so that a deleted stream
 * is not served for minutes past its max-age.
 */
function sharedCacheControl(response: Response, longPoll: boolean): string {
  if (response.status !== 200 || !isSharedCacheable(response, longPoll)) return "no-store";
  const maxAge = /max-age=(\d+)/.exec(response.headers.get("Cache-Control") ?? "");
  return maxAge ? `public, max-age=${maxAge[1]}` : "no-store";
}
