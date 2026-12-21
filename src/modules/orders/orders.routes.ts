import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../common/middleware/auth';
import { validateBody } from '../../common/middleware/validate';
import { AppError } from '../../common/errors';
import { createOrderSchema, updateOrderStatusSchema } from './orders.schema';
import { createOrder, getOrderById, updateOrderStatus } from './orders.service';

const uuidSchema = z.string().uuid();

export const ordersRouter = Router();

ordersRouter.post(
  '/',
  requireAuth,
  validateBody(createOrderSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const idempotencyKey = req.header('Idempotency-Key');
      const { order, replayed } = await createOrder(
        req.user!,
        req.body,
        idempotencyKey,
      );
      res.status(replayed ? 200 : 201).json(order);
    } catch (err) {
      next(err);
    }
  },
);

ordersRouter.get(
  '/:id',
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsedId = uuidSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        throw new AppError(400, 'INVALID_ID', 'Order id must be a valid UUID');
      }
      const order = await getOrderById(req.user!, parsedId.data);
      res.status(200).json(order);
    } catch (err) {
      next(err);
    }
  },
);

ordersRouter.post(
  '/:id/status',
  requireAuth,
  validateBody(updateOrderStatusSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsedId = uuidSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        throw new AppError(400, 'INVALID_ID', 'Order id must be a valid UUID');
      }
      const order = await updateOrderStatus(req.user!, parsedId.data, req.body);
      res.status(200).json(order);
    } catch (err) {
      next(err);
    }
  },
);
