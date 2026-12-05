import type { Request, Response } from 'express';
import type { EngineDeps } from '../services/engine/engineDeps.service';
import type { BackgroundTasks } from '../utils/backgroundTasks';

/** What run controllers need from the app: the engine's outside world and where runs continue after the 202. */
export interface EngineContext {
  deps: EngineDeps;
  background: BackgroundTasks;
}

/** The tenant set by tenantMiddleware. */
export const requireTenantId = (res: Response): string => {
  const tenantId: unknown = res.locals.tenantId;
  if (typeof tenantId !== 'string') throw new Error('tenantMiddleware did not run for this route');
  return tenantId;
};

/** The engine context createApp put on app.locals. */
export const requireEngine = (req: Request): EngineContext => {
  const engine = (req.app.locals as { engine?: EngineContext }).engine;
  if (!engine) throw new Error('createApp did not set app.locals.engine');
  return engine;
};
