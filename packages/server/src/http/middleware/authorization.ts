import { errorResponse, ErrorCode } from "../shared/errors";
import { HEADER_STREAM_READER_KEY } from "../shared/headers";
import { applyCorsHeaders } from "./cors";
import { getStreamEntry } from "../../storage/registry";
import type { StreamMeta } from "./cache";
import type { ProjectJwtClaims } from "./authentication";

// ============================================================================
// Internal Helpers
// ============================================================================

function wrapAuthorizationError(
  status: number,
  code: ErrorCode,
  error: string,
  origin: string | null,
): Response {
  const resp = errorResponse(status, code, error);
  applyCorsHeaders(resp.headers, origin);
  return resp;
}

async function getStreamMeta(
  kv: KVNamespace | undefined,
  doKey: string,
): Promise<StreamMeta | null> {
  if (!kv) return null;
  const entry = await getStreamEntry(kv, doKey);
  if (!entry) return null;
  return {
    public: entry.public,
    readerKey: entry.readerKey,
  };
}

// ============================================================================
// Hono Middleware
// ============================================================================

// #region docs-authorize-request
/**
 * Stream-scoped auth middleware. Mounted on /v1/stream/*.
 * - Validates projectId/streamPath are present (400)
 * - For reads (GET/HEAD): requires a JWT for the stream, unless it is public
 * - For mutations: requires JWT with write/manage scope
 * - Sets `loadStreamMeta` in context on success. Stream metadata is a billed KV
 *   read, so it is loaded only when something needs it, at most once per request
 */
// biome-ignore lint: Hono context typing is complex; middleware is wired through the app
export async function authorizationMiddleware(
  c: any,
  next: () => Promise<void>,
): Promise<void | Response> {
  // #region docs-extract-stream-id
  const projectId = c.get("projectId");
  const doKey = c.get("streamPath");
  if (!projectId || !doKey) {
    return errorResponse(
      400,
      ErrorCode.MISSING_PROJECT_OR_STREAM_ID,
      "missing project or stream id",
    );
  }
  // #endregion docs-extract-stream-id

  const corsOrigin = c.get("corsOrigin");
  const jwtClaims: ProjectJwtClaims | null = c.get("jwtClaims");
  const method = c.req.method.toUpperCase();
  const isStreamRead = method === "GET" || method === "HEAD";

  let streamMeta: Promise<StreamMeta | null> | undefined;
  const loadStreamMeta = () => (streamMeta ??= getStreamMeta(c.env.REGISTRY, doKey));

  if (isStreamRead) {
    const tokenCoversStream =
      jwtClaims !== null &&
      (jwtClaims.stream_id === undefined || jwtClaims.stream_id === c.get("streamId"));
    if (!tokenCoversStream && !(await loadStreamMeta())?.public) {
      return jwtClaims
        ? wrapAuthorizationError(403, ErrorCode.FORBIDDEN, "forbidden", corsOrigin)
        : wrapAuthorizationError(401, ErrorCode.UNAUTHORIZED, "unauthorized", corsOrigin);
    }
  } else {
    if (!jwtClaims)
      return wrapAuthorizationError(401, ErrorCode.UNAUTHORIZED, "unauthorized", corsOrigin);
    if (jwtClaims.scope !== "write" && jwtClaims.scope !== "manage") {
      return wrapAuthorizationError(403, ErrorCode.FORBIDDEN, "forbidden", corsOrigin);
    }
  }

  c.set("loadStreamMeta", loadStreamMeta);

  await next();

  // HEAD responses: include reader key so clients can discover it
  if (method === "HEAD" && c.res?.ok) {
    const readerKey = (await loadStreamMeta())?.readerKey;
    if (readerKey) c.res.headers.set(HEADER_STREAM_READER_KEY, readerKey);
  }
}
// #endregion docs-authorize-request
