import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from '../../config/logger';
import { AppError, formatErrorResponse } from '../errors';

export function notFoundHandler(req: Request, res: Response): void {
  res
    .status(404)
    .json(
      formatErrorResponse(
        'NOT_FOUND',
        `Route not found: ${req.method} ${req.originalUrl}`,
      ),
    );
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    res
      .status(err.statusCode)
      .json(formatErrorResponse(err.code, err.message, err.details));
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json(
      formatErrorResponse(
        'VALIDATION_ERROR',
        'Request validation failed',
        err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      ),
    );
    return;
  }

  const syntaxErr = err as { type?: string; status?: number };
  if (syntaxErr?.type === 'entity.parse.failed' || syntaxErr?.status === 400) {
    res
      .status(400)
      .json(formatErrorResponse('INVALID_JSON', 'Malformed JSON request body'));
    return;
  }

  logger.error(
    { err, method: req.method, path: req.originalUrl },
    'Unhandled request error',
  );

  res
    .status(500)
    .json(formatErrorResponse('INTERNAL_SERVER_ERROR', 'An unexpected error occurred'));
}
