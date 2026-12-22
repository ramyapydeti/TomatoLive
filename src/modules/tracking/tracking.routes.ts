import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../common/middleware/auth';
import { AppError } from '../../common/errors';
import { defaultTrackingHub, TrackingHub } from './tracking.hub';
import { nextTrackingEventId } from './tracking.events';
import {
  buildSnapshotEta,
  getAuthorizedTrackingSnapshot,
} from './tracking.service';

const uuidSchema = z.string().uuid();

export function createTrackingRouter(hub: TrackingHub = defaultTrackingHub) {
  const router = Router();

  router.get(
    '/:id/track',
    // Strictly forbid authentication tokens in query strings to avoid log/URL leakage.
    (req: Request, _res: Response, next: NextFunction) => {
      if (
        req.query.token !== undefined ||
        req.query.access_token !== undefined ||
        req.query.auth !== undefined
      ) {
        next(
          new AppError(
            400,
            'TOKEN_IN_QUERY_FORBIDDEN',
            'Authentication tokens must not be passed in query parameters. Use Authorization: Bearer <token>.',
          ),
        );
        return;
      }
      next();
    },
    requireAuth,
    async (req: Request, res: Response, next: NextFunction) => {
      let unsubscribe: (() => Promise<void>) | null = null;
      try {
        const parsedId = uuidSchema.safeParse(req.params.id);
        if (!parsedId.success) {
          throw new AppError(400, 'INVALID_ID', 'Order id must be a valid UUID');
        }
        const orderId = parsedId.data;

        const snapshot = await getAuthorizedTrackingSnapshot(req.user!, orderId);
        const lastEventId = req.header('Last-Event-ID') ?? null;

        // Subscribe BEFORE writing the initial snapshot so updates arriving
        // between snapshot read and subscription are not missed.
        const isTerminal =
          snapshot.status === 'DELIVERED' || snapshot.status === 'CANCELLED';

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        if (!isTerminal) {
          unsubscribe = await hub.addClient(orderId, res, lastEventId);
          const cleanup = () => {
            if (unsubscribe) {
              const fn = unsubscribe;
              unsubscribe = null;
              void fn();
            }
          };
          req.on('close', cleanup);
          res.on('close', cleanup);
        }

        const nowIso = new Date().toISOString();

        // 1. Initial connection confirmation
        hub.sendDirect(
          res,
          'connected',
          {
            order_id: orderId,
            status: 'connected',
            timestamp: nowIso,
          },
          nextTrackingEventId(),
        );

        // 2. Authoritative order status snapshot from PostgreSQL
        hub.sendDirect(
          res,
          'order_status',
          {
            order_id: orderId,
            status: snapshot.status,
            assigned_rider_id: snapshot.assigned_rider_id,
            timestamp: snapshot.updated_at.toISOString(),
          },
          nextTrackingEventId(),
        );

        // 3. Latest rider location (if assigned and available)
        if (
          snapshot.assigned_rider_id &&
          snapshot.rider_lat !== null &&
          snapshot.rider_lng !== null
        ) {
          hub.sendDirect(
            res,
            'rider_location',
            {
              order_id: orderId,
              rider_id: snapshot.assigned_rider_id,
              lat: snapshot.rider_lat,
              lng: snapshot.rider_lng,
              location_updated_at: snapshot.rider_last_location_at
                ? snapshot.rider_last_location_at.toISOString()
                : null,
              timestamp: nowIso,
            },
            nextTrackingEventId(),
          );
        }

        // 4. Approximate ETA snapshot (when active and coordinates available)
        const eta = buildSnapshotEta(snapshot);
        if (eta) {
          hub.sendDirect(res, 'eta_update', eta, nextTrackingEventId());
        }

        // 5. Terminal orders emit order_completed and close cleanly
        if (isTerminal) {
          const completedAt =
            snapshot.delivered_at ?? snapshot.cancelled_at ?? snapshot.updated_at;
          hub.sendDirect(
            res,
            'order_completed',
            {
              order_id: orderId,
              status: snapshot.status,
              completed_at: completedAt.toISOString(),
              timestamp: nowIso,
            },
            nextTrackingEventId(),
          );
          res.end();
        }
      } catch (err) {
        if (unsubscribe) {
          await unsubscribe().catch(() => undefined);
        }
        if (res.headersSent) {
          hub.sendDirect(res, 'tracking_error', {
            order_id: req.params.id,
            code: 'TRACKING_STREAM_ERROR',
            message: 'Unable to maintain tracking stream',
            timestamp: new Date().toISOString(),
          });
          res.end();
          return;
        }
        next(err);
      }
    },
  );

  return router;
}

export const trackingRouter = createTrackingRouter();
