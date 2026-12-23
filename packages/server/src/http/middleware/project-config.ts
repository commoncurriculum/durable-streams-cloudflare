import { PROJECT_CONFIG_CACHE_MS } from "../shared/limits";
import { lookupProjectConfig } from "./authentication";
import type { ProjectConfig } from "./authentication";

const MAX_REMEMBERED_PROJECTS = 1_000;

/**
 * Sets `projectConfig` from KV. Stream reads reuse a config for
 * PROJECT_CONFIG_CACHE_MS, because KV reads are billed and long-poll clients
 * read all day. Everything else sees the latest config KV has. Missing projects
 * are not remembered, so a new project works as soon as KV has it.
 */
export function createProjectConfigMiddleware() {
  const remembered = new Map<string, { config: ProjectConfig; expiresAt: number }>();

  // biome-ignore lint: Hono context typing is complex; middleware is wired through the app
  return async (c: any, next: () => Promise<void>): Promise<void> => {
    const projectId = c.get("projectId");
    if (!projectId || !c.env.REGISTRY) return next();

    const isStreamRead = c.get("streamPath") && (c.req.method === "GET" || c.req.method === "HEAD");
    const hit = isStreamRead ? remembered.get(projectId) : undefined;
    if (hit && Date.now() < hit.expiresAt) {
      c.set("projectConfig", hit.config);
      return next();
    }

    const config = await lookupProjectConfig(c.env.REGISTRY, projectId);
    if (config && isStreamRead) {
      if (remembered.size >= MAX_REMEMBERED_PROJECTS) remembered.clear();
      remembered.set(projectId, { config, expiresAt: Date.now() + PROJECT_CONFIG_CACHE_MS });
    }
    c.set("projectConfig", config);
    return next();
  };
}
