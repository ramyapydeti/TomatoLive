-- 006_dispatch_decisions.sql
-- Phase 8.4: Explainable dispatch decision audit records.
--
-- Foreign-key deletion policy:
--   order_id, selected_rider_id, and offer_id use ON DELETE RESTRICT so ordinary
--   application deletes can never silently erase dispatch audit history.
--   Retention/archival workflows must prune dispatch_decisions explicitly in
--   bounded batches before deleting aged parent records. Test cleanup uses
--   TRUNCATE ... CASCADE, which remains compatible with RESTRICT.
--
-- Indexes:
--   - uq_dispatch_decisions_order_round UNIQUE (order_id, dispatch_round) enforces
--     at most one decision per dispatch round AND serves admin reads filtered by
--     order_id ORDER BY dispatch_round DESC (no duplicate order_id index needed).
--   - idx_dispatch_decisions_created_at supports bounded retention pruning.
--   - No GIN index on candidates JSONB to avoid unnecessary write amplification.

CREATE TABLE IF NOT EXISTS dispatch_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  dispatch_round INT NOT NULL CHECK (dispatch_round >= 0),
  selected_rider_id UUID NULL REFERENCES riders(id) ON DELETE RESTRICT,
  offer_id UUID NULL REFERENCES dispatch_offers(id) ON DELETE RESTRICT,
  algorithm TEXT NOT NULL CHECK (algorithm IN ('weighted', 'distance')),
  algorithm_version TEXT NOT NULL CHECK (char_length(algorithm_version) > 0),
  search_radius_km DOUBLE PRECISION NULL CHECK (search_radius_km IS NULL OR search_radius_km > 0),
  weights JSONB NULL,
  candidate_count INT NOT NULL DEFAULT 0 CHECK (candidate_count >= 0),
  eligible_count INT NOT NULL DEFAULT 0 CHECK (eligible_count >= 0),
  excluded_count INT NOT NULL DEFAULT 0 CHECK (excluded_count >= 0),
  candidates_truncated BOOLEAN NOT NULL DEFAULT FALSE,
  scoring_skipped BOOLEAN NOT NULL DEFAULT FALSE,
  decision_reason TEXT NOT NULL CHECK (char_length(decision_reason) > 0),
  candidates JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(candidates) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_dispatch_decisions_order_round UNIQUE (order_id, dispatch_round),
  CONSTRAINT chk_dispatch_decisions_offer_requires_rider
    CHECK (offer_id IS NULL OR selected_rider_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_dispatch_decisions_created_at
  ON dispatch_decisions (created_at);
