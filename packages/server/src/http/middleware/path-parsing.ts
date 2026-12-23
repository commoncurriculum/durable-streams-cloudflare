import { parseStreamPathFromUrl, PROJECT_ID_PATTERN } from "../shared/stream-path";

/** Sets `projectId`, `streamId`, `streamPath` and `estuaryId` from the URL. */
// biome-ignore lint: Hono context typing is complex; middleware is wired through the app
export async function pathParsingMiddleware(c: any, next: () => Promise<void>): Promise<void> {
  const url = new URL(c.req.url);

  // Stream routes: parse /v1/stream/<project>/<stream>
  const streamPath = parseStreamPathFromUrl(url.pathname);
  if (streamPath) {
    c.set("projectId", streamPath.projectId);
    c.set("streamId", streamPath.streamId);
    c.set("streamPath", streamPath.path);
  }

  // Parse route segments for config and estuary routes
  const segments = url.pathname.split("/").filter(Boolean);

  // Config routes: /v1/config/:projectId
  if (segments[0] === "v1" && segments[1] === "config" && segments.length === 3) {
    if (PROJECT_ID_PATTERN.test(segments[2])) c.set("projectId", segments[2]);
  }

  // Estuary routes: /v1/estuary/subscribe/* or /v1/estuary/*
  if (segments[0] === "v1" && segments[1] === "estuary") {
    if (segments[2] === "subscribe" && segments.length >= 4) {
      // /v1/estuary/subscribe/<projectId>/<streamId>
      // Everything after "subscribe" is the projectId/streamId combined
      const remainingPath = segments.slice(3).join("/");
      const idx = remainingPath.indexOf("/");
      if (idx === -1) {
        // Only projectId provided
        c.set("projectId", remainingPath);
      } else {
        // projectId/streamId
        c.set("projectId", remainingPath.slice(0, idx));
        c.set("streamId", remainingPath.slice(idx + 1));
      }
    } else if (segments.length >= 3) {
      // /v1/estuary/<projectId>/<estuaryId>
      // Everything after "estuary" is the projectId/estuaryId combined
      const remainingPath = segments.slice(2).join("/");
      const idx = remainingPath.indexOf("/");
      if (idx === -1) {
        // Only projectId provided
        c.set("projectId", remainingPath);
      } else {
        // projectId/estuaryId
        c.set("projectId", remainingPath.slice(0, idx));
        c.set("estuaryId", remainingPath.slice(idx + 1));
      }
    }
  }

  return next();
}
