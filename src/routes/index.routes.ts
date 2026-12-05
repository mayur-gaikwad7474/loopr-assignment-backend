import { Router } from 'express';
import exportRoutes from './export.routes';
import runRoutes from './run.routes';

// Every API route sits under /api/tenants/:tenantId (appendix J).
const router = Router();

router.use('/tenants/:tenantId/exports', exportRoutes);
router.use('/tenants/:tenantId/runs', runRoutes);

export default router;
