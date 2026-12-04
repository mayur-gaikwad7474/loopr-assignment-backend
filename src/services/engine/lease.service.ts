import { ExportRunModel } from '../../models/exportRun.model';
import type { ExportRun } from '../../types';
import { LeaseHeldError, LeaseLostError, NotFoundError } from '../../utils/errors';
import type { EngineDeps } from './engineDeps.service';

type LeaseDeps = Pick<EngineDeps, 'now' | 'runnerId' | 'leaseMs' | 'log'>;

/**
 * Takes the run for this runner. One atomic conditional update: it succeeds only
 * when nobody holds the lease, the holder's lease has expired, or this runner
 * already holds it. Two runners racing for the same run cannot both win.
 */
export async function acquireLease(tenantId: string, runId: string, deps: LeaseDeps): Promise<ExportRun> {
  const now = deps.now();
  const run = await ExportRunModel.findOneAndUpdate(
    {
      tenantId,
      _id: runId,
      $or: [{ lease: null }, { 'lease.expiresAt': { $lt: now } }, { 'lease.owner': deps.runnerId }],
    },
    { $set: { lease: { owner: deps.runnerId, expiresAt: new Date(now.getTime() + deps.leaseMs) } } },
    { returnDocument: 'after' },
  ).lean<ExportRun>();
  if (run) {
    deps.log('lease.acquired', { tenantId, runId, owner: deps.runnerId });
    return run;
  }

  const existing = await ExportRunModel.findOne({ tenantId, _id: runId }).select({ lease: 1 }).lean<Pick<ExportRun, 'lease'>>();
  if (!existing) throw new NotFoundError(`run ${runId} does not exist for tenant ${tenantId}`);
  // The holder's name (host and process) stays in the server log; the API shows this message.
  deps.log('lease.held', { tenantId, runId, owner: existing.lease?.owner ?? null, wantedBy: deps.runnerId });
  const until = existing.lease ? ` until ${existing.lease.expiresAt.toISOString()}` : '';
  throw new LeaseHeldError(`run ${runId} is being worked on by another runner${until}`);
}

/**
 * Extends this runner's lease. Called at checkpoints: after each planning page
 * and after each finished item. If another runner took the run over, nothing
 * matches and this runner must stop at once.
 */
export async function renewLease(tenantId: string, runId: string, deps: LeaseDeps): Promise<void> {
  const result = await ExportRunModel.updateOne(
    { tenantId, _id: runId, 'lease.owner': deps.runnerId },
    { $set: { 'lease.expiresAt': new Date(deps.now().getTime() + deps.leaseMs) } },
  );
  if (result.matchedCount === 0) {
    deps.log('lease.lost', { tenantId, runId, owner: deps.runnerId });
    throw new LeaseLostError(`runner ${deps.runnerId} no longer holds the lease on run ${runId}`);
  }
}

/**
 * Waits `ms` without letting the lease run out. The lease is renewed before the
 * wait and after every slice of it, and a slice is a third of the lease, so a
 * retry delay far longer than the lease never makes a healthy run look dead.
 * Throws LeaseLostError, like any checkpoint, if the run was taken over.
 */
export async function sleepHoldingLease(
  tenantId: string, runId: string, ms: number, deps: LeaseDeps & Pick<EngineDeps, 'sleep'>,
): Promise<void> {
  const slice = Math.max(1, Math.floor(deps.leaseMs / 3));
  let left = ms;
  do {
    const step = Math.min(left, slice);
    await renewLease(tenantId, runId, deps);
    await deps.sleep(step);
    left -= step;
  } while (left > 0);
  await renewLease(tenantId, runId, deps);
}

/** Gives the run up, only if this runner still holds it. */
export async function releaseLease(tenantId: string, runId: string, deps: LeaseDeps): Promise<void> {
  await ExportRunModel.updateOne(
    { tenantId, _id: runId, 'lease.owner': deps.runnerId },
    { $set: { lease: null } },
  );
}
