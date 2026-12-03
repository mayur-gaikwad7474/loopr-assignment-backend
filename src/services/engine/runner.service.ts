import { randomUUID } from 'node:crypto';
import { ExportRunModel } from '../../models/exportRun.model';
import { InspectionRecordModel } from '../../models/inspectionRecord.model';
import type { ExportRun } from '../../types';
import { NotFoundError } from '../../utils/errors';
import { deliver } from './deliverer.service';
import type { EngineDeps } from './engineDeps.service';
import { getLatestDefinition } from './exportDefinition.service';
import { finalize } from './finalizer.service';
import { acquireLease, releaseLease, renewLease } from './lease.service';
import { plan } from './planner.service';

/** The tenant's highest sequence number right now, or 0 if it has no records. */
async function highestSeq(tenantId: string): Promise<number> {
  const top = await InspectionRecordModel.findOne({ tenantId })
    .sort({ seq: -1 })
    .select({ seq: 1 })
    .lean<{ seq: number }>();
  return top?.seq ?? 0;
}

/**
 * Creates a run of the latest version of an export. The run keeps its own copy
 * of the config and notes the frozen line: the tenant's highest `seq` now. Only
 * records up to that line belong to this run; later records belong to the next.
 */
export async function startRun(tenantId: string, definitionName: string, deps: EngineDeps): Promise<ExportRun> {
  const definition = await getLatestDefinition(tenantId, definitionName);
  const maxSeq = await highestSeq(tenantId);

  const run: ExportRun = {
    _id: randomUUID(),
    tenantId,
    definitionName: definition.name,
    definitionVersion: definition.version,
    config: definition.config,
    status: 'planning',
    boundary: { maxSeq },
    planCursor: { lastSeq: 0, done: false },
    lease: null,
    pauseReason: null,
    lastError: null,
    createdAt: deps.now(),
    finishedAt: null,
  };
  await ExportRunModel.create(run);
  deps.log('run.started', {
    tenantId, runId: run._id, export: definition.name, version: definition.version, maxSeq,
  });

  const stored = await ExportRunModel.findOne({ tenantId, _id: run._id }).lean<ExportRun>();
  if (!stored) throw new Error(`run ${run._id} vanished right after it was created`);
  return stored;
}

async function loadRun(tenantId: string, runId: string): Promise<ExportRun> {
  const run = await ExportRunModel.findOne({ tenantId, _id: runId }).lean<ExportRun>();
  if (!run) throw new NotFoundError(`run ${runId} does not exist for tenant ${tenantId}`);
  return run;
}

/** Gives the lease up and returns the run as stored afterwards. */
async function releaseAndLoad(tenantId: string, runId: string, deps: EngineDeps): Promise<ExportRun> {
  await releaseLease(tenantId, runId, deps);
  return loadRun(tenantId, runId);
}

/**
 * Plans, delivers and finalizes a run. Starting and resuming are the same call:
 * every step works from the stored state and skips what is already done.
 *
 * The lease comes first, so only one runner works on a run at a time
 * (LeaseHeldError otherwise). An unexpected error, a SimulatedCrash or a
 * LeaseLostError is rethrown with the lease left in place: it expires, and the
 * next runner resumes from the ledger, as it would after a real process death.
 *
 * Chunk 8 adds resuming `paused` runs and retrying the failed items of a
 * `completed_with_errors` run.
 */
export async function executeRun(tenantId: string, runId: string, deps: EngineDeps): Promise<ExportRun> {
  let run = await acquireLease(tenantId, runId, deps);
  if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'completed_with_errors') {
    return releaseAndLoad(tenantId, runId, deps);
  }

  if (!run.planCursor.done) {
    await plan(run, deps);
    run = await loadRun(tenantId, runId);
  }

  const outcome = await deliver(run, deps);
  if (outcome !== 'done') return releaseAndLoad(tenantId, runId, deps);

  // One more checkpoint, so a runner that lost the run does not finalize it.
  await renewLease(tenantId, runId, deps);
  await finalize(run, deps);
  return releaseAndLoad(tenantId, runId, deps);
}
