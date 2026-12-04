import type { NextFunction, Request, Response } from 'express';
import type { ConfigError } from '../types';
import { LeaseHeldError, NotFoundError, RunNotResumableError, ValidationError } from '../utils/errors';

type ErrorCode =
  | 'validation_failed' | 'bad_request' | 'payload_too_large' | 'unsupported_media_type'
  | 'not_found' | 'lease_held' | 'not_resumable' | 'internal';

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
    if (error instanceof RunNotResumableError) return send(res, 409, 'not_resumable', error.message);

    // Errors Express itself raises before a route runs: a body it cannot read,
    // or a URL it cannot decode. Each keeps its own meaning and status.
    const { status, type } = error as { status?: unknown; type?: unknown };
    if (typeof status === 'number' && status >= 400 && status < 500) {
      if (type === 'entity.parse.failed') {
        const message = 'the request body is not valid JSON';
        return send(res, 400, 'validation_failed', message, [{ path: '', message }]);
      }
      if (status === 413) return send(res, 413, 'payload_too_large', 'the request body is too large');
      if (status === 415) return send(res, 415, 'unsupported_media_type', 'the request body uses an encoding that is not supported');
      const message = error instanceof URIError ? 'the request URL is malformed' : 'the request could not be understood';
      return send(res, 400, 'bad_request', message);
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
