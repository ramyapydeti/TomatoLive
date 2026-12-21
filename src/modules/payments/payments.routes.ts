import express, { Router, Request, Response, NextFunction } from 'express';
import { AppError } from '../../common/errors';
import { processPaymentWebhook } from './payments.service';

export const paymentsRouter = Router();

// Mounted with express.raw BEFORE global express.json() so HMAC verifies exact raw bytes.
paymentsRouter.post(
  '/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!Buffer.isBuffer(req.body)) {
        throw new AppError(
          400,
          'INVALID_CONTENT_TYPE',
          'Payment webhook requires Content-Type: application/json',
        );
      }
      const signatureHeader = req.header('X-Signature');
      const result = await processPaymentWebhook(req.body, signatureHeader);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);
