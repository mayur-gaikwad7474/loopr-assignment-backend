import { createHash } from 'node:crypto';
import { ConnectionModel } from '../../models/connection.model';
import { ExportItemModel } from '../../models/exportItem.model';
import { ExportRunModel } from '../../models/exportRun.model';
import type { Connection, ExportItem, ExportRun } from '../../types';
import type { Destination, ObjectInfo } from '../../types/destination.types';
import {
  describeForLog, DestinationUnavailableError, ImageNotFoundError, ImageRefUnsupportedError, ImageUnavailableError,
  INTERNAL_ERROR_NOTE, KeyOutsideRootError, KeyRejectedError, LeaseLostError, NotFoundError, SimulatedCrash,
} from '../../utils/errors';
import { withRetry } from '../../utils/retry';
import type { EngineDeps } from './engineDeps.service';
import { renewLease, sleepHoldingLease } from './lease.service';

/** The run's destination, built from the tenant's connection named in the config. */
export async function destinationForRun(run: ExportRun, deps: EngineDeps): Promise<Destination> {
  const { connectionId } = run.config.destination;
  const connection = await ConnectionModel.findOne({ tenantId: run.tenantId, _id: connectionId }).lean<Connection>();
  if (!connection) {
    throw new DestinationUnavailableError(`connection ${JSON.stringify(connectionId)} does not exist for tenant ${run.tenantId}`);
  }
  return deps.destinationFor(connection);
}

/**
 * Hands out the run's pending items one at a time to any number of workers,
 * reading them from the database a page at a time in `_id` order. Memory is
 * bounded by the page size. Paging by `_id` (not by status alone) means an item
 * that stays pending is not handed out again in the same pass.
 */
function pendingItems(run: ExportRun, pageSize: number): () => Promise<ExportItem | null> {
  let buffer: ExportItem[] = [];
  let after: string | null = null;
  let exhausted = false;
  let queue: Promise<unknown> = Promise.resolve();

  const take = async (): Promise<ExportItem | null> => {
    if (buffer.length === 0 && !exhausted) {
      const filter: Record<string, unknown> = { tenantId: run.tenantId, runId: run._id, status: 'pending' };
      if (after !== null) filter._id = { $gt: after };
      buffer = await ExportItemModel.find(filter).sort({ _id: 1 }).limit(pageSize).lean<ExportItem[]>();
      if (buffer.length === 0) exhausted = true;
      else after = buffer[buffer.length - 1]!._id;
    }
    return buffer.shift() ?? null;
  };

  // Calls run one after another, so two workers never read the same page.
  return () => {
    const next = queue.then(take);
    queue = next.catch(() => undefined);
    return next;
  };
}

/**
 * The source image's checksum: from the reference for v2, by reading the image
 * once for v1. Returns null when a v1 image cannot be read right now; the item
 * then goes on to the upload step, which retries properly. A missing image is
 * rethrown, since the upload would fail the same way.
 */
async function sourceChecksum(run: ExportRun, item: ExportItem, deps: EngineDeps): Promise<string | null> {
  if (item.ref.scheme === 'v2') return item.ref.sha256;
  try {
    const opened = await deps.images.open(run.tenantId, item.ref);
    const hash = createHash('sha256');
    for await (const chunk of opened.stream) hash.update(chunk as Buffer);
    return hash.digest('hex');
  } catch (error) {
    if (error instanceof ImageUnavailableError) return null;
    throw error;
  }
}

/** Ticks the ledger row. The status filter makes a repeated tick a no-op. */
async function markDelivered(run: ExportRun, item: ExportItem, info: ObjectInfo, reused: boolean, deps: EngineDeps): Promise<void> {
  await ExportItemModel.updateOne(
    { tenantId: run.tenantId, _id: item._id, status: 'pending' },
    {
      $set: { status: 'delivered', sha256: info.sha256, sizeBytes: info.sizeBytes, reused, deliveredAt: deps.now(), lastError: null },
      ...(reused ? {} : { $inc: { attempts: 1 } }),
    },
  );
}

async function markSkipped(run: ExportRun, item: ExportItem, reason: string, error: Error, deps: EngineDeps): Promise<void> {
  await ExportItemModel.updateOne(
    { tenantId: run.tenantId, _id: item._id, status: 'pending' },
    { $set: { status: 'skipped', reason, lastError: error.message } },
  );
  deps.log('item.skipped', {
    tenantId: run.tenantId, runId: run._id, recordId: item.recordId, imageId: item.imageId, ref: item.ref, reason,
    cause: describeForLog(error),
  });
}

/** A try that ended in a temporary storage error still counts as an attempt. */
async function countFailedAttempt(run: ExportRun, item: ExportItem, error: Error): Promise<void> {
  await ExportItemModel.updateOne(
    { tenantId: run.tenantId, _id: item._id, status: 'pending' },
    { $inc: { attempts: 1 }, $set: { lastError: error.message } },
  );
}

async function markFailed(run: ExportRun, item: ExportItem, error: Error, deps: EngineDeps, reason: string | null = null): Promise<void> {
  await ExportItemModel.updateOne(
    { tenantId: run.tenantId, _id: item._id, status: 'pending' },
    { $set: { status: 'failed', reason, lastError: error.message } },
  );
  deps.log('item.failed', {
    tenantId: run.tenantId, runId: run._id, recordId: item.recordId, imageId: item.imageId, ref: item.ref,
    error: error.message, cause: describeForLog(error),
  });
}

/** Why an image can never be delivered as it is, or null if the error is not of that kind. */
function permanentReason(error: unknown): string | null {
  if (error instanceof ImageNotFoundError) return 'image_not_found';
  if (error instanceof KeyOutsideRootError) return 'key_outside_root';
  if (error instanceof KeyRejectedError) return 'key_rejected';
  if (error instanceof ImageRefUnsupportedError) return 'unsupported_reference';
  return null;
}

/** What happened to one item, as far as the run as a whole is concerned. */
type ItemOutcome =
  | { kind: 'delivered' }
  | { kind: 'settled' }                                         // skipped or failed; the run goes on
  | { kind: 'destinationDown'; error: DestinationUnavailableError }
  | { kind: 'failRun'; error: Error };                          // onMissingImage "fail"

/**
 * How many times in a row the destination may fail for one image, with a
 * growing delay between the tries, before the run is paused.
 */
export const PAUSE_AFTER_DESTINATION_FAILURES = 3;

/**
 * One image: look at the destination first, upload only if the object is absent
 * or different, then tick the ledger. A crash between upload and tick is safe:
 * the key is fixed, so a repeat finds the object and only ticks.
 *
 * Each kind of failure gets its own treatment:
 * - a temporary storage error is retried with backoff, then the item is failed;
 * - an image that can never be delivered (missing, in an unknown format, or
 *   with a key the destination cannot store) is skipped, or fails the run if
 *   the config says so;
 * - a destination error is retried on the same image with backoff. Only if it
 *   persists is it reported to the caller, which pauses the run. The item stays
 *   pending: the image is fine;
 * - anything unexpected fails this one image, so the others still go through.
 *
 * Every wait keeps the lease alive, however long the configured delay.
 */
async function deliverItem(run: ExportRun, item: ExportItem, destination: Destination, deps: EngineDeps): Promise<ItemOutcome> {
  const info = { runId: run._id, imageId: item.imageId, key: item.destKey };
  const sleep = (ms: number) => sleepHoldingLease(run.tenantId, run._id, ms, deps);

  /** Opens the image and uploads it, retrying a temporary storage error. */
  const upload = () => withRetry(
    async () => {
      try {
        await deps.faults.hit('source.open', info);
        const opened = await deps.images.open(run.tenantId, item.ref);
        try {
          await deps.faults.hit('destination.put', info);
          return await destination.put(item.destKey, opened.stream);
        } finally {
          opened.stream.destroy(); // a no-op after a full read; frees the file handle if put never ran
        }
      } catch (error) {
        if (error instanceof ImageUnavailableError) await countFailedAttempt(run, item, error);
        throw error;
      }
    },
    {
      maxAttempts: run.config.retry.maxAttempts,
      baseDelayMs: run.config.retry.baseDelayMs,
      isRetryable: (e) => e instanceof ImageUnavailableError,
      sleep,
      random: deps.random,
    },
  );

  /** One try at the whole item: look first, upload only if needed. */
  const lookThenUpload = async (): Promise<{ stored: ObjectInfo; reused: boolean }> => {
    await deps.faults.hit('destination.stat', info);
    const existing = await destination.stat(item.destKey);
    if (existing && existing.sha256 === (await sourceChecksum(run, item, deps))) return { stored: existing, reused: true };
    return { stored: await upload(), reused: false };
  };

  try {
    // A destination that fails is tried again on this same image after a delay,
    // so a hiccup of a moment costs a short wait, not a paused run.
    const { stored, reused } = await withRetry(lookThenUpload, {
      maxAttempts: PAUSE_AFTER_DESTINATION_FAILURES,
      baseDelayMs: run.config.retry.baseDelayMs,
      isRetryable: (e) => e instanceof DestinationUnavailableError,
      sleep,
      random: deps.random,
    });
    if (!reused) await deps.faults.hit('deliver.afterUpload', info);
    await markDelivered(run, item, stored, reused, deps);
    return { kind: 'delivered' };
  } catch (error) {
    // The process is gone, or the run is no longer ours: stop, touch nothing.
    if (error instanceof SimulatedCrash || error instanceof LeaseLostError) throw error;

    const reason = permanentReason(error);
    if (reason) {
      if (run.config.onMissingImage === 'fail') {
        await markFailed(run, item, error as Error, deps, reason);
        const why = `image ${item.imageId} of record ${item.recordId} cannot be exported: ${(error as Error).message}`;
        return { kind: 'failRun', error: new Error(why, { cause: error }) };
      }
      await markSkipped(run, item, reason, error as Error, deps);
      return { kind: 'settled' };
    }
    if (error instanceof ImageUnavailableError) {
      await markFailed(run, item, error, deps);
      return { kind: 'settled' };
    }
    if (error instanceof DestinationUnavailableError) {
      // The item stays pending with its attempts unchanged: the image is fine.
      deps.log('item.destinationUnavailable', {
        tenantId: run.tenantId, runId: run._id, imageId: item.imageId, error: error.message, cause: describeForLog(error),
      });
      return { kind: 'destinationDown', error };
    }

    // A surprise about this one image. The ledger gets a neutral note (it is
    // shown to the tenant); the server log gets the real cause. If the database
    // itself is the problem, this write fails too and the run stops, resumable.
    deps.log('item.unexpectedError', {
      tenantId: run.tenantId, runId: run._id, recordId: item.recordId, imageId: item.imageId,
      cause: describeForLog(error), stack: error instanceof Error ? error.stack : undefined,
    });
    await markFailed(run, item, new Error(INTERNAL_ERROR_NOTE), deps, 'internal_error');
    return { kind: 'settled' };
  }
}

async function pauseRun(run: ExportRun, error: DestinationUnavailableError, deps: EngineDeps): Promise<void> {
  const pauseReason = `destination unavailable: ${error.message}`;
  await ExportRunModel.updateOne(
    { tenantId: run.tenantId, _id: run._id, status: 'delivering' },
    { $set: { status: 'paused', pauseReason } },
  );
  deps.log('run.paused', { tenantId: run.tenantId, runId: run._id, pauseReason });
}

async function failRun(run: ExportRun, error: Error, deps: EngineDeps): Promise<void> {
  await ExportRunModel.updateOne(
    { tenantId: run.tenantId, _id: run._id, status: 'delivering' },
    { $set: { status: 'failed', lastError: error.message, finishedAt: deps.now() } },
  );
  deps.log('run.failed', { tenantId: run.tenantId, runId: run._id, error: error.message });
}

/**
 * Copies every pending item of the run, `config.concurrency` at a time.
 * Works from the stored run, not the caller's copy.
 *
 * - A destination that keeps failing for one image, across its delayed retries,
 *   pauses the run: the cause is one broken destination, not many broken
 *   images, so no item is marked failed.
 * - An image that can never be delivered, with `onMissingImage: "fail"`, fails the run.
 *
 * When the run stops, the other workers finish the item in hand and take no new
 * one. A crash or a lost lease is rethrown after that, as a process death would
 * stop everything.
 */
export async function deliver(run: ExportRun, deps: EngineDeps): Promise<'done' | 'paused' | 'failed'> {
  const current = await ExportRunModel.findOne({ tenantId: run.tenantId, _id: run._id }).lean<ExportRun>();
  if (!current) throw new NotFoundError(`run ${run._id} does not exist for tenant ${run.tenantId}`);
  if (current.status === 'failed') return 'failed';
  if (current.status === 'paused') return 'paused';
  if (current.status !== 'delivering') {
    throw new Error(`run ${current._id} cannot deliver in status ${current.status}`);
  }

  let destination: Destination;
  try {
    destination = await destinationForRun(current, deps);
  } catch (error) {
    if (!(error instanceof DestinationUnavailableError)) throw error;
    await pauseRun(current, error, deps);
    return 'paused';
  }

  let stop: { outcome: 'paused' | 'failed'; error: Error } | null = null;
  let crashed = false;
  const next = pendingItems(current, deps.pageSize);

  const worker = async (): Promise<void> => {
    while (!stop && !crashed) {
      const item = await next();
      if (!item) return;
      const outcome = await deliverItem(current, item, destination, deps);
      if (outcome.kind === 'destinationDown') stop ??= { outcome: 'paused', error: outcome.error };
      if (outcome.kind === 'failRun') stop ??= { outcome: 'failed', error: outcome.error };
      // A checkpoint after every finished item. A runner whose lease was taken
      // over stops here with LeaseLostError.
      await renewLease(current.tenantId, current._id, deps);
    }
  };

  const workers = Array.from({ length: current.config.concurrency }, () =>
    worker().catch((error: unknown) => {
      crashed = true;
      throw error;
    }),
  );
  const results = await Promise.allSettled(workers);
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) throw failure.reason;

  // `stop` is set inside the workers; TypeScript cannot see that.
  const stopped = stop as { outcome: 'paused' | 'failed'; error: Error } | null;
  if (stopped?.outcome === 'failed') {
    await failRun(current, stopped.error, deps);
    return 'failed';
  }
  if (stopped?.outcome === 'paused') {
    await pauseRun(current, stopped.error as DestinationUnavailableError, deps);
    return 'paused';
  }

  deps.log('deliver.done', { tenantId: current.tenantId, runId: current._id });
  return 'done';
}
