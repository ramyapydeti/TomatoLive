import pino from 'pino';
import { env } from './env';

export const logger = pino({
  level: env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL,
  base: {
    service: 'tomato-live',
    env: env.NODE_ENV,
  },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-signature"]',
      '*.password',
      '*.password_hash',
      '*.REDIS_URL',
      '*.DATABASE_URL',
      '*.JWT_SECRET',
      '*.PAYMENT_WEBHOOK_SECRET',
      '*.AI_API_KEY',
    ],
    censor: '[REDACTED]',
  },
});
