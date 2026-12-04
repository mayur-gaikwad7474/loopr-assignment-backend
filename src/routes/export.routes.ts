import { Router } from 'express';
import { createExport, listExports } from '../controllers/export.controller';
import type { runController } from '../controllers/run.controller';

export function exportRoutes(runs: ReturnType<typeof runController>): Router {
  const router = Router({ mergeParams: true });
  router.post('/', createExport);
  router.get('/', listExports);
  router.post('/:name/runs', runs.start);
  return router;
}
