import { createHash } from 'node:crypto';
import { ConnectionModel } from '../../models/connection.model';
import { ExportItemModel } from '../../models/exportItem.model';
import { ExportRunModel } from '../../models/exportRun.model';
import type { Connection, ExportItem, ExportRun } from '../../types';
import type { Destination, ObjectInfo } from '../../types/destination.types';
import { DestinationUnavailableError, ImageNotFoundError, KeyOutsideRootError, NotFoundError } from '../../utils/errors';
import type { EngineDeps } from './engineDeps.service';
import { renewLease } from './lease.service';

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

/** The source image's checksum: from the reference for v2, by reading the image once for v1. */
async function sourceChecksum(run: ExportRun, item: ExportItem, deps: EngineDeps): Promise<string> {
  if (item.ref.scheme === 'v2') return item.ref.sha256;
  const opened = await deps.images.open(run.tenantId, item.ref);
  const hash = createHash('sha256');
  for await (const chunk of opened.stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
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
  deps.log('item.skipped', { tenantId: run.tenantId, runId: run._id, imageId: item.imageId, reason });
}

/**
 * One image: look at the destination first, upload only if the object is absent
 * or different, then tick the ledger. A crash between upload and tick is safe:
 * the key is fixed, so a repeat finds the object and only ticks.
 */
async function deliverItem(run: ExportRun, item: ExportItem, destination: Destination, deps: EngineDeps): Promise<void> {
  const info = { runId: run._id, imageId: item.imageId, key: item.destKey };
  try {
    await deps.faults.hit('destination.stat', info);
    const existing = await destination.stat(item.destKey);
    if (existing && existing.sha256 === (await sourceChecksum(run, item, deps))) {
      await markDelivered(run, item, existing, true, deps);
      return;
    }

    // Chunk 8 wraps this step in withRetry for ImageUnavailableError.
    await deps.faults.hit('source.open', info);
    const opened = await deps.images.open(run.tenantId, item.ref);
    let stored: ObjectInfo;
    try {
      await deps.faults.hit('destination.put', info);
      stored = await destination.put(item.destKey, opened.stream);
    } finally {
      opened.stream.destroy(); // a no-op after a full read; frees the file handle if put never ran
    }

    await deps.faults.hit('deliver.afterUpload', info);
    await markDelivered(run, item, stored, false, deps);
  } catch (error) {
    // Chunk 8 adds onMissingImage "fail", retries and pausing. Everything else is not caught.
    if (error instanceof ImageNotFoundError) return markSkipped(run, item, 'image_not_found', error, deps);
    if (error instanceof KeyOutsideRootError) return markSkipped(run, item, 'key_outside_root', error, deps);
    throw error;
  }
}

/**
 * Copies every pending item of the run, `config.concurrency` at a time.
 * Works from the stored run, not the caller's copy. If one worker hits an
 * error, the others finish the item in hand and take no new one; then the
 * error is rethrown, so a crash stops the whole run as a process death would.
 */
export async function deliver(run: ExportRun, deps: EngineDeps): Promise<'done' | 'paused' | 'failed'> {
  const current = await ExportRunModel.findOne({ tenantId: run.tenantId, _id: run._id }).lean<ExportRun>();
  if (!current) throw new NotFoundError(`run ${run._id} does not exist for tenant ${run.tenantId}`);
  if (current.status === 'failed') return 'failed';
  if (current.status === 'paused') return 'paused';
  if (current.status !== 'delivering') {
    throw new Error(`run ${current._id} cannot deliver in status ${current.status}`);
  }

  const destination = await destinationForRun(current, deps);
  const next = pendingItems(current, deps.pageSize);
  let stopped = false;

  const worker = async (): Promise<void> => {
    while (!stopped) {
      const item = await next();
      if (!item) return;
      await deliverItem(current, item, destination, deps);
      // A checkpoint after every finished item. A runner whose lease was taken
      // over stops here with LeaseLostError.
      await renewLease(current.tenantId, current._id, deps);
    }
  };

  const workers = Array.from({ length: current.config.concurrency }, () =>
    worker().catch((error: unknown) => {
      stopped = true;
      throw error;
    }),
  );
  const results = await Promise.allSettled(workers);
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) throw failure.reason;

  deps.log('deliver.done', { tenantId: current.tenantId, runId: current._id });
  return 'done';
}
