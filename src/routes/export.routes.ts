import { Router } from 'express';
import * as exportController from '../controllers/export.controller';
import * as runController from '../controllers/run.controller';
import { tenantMiddleware } from '../middlewares/tenant.middleware';

// Mounted at /tenants/:tenantId/exports: mergeParams lets the tenant middleware see :tenantId.
const router = Router({ mergeParams: true });

router.use(tenantMiddleware);

router.post('/', exportController.createExport);
router.get('/', exportController.listExports);
router.post('/:name/runs', runController.startRun);

export default router;
