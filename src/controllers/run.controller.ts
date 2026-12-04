import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { tenantOf } from '../middlewares/tenant.middleware';
import type { EngineDeps } from '../services/engine/engineDeps.service';
import { acquireLease, releaseLease } from '../services/engine/lease.service';
import { getProgress, listItems, listRuns } from '../services/engine/progress.service';
import { executeRun, reopenRun, startRun } from '../services/engine/runner.service';
import type { ConfigError, ExportItem, ItemStatus } from '../types';
import type { BackgroundTasks } from '../utils/backgroundTasks';
import { RunNotResumableError, ValidationError } from '../utils/errors';

export interface RunControllerContext {
  deps: EngineDeps;
  background: BackgroundTasks;
}

const ITEM_STATUSES: readonly ItemStatus[] = ['pending', 'delivered', 'skipped', 'failed'];

/**
 * Takes the run's lease, then executes it in the background, and returns at
 * once: a run can last hours, and a request should not stay open that long.
 *
 * The lease is taken before answering so the caller learns about 404 and 409
 * now, not in a log. Each request is its own runner (the process's ID plus a
 * suffix), so two resumes of the same run in one process cannot both proceed.
 * The background execution continues as that runner, so it keeps the lease.
 *
 * A paused or partly failed run is reopened before answering too, so a client
 * that polls straight after the 202 sees it working, not its old final status.
 *
 * A run with nothing left to do (succeeded, failed, or completed with only
 * skipped images) is refused with RunNotResumableError: answering 202 would
 * promise work that never happens.
 */
async function launch(ctx: RunControllerContext, tenantId: string, runId: string): Promise<void> {
  const runner: EngineDeps = { ...ctx.deps, runnerId: `${ctx.deps.runnerId}/${randomUUID().slice(0, 8)}` };
  await acquireLease(tenantId, runId, runner);
  let run;
  try {
    run = await reopenRun(tenantId, runId, runner);
  } catch (error) {
    await releaseLease(tenantId, runId, runner);
    throw error;
  }
  if (run.status !== 'planning' && run.status !== 'delivering') {
    await releaseLease(tenantId, runId, runner);
    throw new RunNotResumableError(`run ${runId} is ${run.status}: there is nothing to resume`);
  }
  ctx.background.run(() => executeRun(tenantId, runId, runner), { tenantId, runId, runnerId: runner.runnerId });
}

/**
 * What the API shows of a ledger row. The tenant ID and the storage reference
 * (where Loopr keeps the image) are internal and stay out.
 */
function toPublicItem(item: ExportItem) {
  const { tenantId: _tenantId, ref: _ref, ...shown } = item;
  return shown;
}

export function runController(ctx: RunControllerContext) {
  return {
    /** POST /exports/:name/runs: starts a run of the latest version. 202 { runId }. */
    async start(req: Request<{ name: string }>, res: Response): Promise<void> {
      const tenantId = tenantOf(res);
      const run = await startRun(tenantId, req.params.name, ctx.deps);
      await launch(ctx, tenantId, run._id);
      res.status(202).json({ runId: run._id });
    },

    /** POST /runs/:runId/resume: continues a stalled, paused or partly failed run. 202; 404; 409 if held or finished. */
    async resume(req: Request<{ runId: string }>, res: Response): Promise<void> {
      const tenantId = tenantOf(res);
      await launch(ctx, tenantId, req.params.runId);
      res.status(202).json({ runId: req.params.runId });
    },

    /** GET /runs: the newest 50 runs with their counts. */
    async list(_req: Request, res: Response): Promise<void> {
      res.json({ runs: await listRuns(tenantOf(res), ctx.deps) });
    },

    /** GET /runs/:runId: status and counts, from the ledger. */
    async get(req: Request<{ runId: string }>, res: Response): Promise<void> {
      res.json(await getProgress(tenantOf(res), req.params.runId, ctx.deps));
    },

    /** GET /runs/:runId/items?status=&limit=&after=: one page of the ledger. */
    async items(req: Request<{ runId: string }>, res: Response): Promise<void> {
      const { status, limit, after } = req.query;
      const errors: ConfigError[] = [];
      if (status !== undefined && !ITEM_STATUSES.includes(status as ItemStatus)) {
        errors.push({ path: 'status', message: `must be one of ${ITEM_STATUSES.join(', ')}` });
      }
      if (limit !== undefined && !(typeof limit === 'string' && /^[1-9]\d{0,5}$/.test(limit))) {
        errors.push({ path: 'limit', message: 'must be a positive whole number' });
      }
      if (after !== undefined && typeof after !== 'string') errors.push({ path: 'after', message: 'must be given once' });
      if (errors.length > 0) throw new ValidationError(errors, 'The query is invalid');

      const page = await listItems(tenantOf(res), req.params.runId, {
        ...(status !== undefined ? { status: status as ItemStatus } : {}),
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
        ...(after ? { after: after as string } : {}),
      });
      res.json({ items: page.items.map(toPublicItem), nextAfter: page.nextAfter });
    },
  };
}
