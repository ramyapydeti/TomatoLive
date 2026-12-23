-- 004_dispatch_intelligence.sql
-- Phase 8.1: Automatic failed dispatch recovery metadata for EXHAUSTED orders.

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS exhausted_retry_count INT NOT NULL DEFAULT 0
    CHECK (exhausted_retry_count >= 0),
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ NULL;

-- Partial index for bounded worker sweeps selecting retry-eligible EXHAUSTED orders.
CREATE INDEX IF NOT EXISTS idx_orders_exhausted_retry
  ON orders (next_retry_at, id)
  WHERE status = 'READY'
    AND assigned_rider_id IS NULL
    AND dispatch_status = 'EXHAUSTED'
    AND next_retry_at IS NOT NULL;
