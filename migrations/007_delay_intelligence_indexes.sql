-- 007_delay_intelligence_indexes.sql
-- Phase 8.5: Minimal indexes supporting admin delay-intelligence aggregate queries.
-- Verified via EXPLAIN ANALYZE on tomato_live_test: neither active-order filtering
-- nor bounded placed_at windowing had an index in migrations 001-006.
-- Zero new tables, zero JSONB columns, zero extra writes on hot dispatch paths.

CREATE INDEX IF NOT EXISTS idx_orders_active_delay
  ON orders (status, placed_at)
  WHERE status NOT IN ('DELIVERED', 'CANCELLED');

CREATE INDEX IF NOT EXISTS idx_orders_placed_at
  ON orders (placed_at DESC);
