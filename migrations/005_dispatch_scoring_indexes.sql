-- 005_dispatch_scoring_indexes.sql
-- Phase 8.3 review remediation (H2): composite indexes for bounded 30-day reliability
-- lookbacks and 60-minute fairness assignment counts.
-- Verified against 002_indexes_constraints.sql, 003_dispatch_indexes.sql, and
-- 004_dispatch_intelligence.sql (zero duplicate indexes).

-- Matches riderReliability dedup_offers CTE:
--   WHERE rider_id = ANY($1::uuid[])
--     AND status IN ('ACCEPTED', 'REJECTED', 'EXPIRED')
--     AND created_at >= clock_timestamp() - make_interval(days => $2)
CREATE INDEX IF NOT EXISTS idx_dispatch_offers_rider_status_created
  ON dispatch_offers (rider_id, status, created_at DESC)
  WHERE status IN ('ACCEPTED', 'REJECTED', 'EXPIRED');

-- Matches reliability order_stats 30-day lookback:
--   WHERE assigned_rider_id = ANY($1::uuid[])
--     AND created_at >= clock_timestamp() - make_interval(days => $2)
CREATE INDEX IF NOT EXISTS idx_orders_rider_created_at
  ON orders (assigned_rider_id, created_at DESC)
  WHERE assigned_rider_id IS NOT NULL;

-- Matches fairness 60-minute non-cancelled assignment lookup:
--   WHERE assigned_rider_id = ANY($1::uuid[])
--     AND assigned_at IS NOT NULL
--     AND assigned_at >= clock_timestamp() - make_interval(mins => $2)
--     AND status <> 'CANCELLED'
CREATE INDEX IF NOT EXISTS idx_orders_rider_assigned_at
  ON orders (assigned_rider_id, assigned_at DESC)
  WHERE assigned_rider_id IS NOT NULL
    AND assigned_at IS NOT NULL
    AND status <> 'CANCELLED';
