---
"@durable-streams-cloudflare/server": patch
---

Serve shared stream reads through Workers Cache, behind the auth check. Export `CachedStreamReader` from your Worker and enable the cache on that entrypoint only (see docs/14-workers-cache.md). This removes the need for the nginx proxy, and `packages/proxy` is deleted. Workers that do not export `CachedStreamReader` behave as before.
