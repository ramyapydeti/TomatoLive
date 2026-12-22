-- 003_dispatch_indexes.sql
-- Additional indexes for fast Phase 4 dispatch discovery and offline sweeps.

-- Fast exclusion check for riders already offered a given order
CREATE INDEX IF NOT EXISTS idx_dispatch_offers_order_rider
  ON dispatch_offers (order_id, rider_id);

-- Partial index for the stale-rider offline sweeper
CREATE INDEX IF NOT EXISTS idx_riders_online_last_location
  ON riders (last_location_at)
  WHERE status = 'ONLINE';
