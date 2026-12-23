# Durable Streams on Cloudflare

Real-time append-only logs and pub/sub fan-out on Cloudflare Workers + Durable Objects.

Implements the [Durable Streams](https://github.com/electric-sql/durable-streams) protocol by Electric SQL. Conformance-tested against the official test suite.

## Why

Cloudflare has all the primitives for real-time streaming — Durable Objects for sequencing, SQLite for durable writes, R2 for cold storage, WebSockets for push — but wiring them together correctly is hard. The billing model punishes you if you get it wrong: a naive SSE implementation costs **$4,000/month** for 1,000 connections. DO hibernation and request collapsing bring that down by orders of magnitude (see the [cost analysis](docs/02-cost-analysis.md)).

This project handles that wiring: the hibernation bridge, the cache headers, the segment rotation, the producer fencing — so you get a standards-compliant streaming API that scales on Cloudflare without surprise bills.

## What's in the Box

The CLI setup wizard deploys up to **four Workers** (all optional — pick what you need):

| Component                                                   | Package                                                  | What                                                                                                                |
| ----------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Server Worker** — Durable Streams + Pub/Sub on CF Workers | [`@durable-streams-cloudflare/server`](packages/server/) | One DO per stream, SQLite hot log, R2 cold segments, pub/sub fan-out, CDN caching, long-poll + SSE, DO hibernation. |

All functionality is in a single worker package.

## Quick Start

```bash
# 1. Log in to Cloudflare
pnpx wrangler login

# 2. Run the setup wizard
pnpx @durable-streams-cloudflare/cli setup
```

The wizard asks which of the four workers to deploy, creates the Cloudflare resources (R2 bucket, KV namespace), scaffolds a pnpm workspace, installs dependencies, and deploys.

Then create your first project (generates a JWT signing secret for auth):

```bash
pnpx @durable-streams-cloudflare/cli create-project
```

---

## Part 1: Durable Streams

A Cloudflare Worker implementation of the [Durable Streams](https://github.com/electric-sql/durable-streams) HTTP protocol — append-only logs with real-time delivery.

### Why Durable Streams

You need an ordered, durable log that clients can read in real time. Think collaborative editing, activity feeds, event sourcing, or any case where multiple clients need to catch up from an offset and then tail new writes as they arrive.

Durable Streams gives you that as an HTTP protocol: `PUT` to create, `POST` to append, `GET` to read (with catch-up, long-poll, and SSE). Offsets, producer fencing, idempotent appends — it's all in the spec.

This package implements that spec on Cloudflare:

- **One Durable Object per stream** — single-threaded sequencer, strong ordering, no coordination overhead
- **SQLite hot log** — writes ACK after a single SQLite transaction (no object storage in the write path)
- **R2 cold segments** — historical data rotates to immutable R2 objects automatically
- **SSE via DO hibernation** — an internal WebSocket bridge lets the DO sleep between writes; edge workers hold client SSE connections at zero cost
- **Collapsed reads** — concurrent reads at the same offset are served from Workers Cache, not the Durable Object

### Try It

```bash
URL=https://durable-streams.<your-subdomain>.workers.dev

# Create a stream
curl -X PUT -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  $URL/v1/stream/my-project/my-stream

# Append a message
curl -X POST -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{"op":"insert","text":"hello"}' \
  $URL/v1/stream/my-project/my-stream

# Catch-up read
curl -H "Authorization: Bearer $JWT" \
  "$URL/v1/stream/my-project/my-stream?offset=0000000000000000_0000000000000000"

# SSE (real-time tail)
curl -N -H "Authorization: Bearer $JWT" \
  "$URL/v1/stream/my-project/my-stream?offset=0000000000000000_0000000000000000&live=sse"
```

See the [server README](packages/server/README.md) for the full API, auth options, and configuration.

---

## Part 2: Pub/Sub on Durable Streams

Built into the same server worker — session-based pub/sub fan-out on top of Durable Streams.

### Why Pub/Sub

Durable Streams gives you one stream per resource. But often a client cares about _many_ resources — an editor watching hundreds of small objects across a project, or a dashboard tracking dozens of feeds. You don't want the client opening hundreds of SSE connections.

The subscription layer solves this: each client gets a **session stream**. Subscribe a session to any number of source streams. When a message is published, the subscription worker fans it out — writing a copy to every subscriber's session stream. The client reads a single SSE connection from the streams worker and gets updates from all their subscriptions.

- **Publish once, fan out to N** — the publisher doesn't know or care how many subscribers exist
- **Session streams are real Durable Streams** — clients read them via the streams worker with full catch-up, CDN caching, and SSE
- **Automatic cleanup** — sessions expire via TTL, a cron job removes stale subscriptions
- **Producer deduplication** — fan-out writes use producer fencing, so retries are idempotent

### Try It

```bash
URL=https://durable-streams.<your-subdomain>.workers.dev

# First, create a source stream
curl -X PUT -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  $URL/v1/stream/my-project/chat-room-1

# Subscribe a session to that stream
curl -X POST -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{"estuaryId":"user-alice"}' \
  $URL/v1/estuary/subscribe/my-project/chat-room-1

# Publish a message — fans out to all subscribers
curl -X POST -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{"text":"hello world"}' \
  $URL/v1/stream/my-project/chat-room-1

# Read the session stream via SSE
curl -N -H "Authorization: Bearer $JWT" \
  "$URL/v1/stream/my-project/user-alice?offset=0000000000000000_0000000000000000&live=sse"
```

See the [server README](packages/server/README.md) for the full API, session lifecycle, and configuration.

---

## Part 3: Read Caching

Reads are cached with [Workers Cache](https://developers.cloudflare.com/workers/cache/), so many clients at the same position in a stream cost one Durable Object round-trip. No proxy or origin server is needed: serve the Worker from a Custom Domain and enable the cache in `wrangler.toml`.

```
Client → Server Worker (auth) → Workers Cache → CachedStreamReader → DO
                                HIT: stops here
```

The Worker checks auth on every read before the cache is consulted. Do not enable the cache on the default entrypoint, because a cache HIT skips the Worker and its auth check.

Every read is billed as a Worker request, including cache HITs. Prefer SSE to long-poll when you have many constant readers. [Chapter 14](docs/14-workers-cache.md) has the design, the setup and the cost comparison.

---

## Part 4: Admin Dashboard

Optional TanStack Start app deployed as a Cloudflare Worker. Connects to the server worker via service bindings (no auth tokens needed) and reads metrics from Analytics Engine.

- **Overview** — stream activity stats, throughput timeseries, hot streams, full stream list
- **Inspect** — drill into a stream to see metadata, ops count, R2 segments, producer state, real-time client counts (WebSocket/SSE/long-poll)
- **Subscription metrics** — publishes/min, fanout latency, active sessions/streams, success rates
- **Test** — create streams, append messages, subscribe/unsubscribe, publish from the browser with live SSE event logs

The dashboard uses [Cloudflare Zero Trust](https://developers.cloudflare.com/cloudflare-one/applications/) for authentication — without it, it's publicly accessible.

---

## Architecture

```
Writes
  Client ── POST /v1/stream/:project/:id ──> Edge Worker (auth, CORS)
                                               └──> StreamDO ──> SQLite
                                                     ├── broadcast to live readers
                                                     └── R2 rotation (when full)

SSE Reads
  Client <── SSE ──── Edge Worker <── WebSocket (Hibernation API) ──── StreamDO
                      (idle = $0)                                       (sleeps between
                                                                         writes)

Pub/Sub Fan-Out (built into same worker)
  Publisher ── POST /v1/stream/:project/:id ──> Edge Worker
                                                  └──> StreamDO ──> SQLite
                                                       └──> SubscriptionDO: get subscribers
                                                            └──> Fan-out to session streams (via RPC)
```

## Manual Setup

If you prefer to set things up by hand instead of using the CLI, see the [server README](packages/server/README.md) for worker setup, wrangler.toml, and auth configuration.

## Releasing

This repo uses [Changesets](https://github.com/changesets/changesets) for versioning and npm publishing.

1. **Add a changeset** before merging your PR:

   ```bash
   pnpm changeset
   ```

   Pick which packages changed and whether it's a patch, minor, or major bump.

2. **Merge to main.** The publish workflow opens a "chore: version packages" PR that bumps versions and updates changelogs.

3. **Merge the version PR.** The workflow publishes to npm automatically.

All public packages (`server`, `cli`) stay on the same version number via the `fixed` config in `.changeset/config.json`.

## Credits

The streams worker implements the [Durable Streams](https://github.com/electric-sql/durable-streams) protocol by Electric SQL. Conformance-tested against the official test suite.

## License

MIT
