-- 002_indexes_constraints.sql
-- Concurrency guards (partial unique indexes) and query performance indexes.

-- Idempotent order creation per customer
CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_customer_idempotency
  ON orders (customer_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Guarantee at most ONE pending or accepted offer per order at any instant
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_offer_per_order
  ON dispatch_offers (order_id)
  WHERE status IN ('PENDING', 'ACCEPTED');

-- Guarantee each dispatch round produces at most ONE outbox record per order
CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_outbox_order_round
  ON dispatch_outbox (order_id, dispatch_round);

-- Rider lookup indexes
CREATE INDEX IF NOT EXISTS idx_riders_status_capacity
  ON riders (status, active_orders_count);

CREATE INDEX IF NOT EXISTS idx_riders_last_location_at
  ON riders (last_location_at);

-- Order lookup indexes
CREATE INDEX IF NOT EXISTS idx_orders_customer_created
  ON orders (customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_restaurant_status
  ON orders (restaurant_id, status);

CREATE INDEX IF NOT EXISTS idx_orders_rider_status
  ON orders (assigned_rider_id, status);

CREATE INDEX IF NOT EXISTS idx_orders_status_dispatch
  ON orders (status, dispatch_status);

-- Order events audit trail
CREATE INDEX IF NOT EXISTS idx_order_events_order_created
  ON order_events (order_id, created_at);

-- Dispatch offer lookup and expiry sweeper indexes
CREATE INDEX IF NOT EXISTS idx_dispatch_offers_rider_status_expires
  ON dispatch_offers (rider_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_dispatch_offers_pending_expires
  ON dispatch_offers (expires_at)
  WHERE status = 'PENDING';

-- Outbox relay polling index
CREATE INDEX IF NOT EXISTS idx_dispatch_outbox_pending
  ON dispatch_outbox (status, created_at)
  WHERE status = 'PENDING';
