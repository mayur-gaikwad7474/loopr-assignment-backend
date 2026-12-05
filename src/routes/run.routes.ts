import { Router } from 'express';
import * as runController from '../controllers/run.controller';
import { tenantMiddleware } from '../middlewares/tenant.middleware';

// Mounted at /tenants/:tenantId/runs: mergeParams lets the tenant middleware see :tenantId.
const router = Router({ mergeParams: true });

router.use(tenantMiddleware);

router.get('/', runController.listRuns);
router.get('/:runId', runController.getRun);
router.get('/:runId/items', runController.listRunItems);
router.post('/:runId/resume', runController.resumeRun);

export default router;
