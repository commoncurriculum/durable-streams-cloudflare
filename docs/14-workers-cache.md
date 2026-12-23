# Chapter 14: Workers Cache

How stream reads are cached without a proxy in front of the Worker. Replaces the nginx proxy described in Chapters 2 and 7.

## What Changed

Cloudflare's CDN could not sit in front of a Worker, so an nginx proxy acted as an origin that forwarded to one. [Workers Cache](https://developers.cloudflare.com/workers/cache/) puts a tiered, request-collapsing cache in front of a Worker entrypoint, with no origin. Point a Custom Domain at the Worker and turn the cache on in `wrangler.toml`.

## Design

```
Client ──> default entrypoint ──> [Workers Cache] ──> CachedStreamReader ──> StreamDO
           auth, CORS,             HIT: stops here     no auth
           caches.default,
           in-flight coalescing
```

The cache is on `CachedStreamReader`, not on the default entrypoint. **A cache HIT runs no Worker code, so anything cached in front of the default entrypoint is served without a JWT check.** The default entrypoint authorizes every read and then forwards it.

It is tempting to rely on Cloudflare not caching requests that carry `Authorization`. That rule has an exception: such a response is stored when its `Cache-Control` contains `public`, `s-maxage` or `must-revalidate`, and stream reads are sent as `public`. Caching the default entrypoint could therefore serve private streams to anyone who knows the URL.

### What Is Shared

`CachedStreamReader` sets `Cloudflare-CDN-Cache-Control`, which Workers Cache reads instead of `Cache-Control`. The gateway strips it, so clients see the same headers as before.

| Response | Shared cache |
| --- | --- |
| Mid-stream read (immutable) | stored for its `max-age` |
| Long-poll read with data | stored for its `max-age` |
| Plain read at the tail | `no-store`, to keep read-after-write consistency |
| Long-poll timeout (204) | `no-store`. The cursor repeats within its interval, so a stored timeout would send clients into a tight loop |
| Errors | `no-store`. Workers Cache stores a 404 for 3 minutes if told nothing |

`stale-while-revalidate` is dropped, so a deleted stream is not served past its `max-age`.

These requests skip Workers Cache and go straight to the DO: `HEAD`, SSE, `offset=now`, conditional requests, and requests that ask for `no-cache`.

Only the URL is forwarded to the reader. Client headers cannot split the cache or change what is stored.

### Request Collapsing

Concurrent misses collapse in three places: the `inFlight` map (one isolate), `caches.default` (one data center, after the first response lands), and Workers Cache (one data center, while the first request is still running, plus an upper tier shared between data centers). The last one covers the cross-isolate gap that sentinel coalescing used to fill (Chapter 6).

Collapsing only applies to responses that turn out to be cacheable, so idle long-polls that end in a 204 still reach the DO once per isolate, as they do today.

## Cost

**This costs more than the proxy at high read volume.** Workers Cache bills every request at the normal Worker rate, HIT or not. A HIT saves CPU and Durable Object work, not the request charge. The call from the gateway to `CachedStreamReader` is billed as a request too. With the proxy, a CDN HIT was free.

For the Chapter 2 scenario (10K constant long-poll readers, about 6.5B requests a month):

| | Worker requests |
| --- | --- |
| CDN with proxy, 99% HIT | about $20/month (Chapter 2 totals this at $18) |
| Custom Domain with Workers Cache | about $1,950/month |

At low volume the difference is nothing, and there is no server to run. SSE avoids most of it at any volume, because one connection is one request. If long-poll traffic ever approaches this scale, revisit the choice.

## Setup

1. Export `CachedStreamReader` next to the Durable Object classes.
2. Add the cache config. Wrangler 4.107 or newer is required.

   ```toml
   [cache]
   enabled = true

   [exports.default]
   type = "worker"

   # Never enable this one: a HIT would skip the JWT check.
   [exports.default.cache]
   enabled = false

   [exports.CachedStreamReader]
   type = "worker"

   [exports.CachedStreamReader.cache]
   enabled = true
   ```

3. Serve the Worker from a Custom Domain.

   ```toml
   routes = [{ pattern = "streams.example.com", custom_domain = true }]
   ```

A Worker that does not export `CachedStreamReader` keeps working: reads go straight from the gateway to the DO.

## Verifying a Deployment

Miniflare does not emulate Workers Cache. Local tests cover the auth order, the headers and the wiring, but not a real HIT. After deploying:

1. Read the same mid-stream URL twice with a valid token and `Cache-Control` unset. `X-Cache` reports `caches.default`. `X-Workers-Cache` appears when the read went through Workers Cache and shows its status.
2. Read that URL again **without a token**. It must return 401. If it returns 200, the default entrypoint is being cached: disable `[cache]` and redeploy.

## Status

This supersedes the plans in PR #46 and PR #47. #47 enabled the cache on the default entrypoint, which has the authorization problem described above.
