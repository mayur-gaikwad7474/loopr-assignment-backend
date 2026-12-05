import express from 'express';
import { isDbConnected } from './db';
import { loadEnv } from './env';
import { corsMiddleware } from './middlewares/cors.middleware';
import { errorMiddleware, notFoundHandler } from './middlewares/error.middleware';
import type { EngineContext } from './controllers/requestContext';
import apiRoutes from './routes/index.routes';
import { defaultDeps, type EngineDeps } from './services/engine/engineDeps.service';
import { createBackgroundTasks, type BackgroundTasks } from './utils/backgroundTasks';

export interface AppOptions {
  /** The engine's outside world. Defaults to the real one, from the environment. */
  deps?: EngineDeps;
  /** Where runs continue after the 202. Tests pass their own to wait on it. */
  background?: BackgroundTasks;
  /** The one origin allowed to call the API from a browser. Defaults to CORS_ORIGIN. */
  corsOrigin?: string;
}

/**
 * The HTTP API: a thin layer that validates, calls the engine, and reports
 * what the ledger says. It holds no state of its own beyond the background
 * work in flight.
 */
export function createApp(options: AppOptions = {}): express.Express {
  const env = options.deps && options.corsOrigin ? null : loadEnv();
  const deps = options.deps ?? defaultDeps(env!);
  const background = options.background ?? createBackgroundTasks(deps.log);
  const corsOrigin = options.corsOrigin ?? env!.corsOrigin;

  const app = express();
  const engine: EngineContext = { deps, background };
  app.locals.engine = engine;
  app.use(corsMiddleware(corsOrigin));
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    const connected = isDbConnected();
    res.status(connected ? 200 : 503).json({
      status: connected ? 'ok' : 'degraded',
      db: connected ? 'connected' : 'disconnected',
    });
  });

  app.use('/api', apiRoutes);
  app.use(notFoundHandler);
  app.use(errorMiddleware(deps.log));
  return app;
}
