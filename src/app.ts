import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env';
import { checkDatabaseHealth } from './config/db';
import { checkRedisHealth } from './config/redis';
import { requestLogger } from './common/middleware/requestLogger';
import { createRateLimiter } from './common/middleware/rateLimit';
import { errorHandler, notFoundHandler } from './common/middleware/errorHandler';
import { authRouter } from './modules/auth/auth.routes';
import { adminRouter } from './modules/admin/admin.routes';
import { evalRouter } from './modules/eval/eval.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { paymentsRouter } from './modules/payments/payments.routes';
import { ridersRouter } from './modules/riders/riders.routes';
import { createTrackingRouter } from './modules/tracking/tracking.routes';
import { defaultTrackingHub, TrackingHub } from './modules/tracking/tracking.hub';
import {
  createSupportRouter,
  SupportRouterOptions,
} from './modules/support/support.routes';
import { openApiSpec } from './docs/openapi';

export function createApp(options?: {
  trackingHub?: TrackingHub;
  supportOptions?: SupportRouterOptions;
  trustProxy?: false | number;
}) {
  const app = express();
  const trackingHub = options?.trackingHub ?? defaultTrackingHub;

  app.set('trust proxy', options?.trustProxy ?? env.TRUST_PROXY);
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors({ origin: env.CORS_ORIGIN }));
  app.use(requestLogger);
  app.use(createRateLimiter());

  // CRITICAL: Payment webhook must be mounted BEFORE express.json()
  // so HMAC-SHA256 verification runs against the exact raw request bytes.
  app.use('/api/payments', paymentsRouter);

  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'tomato-live',
      timestamp: new Date().toISOString(),
      uptime_seconds: Math.round(process.uptime()),
    });
  });

  app.get('/ready', async (_req, res) => {
    const [dbOk, redisOk] = await Promise.all([
      checkDatabaseHealth(),
      checkRedisHealth(),
    ]);

    const ready = dbOk && redisOk;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      checks: {
        postgres: dbOk ? 'ok' : 'unavailable',
        redis: redisOk ? 'ok' : 'unavailable',
      },
    });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/eval', evalRouter);
  app.use('/api/orders', createTrackingRouter(trackingHub));
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/support', createSupportRouter(options?.supportOptions));

  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
