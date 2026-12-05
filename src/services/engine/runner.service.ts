import { randomUUID } from 'node:crypto';
import { ExportItemModel } from '../../models/exportItem.model';
import { ExportRunModel } from '../../models/exportRun.model';
import { InspectionRecordModel } from '../../models/inspectionRecord.model';
import type { ExportRun } from '../../types';
import type { BackgroundTasks } from '../../utils/backgroundTasks';
import { describeForLog, INTERNAL_ERROR_NOTE, LeaseLostError, NotFoundError, RunNotResumableError, SimulatedCrash } from '../../utils/errors';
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

/**
 * Sets a finished run's `failed` items back to `pending`, keeping `attempts`,
 * and the run back to `delivering`. Items first: if the process dies between
 * the two writes, the next call finds the pending items and reopens the run.
 * Returns false, changing nothing, when there is nothing to retry.
 */
async function reopenFailedItems(run: ExportRun, deps: EngineDeps): Promise<boolean> {
  const { tenantId, _id: runId } = run;
  await ExportItemModel.updateMany({ tenantId, runId, status: 'failed' }, { $set: { status: 'pending', reason: null } });
  if (!(await ExportItemModel.exists({ tenantId, runId, status: 'pending' }))) return false;

  await ExportRunModel.updateOne(
    { tenantId, _id: runId, status: 'completed_with_errors' },
    { $set: { status: 'delivering', finishedAt: null } },
  );
  deps.log('run.retryingFailed', { tenantId, runId });
  return true;
}

/** Gives the lease up and returns the run as stored afterwards. */
async function releaseAndLoad(tenantId: string, runId: string, deps: EngineDeps): Promise<ExportRun> {
  await releaseLease(tenantId, runId, deps);
  return loadRun(tenantId, runId);
}

/**
 * Puts a run that stopped short back to work, for a caller that holds its
 * lease: a `paused` run goes back to delivering, and a `completed_with_errors`
 * run gets its `failed` items back as `pending`. Skipped items stay skipped;
 * their image does not exist. Any other run is returned unchanged, as is a
 * `completed_with_errors` run with nothing to retry.
 *
 * Doing it twice changes nothing. The API calls it before answering a resume,
 * so a client polling straight after the 202 never sees the old final status.
 */
export async function reopenRun(tenantId: string, runId: string, deps: EngineDeps): Promise<ExportRun> {
  let run = await loadRun(tenantId, runId);

  if (run.status === 'completed_with_errors') {
    if (!(await reopenFailedItems(run, deps))) return run;
    run = await loadRun(tenantId, runId);
  }

  if (run.status === 'paused') {
    await ExportRunModel.updateOne(
      { tenantId, _id: runId, status: 'paused' },
      { $set: { status: 'delivering', pauseReason: null } },
    );
    deps.log('run.resumed', { tenantId, runId });
    run = await loadRun(tenantId, runId);
  }
  return run;
}

/**
 * Plans, delivers and finalizes a run. Starting and resuming are the same call:
 * every step works from the stored state and skips what is already done.
 *
 * The lease comes first, so only one runner works on a run at a time
 * (LeaseHeldError otherwise).
 *
 * A SimulatedCrash or a LeaseLostError is rethrown with nothing touched: the
 * process is gone, or the run belongs to someone else now. The lease expires
 * and the next runner resumes from the ledger.
 *
 * Any other unexpected error is rethrown too, but first the run is marked with
 * a note and the lease is given up. The run then shows as stalled with a
 * reason, and can be resumed at once, instead of looking alive with no
 * explanation until the lease runs out.
 *
 * Resuming also covers the two ways a run can stop short (see reopenRun).
 */
export async function executeRun(tenantId: string, runId: string, deps: EngineDeps): Promise<ExportRun> {
  let run = await acquireLease(tenantId, runId, deps);
  if (run.status === 'succeeded' || run.status === 'failed') return releaseAndLoad(tenantId, runId, deps);

  try {
    run = await reopenRun(tenantId, runId, deps);
    if (run.status === 'completed_with_errors') return await releaseAndLoad(tenantId, runId, deps); // nothing to retry

    if (!run.planCursor.done) {
      await plan(run, deps);
      run = await loadRun(tenantId, runId);
    }

    const outcome = await deliver(run, deps);
    if (outcome !== 'done') return await releaseAndLoad(tenantId, runId, deps);

    // One more checkpoint, so a runner that lost the run does not finalize it.
    await renewLease(tenantId, runId, deps);
    await finalize(run, deps);
    return await releaseAndLoad(tenantId, runId, deps);
  } catch (error) {
    if (!(error instanceof SimulatedCrash) && !(error instanceof LeaseLostError)) {
      await noteUnexpectedError(tenantId, runId, error, deps);
    }
    throw error;
  }
}

/**
 * Best effort: writes a neutral note on the run (the API shows it to the
 * tenant) and frees the lease, if this runner still holds it. The real cause
 * goes to the server log. If the database is the problem, this fails quietly
 * and the lease simply expires.
 */
async function noteUnexpectedError(tenantId: string, runId: string, error: unknown, deps: EngineDeps): Promise<void> {
  deps.log('run.unexpectedError', {
    tenantId, runId, cause: describeForLog(error), stack: error instanceof Error ? error.stack : undefined,
  });
  try {
    await ExportRunModel.updateOne(
      { tenantId, _id: runId, 'lease.owner': deps.runnerId },
      { $set: { lastError: INTERNAL_ERROR_NOTE, lease: null } },
    );
  } catch {
    // Nothing more can be done here.
  }
}

/**
 * Takes the run's lease, then executes it in the background, and returns at
 * once: a run can last hours, and a request should not stay open that long.
 *
 * The lease is taken before returning so the caller learns about 404 and 409
 * now, not in a log. Each call is its own runner (the process's ID plus a
 * suffix), so two resumes of the same run in one process cannot both proceed.
 * The background execution continues as that runner, so it keeps the lease.
 *
 * A paused or partly failed run is reopened before returning too, so a client
 * that polls straight after the 202 sees it working, not its old final status.
 *
 * A run with nothing left to do (succeeded, failed, or completed with only
 * skipped images) is refused with RunNotResumableError: answering 202 would
 * promise work that never happens.
 */
export async function launchRun(tenantId: string, runId: string, deps: EngineDeps, background: BackgroundTasks): Promise<void> {
  const runner: EngineDeps = { ...deps, runnerId: `${deps.runnerId}/${randomUUID().slice(0, 8)}` };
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
  background.run(() => executeRun(tenantId, runId, runner), { tenantId, runId, runnerId: runner.runnerId });
}
