-- Rate limits and distribution quotas counted once for every replica (#224).
--
-- One row per principal or token, reused by every window. UNLOGGED: a counter lives for one
-- window, so losing it in a crash costs one window, and skipping the write-ahead log keeps the
-- extra write per request cheap. The low fillfactor leaves room to update rows in place.
--
-- Outside row-level security: a distribution token is counted before its workspace is known.
CREATE UNLOGGED TABLE public.request_counters (
    bucket_key text PRIMARY KEY,
    count      integer NOT NULL,
    resets_at  timestamptz NOT NULL
) WITH (fillfactor = 50);
