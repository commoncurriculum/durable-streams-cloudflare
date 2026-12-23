---
"@durable-streams-cloudflare/server": patch
---

Make long-poll reads cheaper. Idle polls wait 25 seconds instead of 4 (override with `LONG_POLL_TIMEOUT_MS`), and stream reads reuse a project's config for 10 seconds instead of reading KV every time. A removed signing key keeps working for reads for up to 10 more seconds.
