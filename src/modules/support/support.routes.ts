import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { env } from '../../config/env';
import { formatErrorResponse } from '../../common/errors';
import { requireAuth, requireRoles } from '../../common/middleware/auth';
import { validateBody } from '../../common/middleware/validate';
import { SupportAiProvider } from './support.provider';
import { handleSupportChat } from './support.service';

export interface SupportRouterOptions {
  provider?: SupportAiProvider;
  rateLimitEnabled?: boolean;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  maxMessageLength?: number;
}

export function createSupportRouter(options?: SupportRouterOptions) {
  const router = Router();
  const maxMessageLength = options?.maxMessageLength ?? env.SUPPORT_MAX_MESSAGE_LENGTH;
  const chatSchema = z.object({
    message: z
      .string()
      .trim()
      .min(1, 'Message must not be empty')
      .max(maxMessageLength, `Message must not exceed ${maxMessageLength} characters`),
  });

  const limitEnabled =
    options?.rateLimitEnabled !== undefined
      ? options.rateLimitEnabled
      : env.RATE_LIMIT_ENABLED;

  const limiter = limitEnabled
    ? rateLimit({
        windowMs: options?.rateLimitWindowMs ?? env.SUPPORT_RATE_LIMIT_WINDOW_MS,
        max: options?.rateLimitMax ?? env.SUPPORT_RATE_LIMIT_MAX_REQUESTS,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req) => req.user?.actor_id ?? req.ip ?? 'unknown',
        message: formatErrorResponse(
          'RATE_LIMITED',
          'Too many support requests. Please try again later.',
        ),
      })
    : (_req: Request, _res: Response, next: NextFunction) => next();

  const handler = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await handleSupportChat(
        req.user!,
        req.body.message,
        options?.provider,
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };

  // Phase 6 endpoint (POST /api/support/chat)
  router.post(
    '/chat',
    requireAuth,
    requireRoles('CUSTOMER'),
    limiter,
    validateBody(chatSchema),
    handler,
  );

  // Backward-compatible mandatory endpoint from PROJECT_BRIEF.md (POST /api/support/ask)
  router.post(
    '/ask',
    requireAuth,
    requireRoles('CUSTOMER'),
    limiter,
    validateBody(chatSchema),
    handler,
  );

  return router;
}

export const supportRouter = createSupportRouter();
