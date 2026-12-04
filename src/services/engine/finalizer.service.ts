import { Readable } from 'node:stream';
import { ExportItemModel } from '../../models/exportItem.model';
import { ExportRunModel } from '../../models/exportRun.model';
import type { ExportItem, ExportRun, ItemStatus, RunStatus } from '../../types';
import { DestinationUnavailableError, NotFoundError } from '../../utils/errors';
import { destinationForRun } from './deliverer.service';
import type { EngineDeps } from './engineDeps.service';

/** Where the manifest goes: the prefix, then `_manifests/<runId>.json` (appendix I). */
export function manifestKey(run: ExportRun): string {
  const key = `_manifests/${run._id}.json`;
  return run.config.destination.prefix ? `${run.config.destination.prefix}/${key}` : key;
}

type Counts = Record<'delivered' | 'skipped' | 'failed', number>;

async function countByStatus(run: ExportRun): Promise<Counts & { pending: number }> {
  const count = (status: ItemStatus) => ExportItemModel.countDocuments({ tenantId: run.tenantId, runId: run._id, status });
  const [pending, delivered, skipped, failed] = await Promise.all(
    (['pending', 'delivered', 'skipped', 'failed'] as const).map(count),
  );
  return { pending: pending!, delivered: delivered!, skipped: skipped!, failed: failed! };
}

/** One JSON array, one element per line, read from a database cursor. Nothing is held in memory. */
async function* jsonArray<T>(
  run: ExportRun, status: ItemStatus, sort: Record<string, 1>, toEntry: (item: ExportItem) => T,
): AsyncGenerator<string> {
  const cursor = ExportItemModel.find({ tenantId: run.tenantId, runId: run._id, status }).sort(sort).lean<ExportItem[]>().cursor();
  let first = true;
  yield '[';
  for await (const item of cursor) {
    yield `${first ? '' : ','}\n    ${JSON.stringify(toEntry(item as ExportItem))}`;
    first = false;
  }
  yield first ? ']' : '\n  ]';
}

/**
 * The manifest of appendix I, as a stream. `delivered` is sorted by key;
 * `skipped` and `failed` by image ID, so two runs over the same data differ
 * only in `runId` and `generatedAt`.
 */
async function* manifestChunks(run: ExportRun, status: RunStatus, counts: Counts, generatedAt: Date): AsyncGenerator<string> {
  const field = (name: string, value: unknown) => `  ${JSON.stringify(name)}: ${JSON.stringify(value)},\n`;
  yield '{\n';
  yield field('runId', run._id);
  yield field('tenantId', run.tenantId);
  yield field('export', { name: run.definitionName, version: run.definitionVersion });
  yield field('boundary', run.boundary);
  yield field('status', status);
  yield field('generatedAt', generatedAt.toISOString());
  yield field('counts', counts);
  yield '  "delivered": ';
  yield* jsonArray(run, 'delivered', { destKey: 1 }, (i) => ({
    key: i.destKey, imageId: i.imageId, recordId: i.recordId, sessionId: i.sessionId, sha256: i.sha256, sizeBytes: i.sizeBytes,
  }));
  yield ',\n  "skipped": ';
  yield* jsonArray(run, 'skipped', { imageId: 1, recordId: 1 }, (i) => ({ imageId: i.imageId, recordId: i.recordId, reason: i.reason }));
  yield ',\n  "failed": ';
  yield* jsonArray(run, 'failed', { imageId: 1, recordId: 1 }, (i) => ({ imageId: i.imageId, recordId: i.recordId, error: i.lastError }));
  yield '\n}\n';
}

/**
 * Writes the manifest, then sets the final status. The manifest is written
 * last, after every item has an outcome, so its presence means the export is
 * complete. If the process dies before the status is saved, finalizing again
 * rewrites the same manifest. If the destination is down, the run is paused
 * instead, and returned in that state.
 */
export async function finalize(run: ExportRun, deps: EngineDeps): Promise<ExportRun> {
  const current = await ExportRunModel.findOne({ tenantId: run.tenantId, _id: run._id }).lean<ExportRun>();
  if (!current) throw new NotFoundError(`run ${run._id} does not exist for tenant ${run.tenantId}`);
  if (current.status !== 'delivering') {
    throw new Error(`run ${current._id} cannot be finalized in status ${current.status}`);
  }

  const { pending, ...counts } = await countByStatus(current);
  if (pending > 0) throw new Error(`run ${current._id} still has ${pending} pending items and cannot be finalized`);
  const status: RunStatus = counts.skipped > 0 || counts.failed > 0 ? 'completed_with_errors' : 'succeeded';

  const key = manifestKey(current);
  try {
    const destination = await destinationForRun(current, deps);
    await destination.put(key, Readable.from(manifestChunks(current, status, counts, deps.now())));
  } catch (error) {
    // Every image is delivered but the manifest cannot be written: pause, so a
    // resume writes it once the destination is back.
    if (!(error instanceof DestinationUnavailableError)) throw error;
    const pauseReason = `destination unavailable while writing the manifest: ${error.message}`;
    const paused = await ExportRunModel.findOneAndUpdate(
      { tenantId: current.tenantId, _id: current._id, status: 'delivering' },
      { $set: { status: 'paused', pauseReason } },
      { returnDocument: 'after' },
    ).lean<ExportRun>();
    if (!paused) throw new Error(`run ${current._id} changed status while it was being finalized`);
    deps.log('run.paused', { tenantId: current.tenantId, runId: current._id, pauseReason });
    return paused;
  }

  const finished = await ExportRunModel.findOneAndUpdate(
    { tenantId: current.tenantId, _id: current._id, status: 'delivering' },
    { $set: { status, finishedAt: deps.now(), lastError: null } },
    { returnDocument: 'after' },
  ).lean<ExportRun>();
  if (!finished) throw new Error(`run ${current._id} changed status while it was being finalized`);
  deps.log('run.finished', { tenantId: current.tenantId, runId: current._id, status, manifest: key, ...counts });
  return finished;
}
