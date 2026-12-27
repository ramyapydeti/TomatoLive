import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { pool } from '../../config/db';
import { requireAuth, requireRoles } from '../../common/middleware/auth';
import { AppError } from '../../common/errors';
import { getAdminDelayIntelligence } from '../intelligence/delayIntelligence';

const uuidSchema = z.uuid();

const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().finite().min(1).max(50).default(20),
  before_round: z.coerce.number().int().finite().min(0).optional(),
});

const delayWindowQuerySchema = z.object({
  window_hours: z.coerce.number().int().finite().min(1).max(168).default(24),
});

export const adminRouter = Router();

/**
 * GET /api/admin/orders/:orderId/dispatch-decisions
 * Admin-only audit history of explainable dispatch decisions for an order.
 * Uses cursor pagination by descending dispatch_round (unique per order).
 */
adminRouter.get(
  '/orders/:orderId/dispatch-decisions',
  requireAuth,
  requireRoles('ADMIN'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsedOrderId = uuidSchema.safeParse(req.params.orderId);
      if (!parsedOrderId.success) {
        throw new AppError(400, 'INVALID_ID', 'Order id must be a valid UUID');
      }
      const orderId = parsedOrderId.data;

      const parsedQuery = paginationQuerySchema.safeParse(req.query);
      if (!parsedQuery.success) {
        throw new AppError(
          400,
          'INVALID_QUERY',
          'Invalid pagination parameters',
          z.flattenError(parsedQuery.error),
        );
      }
      const { limit, before_round: beforeRound } = parsedQuery.data;

      const orderCheck = await pool.query<{ id: string }>(
        `SELECT id FROM orders WHERE id = $1`,
        [orderId],
      );
      if (orderCheck.rowCount === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      const params: Array<string | number> = [orderId, limit + 1];
      let whereClause = 'order_id = $1';
      if (beforeRound !== undefined) {
        params.push(beforeRound);
        whereClause += ' AND dispatch_round < $3';
      }

      const rowsRes = await pool.query<{
        id: string;
        order_id: string;
        dispatch_round: number;
        selected_rider_id: string | null;
        offer_id: string | null;
        algorithm: string;
        algorithm_version: string;
        search_radius_km: number | null;
        weights: Record<string, number> | null;
        candidate_count: number;
        eligible_count: number;
        excluded_count: number;
        candidates_truncated: boolean;
        scoring_skipped: boolean;
        decision_reason: string;
        candidates: unknown[];
        created_at: Date;
      }>(
        `SELECT
           id,
           order_id,
           dispatch_round,
           selected_rider_id,
           offer_id,
           algorithm,
           algorithm_version,
           search_radius_km,
           weights,
           candidate_count,
           eligible_count,
           excluded_count,
           candidates_truncated,
           scoring_skipped,
           decision_reason,
           candidates,
           created_at
         FROM dispatch_decisions
         WHERE ${whereClause}
         ORDER BY dispatch_round DESC
         LIMIT $2`,
        params,
      );

      const hasMore = rowsRes.rows.length > limit;
      const pageRows = hasMore ? rowsRes.rows.slice(0, limit) : rowsRes.rows;
      const nextBeforeRound =
        hasMore && pageRows.length > 0
          ? pageRows[pageRows.length - 1].dispatch_round
          : null;

      res.status(200).json({
        order_id: orderId,
        decisions: pageRows.map((row) => ({
          id: row.id,
          dispatch_round: row.dispatch_round,
          selected_rider_id: row.selected_rider_id,
          offer_id: row.offer_id,
          algorithm: row.algorithm,
          algorithm_version: row.algorithm_version,
          search_radius_km: row.search_radius_km,
          weights: row.weights,
          candidate_count: row.candidate_count,
          eligible_count: row.eligible_count,
          excluded_count: row.excluded_count,
          candidates_truncated: row.candidates_truncated,
          scoring_skipped: row.scoring_skipped,
          decision_reason: row.decision_reason,
          candidates: row.candidates,
          created_at: row.created_at.toISOString(),
        })),
        pagination: {
          limit,
          next_before_round: nextBeforeRound,
          has_more: hasMore,
        },
      });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/admin/intelligence/delays?window_hours=24
 * Admin-only aggregate delay intelligence computed directly in PostgreSQL.
 * Returns zero PII and reuses the exact same delay classification rules as support.
 */
adminRouter.get(
  '/intelligence/delays',
  requireAuth,
  requireRoles('ADMIN'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsedQuery = delayWindowQuerySchema.safeParse(req.query);
      if (!parsedQuery.success) {
        throw new AppError(
          400,
          'INVALID_QUERY',
          'window_hours must be an integer between 1 and 168',
          z.flattenError(parsedQuery.error),
        );
      }

      const summary = await getAdminDelayIntelligence(parsedQuery.data.window_hours);
      res.status(200).json(summary);
    } catch (err) {
      next(err);
    }
  },
);
