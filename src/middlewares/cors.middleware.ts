import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Lets the status page, served from another origin, call the API. Only the one
 * configured origin is allowed; a browser blocks calls from any other. A
 * preflight OPTIONS request is answered with 204 and goes no further.
 */
export function corsMiddleware(allowedOrigin: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    res.vary('Origin');
    if (req.headers.origin === allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  };
}
