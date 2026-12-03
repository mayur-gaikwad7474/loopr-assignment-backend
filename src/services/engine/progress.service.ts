import { ExportItemModel } from '../../models/exportItem.model';
import { ExportRunModel } from '../../models/exportRun.model';
import type { ExportItem, ExportRun, ItemStatus, RunProgress } from '../../types';
import { NotFoundError } from '../../utils/errors';
import type { EngineDeps } from './engineDeps.service';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

async function findRun(tenantId: string, runId: string): Promise<ExportRun> {
  const run = await ExportRunModel.findOne({ tenantId, _id: runId }).lean<ExportRun>();
  if (!run) throw new NotFoundError(`run ${runId} does not exist for tenant ${tenantId}`);
  return run;
}

/**
 * A run's status and counts. The counts come from the ledger itself, one row
 * per image, so they cannot drift from the truth after a crash.
 */
export async function getProgress(tenantId: string, runId: string, deps: Pick<EngineDeps, 'now'>): Promise<RunProgress> {
  const run = await findRun(tenantId, runId);
  const groups = await ExportItemModel.aggregate<{ _id: ItemStatus; n: number; reused: number }>([
    { $match: { tenantId, runId } },
    { $group: { _id: '$status', n: { $sum: 1 }, reused: { $sum: { $cond: ['$reused', 1, 0] } } } },
  ]);

  const counts = { planned: 0, pending: 0, delivered: 0, skipped: 0, failed: 0, reused: 0 };
  for (const group of groups) {
    counts[group._id] = group.n;
    counts.planned += group.n;
    if (group._id === 'delivered') counts.reused = group.reused;
  }

  // Working, but nobody holds a live lease: the runner died or was never started.
  const active = run.status === 'planning' || run.status === 'delivering';
  const stalled = active && (run.lease === null || run.lease.expiresAt.getTime() < deps.now().getTime());

  return {
    runId: run._id,
    status: run.status,
    stalled,
    definitionName: run.definitionName,
    definitionVersion: run.definitionVersion,
    boundary: run.boundary,
    counts,
    pauseReason: run.pauseReason,
    lastError: run.lastError,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
  };
}

/** One page of a run's ledger in `_id` order. Pass `nextAfter` back as `after` for the next page. */
export async function listItems(
  tenantId: string,
  runId: string,
  opts: { status?: ItemStatus; limit?: number; after?: string },
): Promise<{ items: ExportItem[]; nextAfter: string | null }> {
  await findRun(tenantId, runId);
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);

  const filter: Record<string, unknown> = { tenantId, runId };
  if (opts.status) filter.status = opts.status;
  if (opts.after) filter._id = { $gt: opts.after };

  // One extra row tells whether another page exists.
  const rows = await ExportItemModel.find(filter).sort({ _id: 1 }).limit(limit + 1).lean<ExportItem[]>();
  const items = rows.slice(0, limit);
  return { items, nextAfter: rows.length > limit ? items[items.length - 1]!._id : null };
}
