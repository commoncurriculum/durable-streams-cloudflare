---
"@durable-streams-cloudflare/server": patch
---

Make long-poll reads cheaper. The edge worker now holds waiting long-polls, so a stream's Durable Object can hibernate instead of being billed for the whole wait. Idle polls wait 25 seconds instead of 4 (override with `LONG_POLL_TIMEOUT_MS`), and stream reads reuse a project's config for 10 seconds instead of reading KV every time. The nginx proxy package is gone. When 10,000 long-polls already wait on one stream, more get a 503 with `Retry-After` instead of an immediate 204. A removed signing key keeps working for reads for up to 10 more seconds.
