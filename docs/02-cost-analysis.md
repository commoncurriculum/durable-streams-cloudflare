# Chapter 2: Cost Analysis and Design Drivers

Every major architectural decision in this system was driven by Cloudflare's billing model. This chapter documents the cost analysis that motivated the move from SSE-on-DO to WebSocket Hibernation, from Worker-only caching to CDN request collapsing, and ultimately to the VPS proxy architecture.

## Cloudflare Pricing Reference

| Resource | Rate | Included (Workers Paid $5/mo) |
|----------|------|-------------------------------|
| Worker requests | $0.30/M | 10M |
| DO requests | $0.15/M | 1M |
| DO duration | $12.50/M GB-seconds | 400K GB-s |
| DO WebSocket messages | incoming counted at 20:1 ratio | — |
| SQLite storage writes | $1.00/M rows written | — |
| SQLite storage | $0.20/GB-month | — |
| Cache API (`caches.default`) | **FREE** | unlimited |
| Bandwidth/egress | **$0** | unlimited |

Each DO gets 128 MB of memory, so one DO alive for one second = 0.125 GB-s.

## The DO Duration Problem

An open SSE response stream counts as an in-progress request — the DO **cannot hibernate** and stays fully billed for the entire connection duration.

At $12.50/M GB-seconds with 128 MB per DO:
- **1 DO alive 24/7 = ~$4.05/month** just in duration billing
- 1,000 concurrent SSE connections = 1,000 DOs that can never sleep

### Transport Cost Comparison (1,000 Concurrent Connections)

| Transport | DO State | Hourly Cost | Monthly (24/7) |
|-----------|----------|-------------|----------------|
| **SSE (direct to DO)** | Always awake | $5.79 | ~$4,170 |
| **Long-Poll (waiting inside the DO)** | Awake while any poll waits | $5.96 | ~$4,290 |
| **Long-Poll (waiting at the edge, current)** | Sleeps between writes and polls | Mostly requests, see below | Mostly requests |
| **WebSocket + Hibernation** | Sleeps between writes | $0.06 | ~$43 |

WebSocket Hibernation is **~100x cheaper** because the DO only bills for the milliseconds of actual request processing (~10ms per write). Hibernation-eligible DOs are not billed even before the runtime has actually hibernated them.

### The Internal WebSocket Bridge

This cost analysis led directly to the architecture in Chapter 1:

```
Client <── SSE ──── Edge Worker <── WebSocket (Hibernation API) ──── StreamDO
                    (CPU-time billing,                                (sleeps between
                     idle = $0)                                       writes)
```

- Client sees standard SSE (no code changes needed)
- Edge worker holds the SSE stream (free — CPU-time billing, idle = $0)
- DO uses the Hibernation API — billing stops instantly when no active requests remain
- Write arrives → DO wakes for ~10ms → broadcasts WS message → sleeps
- **~100x cost reduction** vs SSE directly to DO

Long-poll uses the same bridge: the edge worker holds the client's request, and the DO keeps only a hibernatable WebSocket. When data arrives, the edge worker waits `LONG_POLL_BATCH_MS` (default 5s) for more and then answers with all of it, so a busy stream costs each reader at most one poll per 5 seconds.

## What Channels and Updates Cost

`test/unit/http/v1/streams/realtime/billed-operations.test.ts` counts every billed operation against the real bindings, and fails when a count changes. At list prices:

| Billed item | Price | Per update | Per poll |
|-------------|-------|------------|----------|
| Worker request | $0.30/M | 1 | 1 |
| DO request | $0.15/M | 2 (the stream, and its subscriber list) | 1, plus 1 WebSocket message (1/20) |
| KV read | $0.50/M | 1 | 1 at most, 0 if the worker saw the project in the last 10s |
| SQLite row written | $1.00/M | 4.003, including moving it to R2 | 0 |
| R2 write | $4.50/M | 0.001 | 0 |
| Worker CPU (2 ms allowed) | $0.02/M ms | $0.04/M | $0.04/M |
| DO duration (2 × 10 ms allowed) | $12.50/M GB-s | $0.03/M | $0.03/M |
| **Total per million** | | **$5.18** | **$1.03** |

CPU and duration are the only allowances. They are 1% and 7% of the totals.

A reader polls at most `min(720, 144 + updates)` times an hour: every 25 seconds when idle, one more for each update, and never more than once per 5 seconds, as long as 5 seconds of updates fit in one 256 KB response. So, for one reader per channel, 8 hours a day, 22 days a month:

| Channels | Updates per channel | Updates cost | Polls cost | **Total per month** |
|----------|---------------------|--------------|------------|---------------------|
| 1,000 | none | $0 | $26 | **$26** |
| 1,000 | 12 per hour | $11 | $28 | **$39** |
| 1,000 | 60 per hour | $55 | $37 | **$92** |
| 1,000 | 1 every 5 seconds | $656 | $130 | **$787** |
| 1,000 | 1 per second | $3,282 | $130 (was $678 without batching) | **$3,412** |

Costs scale linearly with channels. More readers on a channel multiply only the polls. These are upper limits: they ignore the included monthly usage, which other Workers on the account share. They leave out the $5 plan, stored data, fan-out to subscribers, and exporting logs and traces.

On a busy stream the updates cost far more than the reads. Sending several messages in one append is the way to cut that.

## Worker Request Cost Dominance

Even with Hibernation solving DO duration costs, Worker request volume dominates at scale.

At 10K concurrent readers with long-poll (assuming 1 request every 4s; idle polls now wait 25s):
- **Worker requests**: ~216K/min = 6.5B/month = **$1,950/month**
- DO requests at 91% cache HIT: 585M/month = $87.60
- DO requests at 99% cache HIT: 65M/month = $9.75

Improving HIT rate from 91% to 99% saves ~$78/month in a $2,000+ scenario. **The Worker request cost is the real problem, not DO requests.**

SSE/WebSocket eliminates repeated HTTP requests entirely, bringing the same scenario to ~$195/month.

## The CDN Insight: HITs = $0

Cloudflare CDN serves cached responses **without executing the Worker at all**. A CDN HIT costs $0 in Worker requests, $0 in DO requests, and $0 in bandwidth.

```
CDN HIT path:   Client → Cloudflare CDN → cached response ($0)
CDN MISS path:  Client → Cloudflare CDN → Worker → DO ($0.30/M + $0.15/M)
```

This changes the cost model entirely. With 99% CDN HIT rate, 10K long-poll readers generate:
- 6.5B requests/month total
- 65M CDN MISSes → Worker executions → **$19.50/month** in Worker requests
- 65M DO requests → **$9.75/month**
- 6.435B CDN HITs → **$0**

But `caches.default` (the Workers Cache API) does **not** provide CDN-level caching. It's per-datacenter and still requires the Worker to execute. To get true CDN caching, the request must go through a CDN-proxied hostname.

## Phase-by-Phase Cost Evolution

At 10K readers, 1 write/second, 30 days:

| Phase | Architecture | Worker Cost | DO Cost | Other | **Total/mo** |
|-------|-------------|-------------|---------|-------|-------------|
| Baseline | No caching | $7,800 | $3,900 | — | **$11,700** |
| Phases 1–3 | Deterministic cursors, `caches.default` only | $7,800 | $3,900 | — | **$11,700** |
| Phases 4–6 | Sentinel + stagger + WS bridge (91% HIT) | $7,800 | $345 | — | **$8,145** |
| **Phase 7 (optimistic)** | **CDN + VPS proxy (99% HIT)** | **$8** | **$4** | **$6 VPS** | **$18** |
| Phase 7 (pessimistic) | CDN + VPS proxy (79% HIT) | $78 | $8 | $6 VPS | **$92** |

The 650x cost reduction from $11,700 to $18 comes from two insights stacked together:
1. **WebSocket Hibernation** eliminates DO duration billing (~100x cheaper)
2. **CDN request collapsing** eliminates Worker execution for HITs (~100x cheaper again)

## Why the VPS Proxy Was Removed

Cloudflare runs a Worker before its CDN cache, so CDN HITs are free only when the hostname's origin isn't a Worker. Earlier deployments used an nginx proxy as that origin:

```
Client → Cloudflare CDN → nginx (VPS) → Cloudflare Worker → DO
```

The proxy only paid off when many readers long-polled the same busy stream, so that they shared cached responses. The expected use is 1 to 10 readers per stream. Idle polls end in an uncacheable 204, so it never helped quiet streams either. The CDN figures in this chapter describe the old setup.

If a deployment does have hundreds of long-poll readers on one busy stream, use SSE for it, or put a proxy that isn't a Worker in front.

## CDN Alternative Comparison

| Option | Monthly Cost (10K readers) | Notes |
|--------|---------------------------|-------|
| **Cloudflare CDN + $6 VPS** | **$18** | Used until December 2026. CDN HITs = $0 |
| Oracle Cloud Free + CF CDN | $8 | Free VM, same architecture |
| Bunny CDN | ~$67 | Bandwidth-based pricing, no per-request charges |
| Cloudflare Enterprise | $5,078+ | No VPS needed, but $5K+ plan cost |
| CloudFront + VPS | ~$19,500 | $0.0075/10K requests even for HITs |

CloudFront is unusable because it charges per request even for cache hits. Cloudflare's model (CDN HITs = $0) is what makes the whole architecture viable.

## Fan-Out Write Amplification

For the subscription layer (Chapter 9), each publish fans out to N subscribers:

At 1–10 subscribers per stream (the actual use case for the text editor):
- 1 publish = 1–10 fan-out writes
- At $1/million rows written, this is ~$3/month at 1,000 messages/day with 100 average subscribers
- Write amplification is not a cost concern at this subscriber count

## Beyond Core: Full System Costs

The cost model above focuses on the core worker. A full deployment includes additional cost-generating components.

### Updated Pricing Reference

| Resource | Rate | Notes |
|----------|------|-------|
| KV reads | $0.50/M | Both core and subscription read REGISTRY KV on every authenticated request |
| KV writes | $5.00/M | Only on project registration (rare) |
| R2 Class A ops (write) | $4.50/M | Segment rotation writes |
| R2 Class B ops (read) | $0.36/M | Cold catch-up reads |
| R2 storage | $0.015/GB-month | Segment data |
| Queue messages | $0.40/M | Subscription fanout queue (if enabled) |
| Analytics Engine writes | Free | Included in Workers Paid plan |
| Cron triggers | $0.30/M | Subscription session cleanup (every 5 min) |

### KV Read Costs (REGISTRY)

Every authenticated request to either core or subscription reads the project's signing secret from the `REGISTRY` KV namespace. At $0.50/M reads, this adds a per-request baseline cost.

At the 10K reader scenario (6.5B requests/month total, 99% CDN HIT rate):
- 65M CDN MISSes reach the core Worker, each triggering a KV read = **$32.50/month**
- This is the second-largest cost after Worker requests in the CDN-proxied model

Stream reads reuse a project's config for 10 seconds per Worker instance (`PROJECT_CONFIG_CACHE_MS`), so most reads skip this lookup. A removed signing key keeps working for reads for up to that much longer. Writes and config routes always read KV.

### R2 Operation Costs

Segment rotation writes each stream's hot log to R2 when thresholds are hit (default: 1000 messages or 4 MB). For a stream receiving 1 write/second:

- ~86,400 messages/day / 1,000 per segment = ~86 rotations/day = ~2,580/month
- Each rotation: 1 Class A write = $4.50/M → negligible at low stream counts
- At 1,000 active streams: 2.58M rotations/month = **$11.61/month** in Class A ops
- R2 storage depends on retention — at 100 KB per segment, 2,580 segments/month/stream = ~258 MB/month/stream

Cold catch-up reads (Class B: $0.36/M) are only significant for streams with heavy historical read traffic.

### Subscription Worker Costs

The subscription layer (Chapter 9) introduces its own cost-generating components:

| Component | Cost driver | Rate |
|-----------|------------|------|
| SubscriptionDO requests | One per publish (routes to per-stream DO) | $0.15/M |
| SessionDO requests | One per subscribe/unsubscribe/touch/delete | $0.15/M |
| Core RPC (fanout) | N `postStream` calls per publish (one per subscriber) | $0.15/M DO requests on core side |
| Queue messages | If fanout exceeds `FANOUT_QUEUE_THRESHOLD`, messages are queued | $0.40/M |
| Cron trigger | Session cleanup runs every 5 minutes (288/day) | $0.30/M invocations |
| Analytics Engine | Writes a data point for every publish, fanout, subscribe, unsubscribe, session event, and HTTP request | Free on Workers Paid |

**Fan-out cost amplification**: Each publish to a stream with N subscribers generates:
- 1 SubscriptionDO request (read subscriber list)
- 1 core `postStream` RPC per subscriber (N total) — each is a DO request on the core side
- 4N SQLite rows written on core (see below)

At 100 subscribers and 1,000 publishes/day:
- SubscriptionDO: 1,000 requests/day
- Core DO (fanout): 100,000 requests/day = 3M/month = **$0.45/month**
- SQLite writes: 400,000 rows/day = 12M/month = **$12.00/month**

### SQLite Row Write Costs

Each append to a stream is billed as 4 rows: the `ops` insert, its index entry, the `stream_meta` update, and the later delete when the message moves to R2. At $1.00/M rows written, counting 30 days of 24 hours:

| Scenario | Writes/month | SQLite cost |
|----------|-------------|-------------|
| 1 stream, 1 write/sec | 10.4M rows | $10.40 |
| 100 streams, 1 write/sec each | 1.04B rows | $1,040 |
| + fanout to 10 subscribers each | 11.4B rows | $11,400 |

Fan-out amplifies SQLite writes because each subscriber's session stream gets its own append. This is the most significant cost multiplier for high-subscriber-count deployments, though it only matters at scales well beyond the target use case (1-10 subscribers per stream for the text editor).

### Analytics Engine

Both core and subscription write data points to Analytics Engine for every operation. AE is free on the Workers Paid plan with no per-write charges. Write volume at scale could be substantial (every HTTP request, every append, every fanout write, every subscribe/unsubscribe, every session event), but this has no cost impact under current pricing.

## Key Takeaway

The cost model drives the architecture:
1. **DO duration billing** → WebSocket Hibernation (DO sleeps between writes)
2. **Worker request volume** → CDN caching (HITs never reach the Worker)
3. **CDN HITs = $0** → VPS proxy to get traffic through the CDN layer
4. **Cloudflare-specific pricing** → Cloudflare CDN is uniquely suited (no per-request HIT charges)
