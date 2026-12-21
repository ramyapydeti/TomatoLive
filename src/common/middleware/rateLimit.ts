import rateLimit from 'express-rate-limit';
import { env } from '../../config/env';
import { formatErrorResponse } from '../errors';

export function createRateLimiter() {
  if (!env.RATE_LIMIT_ENABLED) {
    return (_req: unknown, _res: unknown, next: () => void) => next();
  }

  return rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    message: formatErrorResponse(
      'RATE_LIMITED',
      'Too many requests. Please try again later.',
    ),
  });
}
