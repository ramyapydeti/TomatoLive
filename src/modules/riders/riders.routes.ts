import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requireRiderSelfOrAdmin } from '../../common/middleware/auth';
import { validateBody } from '../../common/middleware/validate';
import { AppError } from '../../common/errors';
import { updateLocationSchema } from '../locations/locations.schema';
import { updateRiderLocation } from '../locations/locations.service';
import {
  acceptOffer,
  getRiderOffers,
  rejectOffer,
} from '../dispatch/dispatch.service';

const uuidSchema = z.string().uuid();

export const ridersRouter = Router();

ridersRouter.post(
  '/:id/location',
  requireAuth,
  requireRiderSelfOrAdmin,
  validateBody(updateLocationSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsedId = uuidSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        throw new AppError(400, 'INVALID_ID', 'Rider id must be a valid UUID');
      }
      const result = await updateRiderLocation(parsedId.data, req.body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);

ridersRouter.get(
  '/:id/offers',
  requireAuth,
  requireRiderSelfOrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsedId = uuidSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        throw new AppError(400, 'INVALID_ID', 'Rider id must be a valid UUID');
      }
      const result = await getRiderOffers(parsedId.data);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);

ridersRouter.post(
  '/:id/offers/:offerId/accept',
  requireAuth,
  requireRiderSelfOrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsedRiderId = uuidSchema.safeParse(req.params.id);
      const parsedOfferId = uuidSchema.safeParse(req.params.offerId);
      if (!parsedRiderId.success || !parsedOfferId.success) {
        throw new AppError(400, 'INVALID_ID', 'Rider id and offer id must be valid UUIDs');
      }
      const result = await acceptOffer(
        parsedRiderId.data,
        parsedOfferId.data,
        req.user!.sub,
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);

ridersRouter.post(
  '/:id/offers/:offerId/reject',
  requireAuth,
  requireRiderSelfOrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsedRiderId = uuidSchema.safeParse(req.params.id);
      const parsedOfferId = uuidSchema.safeParse(req.params.offerId);
      if (!parsedRiderId.success || !parsedOfferId.success) {
        throw new AppError(400, 'INVALID_ID', 'Rider id and offer id must be valid UUIDs');
      }
      const result = await rejectOffer(parsedRiderId.data, parsedOfferId.data);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);
