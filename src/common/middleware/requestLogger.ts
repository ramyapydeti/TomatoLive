import pinoHttp from 'pino-http';
import { randomUUID } from 'crypto';
import { logger } from '../../config/logger';

export const requestLogger = pinoHttp({
  logger,
  genReqId: (req) => {
    const existing = req.headers['x-request-id'];
    if (typeof existing === 'string' && existing.trim().length > 0) {
      return existing;
    }
    return randomUUID();
  },
});
