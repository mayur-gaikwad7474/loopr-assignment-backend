import type { PipelineStage } from 'mongoose';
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

type StatusGroup = { status: ItemStatus; n: number; reused: number };

/** Builds a RunProgress from the run and its ledger counts per status. */
function toProgress(run: ExportRun, groups: StatusGroup[], now: Date): RunProgress {
  const counts = { planned: 0, pending: 0, delivered: 0, skipped: 0, failed: 0, reused: 0 };
  for (const group of groups) {
    counts[group.status] = group.n;
    counts.planned += group.n;
    if (group.status === 'delivered') counts.reused = group.reused;
  }

  // Working, but nobody holds a live lease: the runner died or was never started.
  const active = run.status === 'planning' || run.status === 'delivering';
  const stalled = active && (run.lease === null || run.lease.expiresAt.getTime() < now.getTime());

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

/**
 * Ledger counts per run and status. It uses only fields of the index
 * { tenantId, runId, status, reused }, so MongoDB answers from the index and
 * never reads an item document, however large the run.
 */
export function statusCountsPipeline(tenantId: string, runIds: string[]): PipelineStage[] {
  return [
    { $match: { tenantId, runId: { $in: runIds } } },
    { $group: { _id: { runId: '$runId', status: '$status' }, n: { $sum: 1 }, reused: { $sum: { $cond: ['$reused', 1, 0] } } } },
  ];
}

/** Ledger counts per run and status, for the given runs of one tenant, in one query. */
async function statusGroups(tenantId: string, runIds: string[]): Promise<Map<string, StatusGroup[]>> {
  const rows = await ExportItemModel.aggregate<{ _id: { runId: string; status: ItemStatus }; n: number; reused: number }>(
    statusCountsPipeline(tenantId, runIds),
  );
  const byRun = new Map<string, StatusGroup[]>();
  for (const row of rows) {
    const list = byRun.get(row._id.runId) ?? [];
    list.push({ status: row._id.status, n: row.n, reused: row.reused });
    byRun.set(row._id.runId, list);
  }
  return byRun;
}

/**
 * A run's status and counts. The counts come from the ledger itself, one row
 * per image, so they cannot drift from the truth after a crash.
 */
export async function getProgress(tenantId: string, runId: string, deps: Pick<EngineDeps, 'now'>): Promise<RunProgress> {
  const run = await findRun(tenantId, runId);
  const groups = await statusGroups(tenantId, [runId]);
  return toProgress(run, groups.get(runId) ?? [], deps.now());
}

const DEFAULT_RUNS = 50;

/** The tenant's newest runs first, at most `limit` (default and maximum 50), with their counts. */
export async function listRuns(
  tenantId: string, deps: Pick<EngineDeps, 'now'>, opts: { limit?: number } = {},
): Promise<RunProgress[]> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? DEFAULT_RUNS), 1), DEFAULT_RUNS);
  const runs = await ExportRunModel.find({ tenantId }).sort({ createdAt: -1, _id: -1 }).limit(limit).lean<ExportRun[]>();
  const groups = await statusGroups(tenantId, runs.map((r) => r._id));
  const now = deps.now();
  return runs.map((run) => toProgress(run, groups.get(run._id) ?? [], now));
}

/**
 * The query behind one page of a run's items, in `_id` order. It walks the
 * index { runId, _id }, or { runId, status, _id } with a status filter, so a
 * page costs the same however many other runs share the collection.
 */
export function itemsPageQuery(tenantId: string, runId: string, opts: { status?: ItemStatus; after?: string }, limit: number) {
  const filter: Record<string, unknown> = { tenantId, runId };
  if (opts.status) filter.status = opts.status;
  if (opts.after) filter._id = { $gt: opts.after };
  return ExportItemModel.find(filter).sort({ _id: 1 }).limit(limit);
}

/** One page of a run's ledger in `_id` order. Pass `nextAfter` back as `after` for the next page. */
export async function listItems(
  tenantId: string,
  runId: string,
  opts: { status?: ItemStatus; limit?: number; after?: string },
): Promise<{ items: ExportItem[]; nextAfter: string | null }> {
  await findRun(tenantId, runId);
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);

  // One extra row tells whether another page exists.
  const rows = await itemsPageQuery(tenantId, runId, opts, limit + 1).lean<ExportItem[]>();
  const items = rows.slice(0, limit);
  return { items, nextAfter: rows.length > limit ? items[items.length - 1]!._id : null };
}
