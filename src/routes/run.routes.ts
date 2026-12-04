import { Router } from 'express';
import type { runController } from '../controllers/run.controller';

export function runRoutes(runs: ReturnType<typeof runController>): Router {
  const router = Router({ mergeParams: true });
  router.get('/', runs.list);
  router.get('/:runId', runs.get);
  router.get('/:runId/items', runs.items);
  router.post('/:runId/resume', runs.resume);
  return router;
}
