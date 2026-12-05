import type { Request, Response } from 'express';
import * as progressService from '../services/engine/progress.service';
import * as runnerService from '../services/engine/runner.service';
import type { ExportItem } from '../types';
import { ValidationError } from '../utils/errors';
import { itemsQuerySchema } from '../validators/runQuery.validator';
import { requireEngine, requireTenantId } from './requestContext';

/**
 * What the API shows of a ledger row. The tenant ID and the storage reference
 * (where Loopr keeps the image) are internal and stay out.
 */
const toPublicItem = (item: ExportItem) => {
  const { tenantId: _tenantId, ref: _ref, ...shown } = item;
  return shown;
};

/**
 * POST /exports/:name/runs
 * Starts a run of the latest version. 202 { runId }.
 */
export const startRun = async (req: Request<{ name: string }>, res: Response): Promise<void> => {
  const tenantId = requireTenantId(res);
  const { deps, background } = requireEngine(req);
  const run = await runnerService.startRun(tenantId, req.params.name, deps);
  await runnerService.launchRun(tenantId, run._id, deps, background);
  res.status(202).json({ runId: run._id });
};

/**
 * POST /runs/:runId/resume
 * Continues a stalled, paused or partly failed run. 202; 404; 409 if held or finished.
 */
export const resumeRun = async (req: Request<{ runId: string }>, res: Response): Promise<void> => {
  const tenantId = requireTenantId(res);
  const { deps, background } = requireEngine(req);
  await runnerService.launchRun(tenantId, req.params.runId, deps, background);
  res.status(202).json({ runId: req.params.runId });
};

/**
 * GET /runs
 * The newest 50 runs with their counts.
 */
export const listRuns = async (req: Request, res: Response): Promise<void> => {
  const tenantId = requireTenantId(res);
  const runs = await progressService.listRuns(tenantId, requireEngine(req).deps);
  res.json({ runs });
};

/**
 * GET /runs/:runId
 * Status and counts, from the ledger.
 */
export const getRun = async (req: Request<{ runId: string }>, res: Response): Promise<void> => {
  const tenantId = requireTenantId(res);
  const progress = await progressService.getProgress(tenantId, req.params.runId, requireEngine(req).deps);
  res.json(progress);
};

/**
 * GET /runs/:runId/items?status=&limit=&after=
 * One page of the ledger.
 */
export const listRunItems = async (req: Request<{ runId: string }>, res: Response): Promise<void> => {
  const parsed = itemsQuerySchema.safeParse(req.query);
  if (!parsed.success) throw ValidationError.fromZodIssues(parsed.error.issues, 'The query is invalid');

  const tenantId = requireTenantId(res);
  const page = await progressService.listItems(tenantId, req.params.runId, parsed.data);
  res.json({ items: page.items.map(toPublicItem), nextAfter: page.nextAfter });
};
