import { readFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExportItemModel } from '../src/models/exportItem.model';
import { ConnectionModel } from '../src/models/connection.model';
import { ExportRunModel } from '../src/models/exportRun.model';
import { createDestination } from '../src/services/destinations/destinationRegistry.service';
import { PAUSE_AFTER_DESTINATION_FAILURES } from '../src/services/engine/deliverer.service';
import type { EngineDeps } from '../src/services/engine/engineDeps.service';
import { saveDefinition } from '../src/services/engine/exportDefinition.service';
import { manifestKey } from '../src/services/engine/finalizer.service';
import { getProgress } from '../src/services/engine/progress.service';
import { executeRun, startRun } from '../src/services/engine/runner.service';
import { imageBytes } from '../src/services/seed.service';
import type { Connection, ExportItem, ExportRun } from '../src/types';
import type { Destination } from '../src/types/destination.types';
import { DestinationUnavailableError, ImageUnavailableError, SimulatedCrash } from '../src/utils/errors';
import { scriptedFaults, type FaultPoint } from '../src/utils/faultInjector';
import { setupTestEnv, type TestEnv } from './helpers/testEnv';

const SAMPLES = path.resolve(import.meta.dirname, '../sample/configs');
const sample = (file: string): Record<string, any> =>
  JSON.parse(readFileSync(path.join(SAMPLES, file), 'utf8')) as Record<string, any>;
const CONFIG_A = () => sample('failed-annotated-by-session.json');
const CONFIG_B = () => sample('all-raw-by-result.json');

let env: TestEnv;

beforeAll(async () => {
  env = await setupTestEnv();
  await env.seed();
});

afterAll(async () => {
  await env.cleanup();
});

const bucket = () => path.join(env.destRoot, 'acme-bucket');
const readManifest = async (run: ExportRun) =>
  JSON.parse(await readFile(path.join(bucket(), manifestKey(run)), 'utf8')) as Record<string, any>;
const manifestExists = (run: ExportRun) =>
  readFile(path.join(bucket(), manifestKey(run))).then(() => true, () => false);

async function itemsOf(runId: string): Promise<ExportItem[]> {
  return ExportItemModel.find({ tenantId: 'acme', runId }).sort({ destKey: 1 }).lean<ExportItem[]>();
}

const itemOf = async (runId: string, imageId: string) => (await itemsOf(runId)).find((i) => i.imageId === imageId)!;

/** A config under its own name and its own prefix, so tests never share files. */
function config(base: Record<string, any>, name: string, extra: Record<string, any> = {}) {
  return { ...base, name, destination: { connectionId: 'acme-bucket', prefix: name }, ...extra };
}

/** Saves a config, starts a run of it and executes it once. */
async function runOnce(cfg: Record<string, any>, deps: EngineDeps = env.deps()) {
  await saveDefinition('acme', cfg);
  const started = await startRun('acme', cfg.name as string, deps);
  const run = await executeRun('acme', started._id, deps);
  return { run, items: await itemsOf(run._id) };
}

const fault = (point: FaultPoint, error: () => Error, opts: { imageId?: string; times?: number } = {}) =>
  scriptedFaults([{
    point,
    times: opts.times ?? 1,
    ...(opts.imageId ? { match: (info) => info.imageId === opts.imageId } : {}),
    error,
  }]);

const unavailable = () => new ImageUnavailableError('storage timed out');
const destinationDown = () => new DestinationUnavailableError('bucket refused the connection');

describe('temporary failures: retry with backoff', () => {
  it('an image unavailable twice, then available, is delivered with attempts 3 after two growing delays (fix.md test 4)', async () => {
    const before = env.sleeps.length;
    const { run, items } = await runOnce(
      config(CONFIG_A(), 'flaky'),
      env.deps({ faults: fault('source.open', unavailable, { imageId: 'img-0012-ann', times: 2 }) }),
    );
    expect(run.status).toBe('completed_with_errors'); // img-0008-ann is missing, as always
    expect(items.find((i) => i.imageId === 'img-0012-ann')).toMatchObject({
      status: 'delivered', attempts: 3, reused: false, lastError: null,
    });
    expect(items.filter((i) => i.imageId !== 'img-0012-ann' && i.status === 'delivered').every((i) => i.attempts === 1)).toBe(true);
    // baseDelayMs 200, random() 0.5: 200 * 0.75, then 400 * 0.75.
    expect(env.sleeps.slice(before)).toEqual([150, 300]);
  });

  it('an image that stays unavailable ends failed after maxAttempts; a later executeRun delivers it', async () => {
    const cfg = config(CONFIG_B(), 'stays-unavailable');
    const { run, items } = await runOnce(cfg, env.deps({ faults: fault('source.open', unavailable, { imageId: 'img-0012-raw', times: Infinity }) }));

    expect(run.status).toBe('completed_with_errors');
    const failed = items.find((i) => i.imageId === 'img-0012-raw')!;
    expect(failed).toMatchObject({ status: 'failed', attempts: 3, reason: null, lastError: 'storage timed out', sha256: null });
    expect(items.filter((i) => i.status === 'delivered')).toHaveLength(39);
    const manifest = await readManifest(run);
    expect(manifest.counts).toEqual({ delivered: 39, skipped: 0, failed: 1 });
    expect(manifest.failed).toEqual([{ imageId: 'img-0012-raw', recordId: 'R-0012', error: 'storage timed out' }]);

    const retried = await executeRun('acme', run._id, env.deps());
    expect(retried.status).toBe('succeeded');
    expect(retried.lease).toBeNull();
    expect(await itemOf(run._id, 'img-0012-raw')).toMatchObject({ status: 'delivered', attempts: 4, lastError: null });
    expect((await readFile(path.join(bucket(), failed.destKey))).equals(imageBytes('acme', 'img-0012-raw'))).toBe(true);
    const after = await readManifest(retried);
    expect(after.counts).toEqual({ delivered: 40, skipped: 0, failed: 0 });
    expect(after.failed).toEqual([]);
  });

  it('a temporary error while reading a v1 image for its checksum falls through to a retried upload', async () => {
    const cfg = config(CONFIG_A(), 'checksum-read-fails', { select: { results: ['fail'], imageKinds: ['raw'] } });
    await runOnce(cfg); // puts every file in place
    const images = env.deps().images;
    let failedReads = 0;
    const deps = env.deps({
      images: {
        open: async (tenantId, ref) => {
          if (ref.scheme === 'v1' && ref.path.endsWith('img-0004-raw.jpg') && failedReads++ === 0) throw unavailable();
          return images.open(tenantId, ref);
        },
      },
    });
    const started = await startRun('acme', cfg.name, deps);
    const run = await executeRun('acme', started._id, deps);
    expect(run.status).toBe('succeeded');
    expect(await itemOf(run._id, 'img-0004-raw')).toMatchObject({ status: 'delivered', reused: false, attempts: 1 });
    expect(await itemOf(run._id, 'img-0016-raw')).toMatchObject({ status: 'delivered', reused: true });
  });

  it('a crash inside a retried step is not retried and not counted', async () => {
    await saveDefinition('acme', config(CONFIG_B(), 'crash-in-retry', { concurrency: 1 }));
    const deps = env.deps({ faults: fault('source.open', () => new SimulatedCrash('process died'), { imageId: 'img-0003-raw' }) });
    const started = await startRun('acme', 'crash-in-retry', deps);
    const before = env.sleeps.length;
    await expect(executeRun('acme', started._id, deps)).rejects.toBeInstanceOf(SimulatedCrash);
    expect(env.sleeps.length).toBe(before);
    expect(await itemOf(started._id, 'img-0003-raw')).toMatchObject({ status: 'pending', attempts: 0 });
  });
});

describe('permanent failures: record and move on', () => {
  it('a missing image is skipped with image_not_found, the run ends completed_with_errors, and the manifest lists it (fix.md test 5)', async () => {
    const { run, items } = await runOnce(config(CONFIG_A(), 'missing-skip'));
    expect(run.status).toBe('completed_with_errors');
    expect(items.find((i) => i.imageId === 'img-0008-ann')).toMatchObject({ status: 'skipped', reason: 'image_not_found', attempts: 0 });
    expect(items.filter((i) => i.status === 'delivered')).toHaveLength(5);
    expect((await readManifest(run)).skipped).toEqual([{ imageId: 'img-0008-ann', recordId: 'R-0008', reason: 'image_not_found' }]);
  });

  it('a missing image is not retried', async () => {
    const before = env.sleeps.length;
    await runOnce(config(CONFIG_A(), 'missing-no-retry'));
    expect(env.sleeps.length).toBe(before);
  });

  it('with onMissingImage "fail", a missing image fails the run and no manifest is written (fix.md test 5)', async () => {
    const { run, items } = await runOnce(config(CONFIG_A(), 'missing-fail', { onMissingImage: 'fail', concurrency: 1 }));
    expect(run.status).toBe('failed');
    expect(run.lastError).toContain('img-0008-ann');
    expect(run.finishedAt).toEqual(env.clock.now());
    expect(run.lease).toBeNull();
    expect(items.find((i) => i.imageId === 'img-0008-ann')).toMatchObject({ status: 'failed', reason: 'image_not_found' });
    expect(await manifestExists(run)).toBe(false);

    // A failed run is final: executing it again changes nothing.
    expect(await executeRun('acme', run._id, env.deps())).toEqual(run);
  });

  it('a completed_with_errors run with only skipped items has nothing to retry', async () => {
    const { run } = await runOnce(config(CONFIG_A(), 'only-skipped'));
    expect(await executeRun('acme', run._id, env.deps())).toEqual(run);
  });
});

describe('destination-wide failures: pause the run', () => {
  it(`pauses after ${PAUSE_AFTER_DESTINATION_FAILURES} failures in a row, fails no item and counts no attempt; resumes to succeeded (fix.md test 6)`, async () => {
    const puts: string[] = [];
    const deps = env.deps({
      faults: scriptedFaults([{ point: 'destination.put', times: Infinity, match: (i) => { puts.push(i.key!); return true; }, error: destinationDown }]),
    });
    const { run, items } = await runOnce(config(CONFIG_B(), 'destination-down', { concurrency: 1 }), deps);

    expect(run.status).toBe('paused');
    expect(run.pauseReason).toContain('bucket refused the connection');
    expect(run.finishedAt).toBeNull();
    expect(run.lease).toBeNull();
    expect(puts).toHaveLength(3);
    expect(items).toHaveLength(40);
    expect(items.every((i) => i.status === 'pending' && i.attempts === 0)).toBe(true);
    expect(await manifestExists(run)).toBe(false);
    expect(await readdir(bucket()).then((d) => d.includes('destination-down'), () => false)).toBe(false);
    expect((await getProgress('acme', run._id, env.deps())).counts).toMatchObject({ pending: 40, failed: 0 });

    const resumed = await executeRun('acme', run._id, env.deps());
    expect(resumed.status).toBe('succeeded');
    expect(resumed.pauseReason).toBeNull();
    const after = await itemsOf(run._id);
    expect(after.every((i) => i.status === 'delivered' && i.attempts === 1)).toBe(true);
  });

  it('pauses with several workers too, and still fails no item', async () => {
    const deps = env.deps({ faults: fault('destination.put', destinationDown, { times: Infinity }) });
    const { run, items } = await runOnce(config(CONFIG_B(), 'destination-down-parallel', { concurrency: 4 }), deps);
    expect(run.status).toBe('paused');
    expect(items.every((i) => i.status === 'pending' && i.attempts === 0)).toBe(true);
  });

  it('a stat that fails counts toward the pause as well', async () => {
    const deps = env.deps({ faults: fault('destination.stat', destinationDown, { times: Infinity }) });
    const { run } = await runOnce(config(CONFIG_B(), 'stat-down', { concurrency: 1 }), deps);
    expect(run.status).toBe('paused');
  });

  it('fewer failures than that in a row do not pause: the items are tried again in the same run', async () => {
    // Two failures, then a success, then two more: the count starts again after each delivery.
    let hits = 0;
    const deps = env.deps({
      faults: scriptedFaults([{ point: 'destination.put', times: Infinity, match: () => [1, 2, 4, 5].includes(++hits), error: destinationDown }]),
    });
    const { run, items } = await runOnce(config(CONFIG_B(), 'destination-hiccup', { concurrency: 1 }), deps);
    expect(run.status).toBe('succeeded');
    expect(items.every((i) => i.status === 'delivered' && i.attempts === 1)).toBe(true);
  });

  it('a connection deleted after the config was saved pauses the run before any item is tried', async () => {
    await ConnectionModel.create({ _id: 'gone-bucket', tenantId: 'acme', type: 'local-folder', settings: { root: 'gone-bucket' }, secretRef: 'vault://acme/gone' });
    const cfg = { ...config(CONFIG_B(), 'no-connection'), destination: { connectionId: 'gone-bucket', prefix: 'no-connection' } };
    await saveDefinition('acme', cfg);
    await ConnectionModel.deleteOne({ tenantId: 'acme', _id: 'gone-bucket' });
    const started = await startRun('acme', cfg.name, env.deps());
    const run = await executeRun('acme', started._id, env.deps());
    const items = await itemsOf(run._id);
    expect(run.status).toBe('paused');
    expect(run.pauseReason).toContain('gone-bucket');
    expect(items.every((i) => i.status === 'pending' && i.attempts === 0)).toBe(true);
  });

  it('a manifest that cannot be written pauses the run; resuming writes it', async () => {
    let manifestFails = true;
    const destinationFor = (c: Connection): Destination => {
      const inner = createDestination(c, { destRoot: env.destRoot });
      return {
        stat: (key) => inner.stat(key),
        put: (key, body) => {
          if (manifestFails && key.includes('/_manifests/')) { body.destroy(); return Promise.reject(destinationDown()); }
          return inner.put(key, body);
        },
      };
    };
    const { run } = await runOnce(config(CONFIG_B(), 'manifest-down'), env.deps({ destinationFor }));
    expect(run.status).toBe('paused');
    expect(run.pauseReason).toContain('manifest');
    expect(await manifestExists(run)).toBe(false);
    expect((await itemsOf(run._id)).every((i) => i.status === 'delivered')).toBe(true);

    manifestFails = false;
    const resumed = await executeRun('acme', run._id, env.deps({ destinationFor }));
    expect(resumed.status).toBe('succeeded');
    expect((await readManifest(resumed)).counts).toEqual({ delivered: 40, skipped: 0, failed: 0 });
  });

  it('a paused run stays paused until executeRun is called', async () => {
    const deps = env.deps({ faults: fault('destination.put', destinationDown, { times: Infinity }) });
    const { run } = await runOnce(config(CONFIG_B(), 'stays-paused', { concurrency: 1 }), deps);
    const progress = await getProgress('acme', run._id, env.deps());
    expect(progress).toMatchObject({ status: 'paused', stalled: false, pauseReason: run.pauseReason });
    expect((await ExportRunModel.findOne({ tenantId: 'acme', _id: run._id }).lean<ExportRun>())?.status).toBe('paused');
  });
});
