import { Router } from 'express';
import { runController, type RunControllerContext } from '../controllers/run.controller';
import { tenantMiddleware } from '../middlewares/tenant.middleware';
import { exportRoutes } from './export.routes';
import { runRoutes } from './run.routes';

/** Every API route sits under /api/tenants/:tenantId (appendix J). */
export function apiRoutes(ctx: RunControllerContext): Router {
  const runs = runController(ctx);
  const tenant = Router({ mergeParams: true });
  tenant.use(tenantMiddleware);
  tenant.use('/exports', exportRoutes(runs));
  tenant.use('/runs', runRoutes(runs));

  const router = Router();
  router.use('/tenants/:tenantId', tenant);
  return router;
}
