---
"@durable-streams-cloudflare/server": patch
---

Enforce the JWT `stream_id` claim on private stream reads. GET and HEAD return 403 when the requested stream differs from the token's stream.
