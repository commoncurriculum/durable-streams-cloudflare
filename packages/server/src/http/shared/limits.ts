export const MAX_CHUNK_BYTES = 256 * 1024;
export const MAX_APPEND_BYTES = 8 * 1024 * 1024;
export const OFFSET_WIDTH = 16;
export const SSE_RECONNECT_MS = 55_000;
/**
 * How long an idle long-poll waits before returning 204. Every 204 costs the
 * client another billed request that no cache can absorb, so longer is cheaper.
 * Must stay below 30 seconds, which is how long a worker can outlive a client
 * that disconnects while other readers share its request, and below the read
 * timeout of any proxy you put in front.
 * Override with the LONG_POLL_TIMEOUT_MS variable.
 */
export const LONG_POLL_TIMEOUT_MS_DEFAULT = 25_000;
/**
 * Once a waiting long-poll has something to return, how long it gathers more
 * first. Every answer costs the reader another billed poll, so on a busy stream
 * this sets the price: at most one poll per reader in this time, however many
 * writes there are. It is also how late a message can arrive.
 * Override with the LONG_POLL_BATCH_MS variable. 0 turns it off.
 */
export const LONG_POLL_BATCH_MS_DEFAULT = 5_000;
export const LONG_POLL_CACHE_SECONDS = 20;
/**
 * How long an isolate reuses a project's config for stream reads, to save a KV
 * read per request. A removed signing key keeps working for this much longer.
 */
export const PROJECT_CONFIG_CACHE_MS = 10_000;
/**
 * When a write wakes long-poll waiters, spread their resolution over a
 * random [0, STAGGER_MS] window instead of resolving all at once.  This
 * staggers the reconnection burst so the first client's cached response
 * has time to propagate before the rest arrive at the edge.
 *
 * Set to 0 to disable (resolve all waiters immediately).
 */
export const LONGPOLL_STAGGER_MS = 100;
export const SEGMENT_MAX_BYTES_DEFAULT = 4 * 1024 * 1024;
export const SEGMENT_MAX_MESSAGES_DEFAULT = 1000;
/** Default DO storage quota (10 GB). Writes are rejected at 90% of this value. */
export const DO_STORAGE_QUOTA_BYTES_DEFAULT = 10 * 1024 * 1024 * 1024;
