import type { NextFunction, Request, Response } from 'express';
import type { ConfigError } from '../types';
import { LeaseHeldError, NotFoundError, ValidationError } from '../utils/errors';

type ErrorCode = 'validation_failed' | 'not_found' | 'lease_held' | 'internal';

function send(res: Response, status: number, code: ErrorCode, message: string, details: ConfigError[] = []): void {
  res.status(status).json({ error: { code, message, details } });
}

/** Any path the API does not have. */
export function notFoundHandler(req: Request, res: Response): void {
  send(res, 404, 'not_found', `no route for ${req.method} ${req.path}`);
}

/**
 * Turns errors into the API's error body (appendix J). Only known errors show
 * their message; anything else is logged and answered with a generic 500, so
 * internal details never reach a client.
 */
export function errorMiddleware(log: (event: string, fields: Record<string, unknown>) => void) {
  return (error: unknown, req: Request, res: Response, _next: NextFunction): void => {
    if (error instanceof ValidationError) return send(res, 400, 'validation_failed', error.message, error.errors);
    if (error instanceof NotFoundError) return send(res, 404, 'not_found', error.message);
    if (error instanceof LeaseHeldError) return send(res, 409, 'lease_held', error.message);

    // A body that is not valid JSON, or too large, from express.json().
    const status = (error as { status?: unknown; type?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const message = (error as { type?: unknown }).type === 'entity.parse.failed' ? 'the request body is not valid JSON' : 'the request body was refused';
      return send(res, 400, 'validation_failed', message, [{ path: '', message }]);
    }

    log('http.error', {
      method: req.method,
      path: req.path,
      tenantId: res.locals.tenantId,
      error: error instanceof Error ? error.message : String(error),
      errorName: error instanceof Error ? error.name : typeof error,
    });
    send(res, 500, 'internal', 'internal error');
  };
}
