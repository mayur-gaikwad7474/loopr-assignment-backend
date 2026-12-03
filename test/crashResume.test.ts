import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExportItemModel } from '../src/models/exportItem.model';
import { ExportRunModel } from '../src/models/exportRun.model';
import { createDestination } from '../src/services/destinations/destinationRegistry.service';
import type { EngineDeps } from '../src/services/engine/engineDeps.service';
import { saveDefinition } from '../src/services/engine/exportDefinition.service';
import { manifestKey } from '../src/services/engine/finalizer.service';
import { getProgress } from '../src/services/engine/progress.service';
import { executeRun, startRun } from '../src/services/engine/runner.service';
import type { Connection, ExportItem, ExportRun } from '../src/types';
import { LeaseHeldError, SimulatedCrash } from '../src/utils/errors';
import { scriptedFaults } from '../src/utils/faultInjector';
import { setupTestEnv, TEST_LEASE_MS, type TestEnv } from './helpers/testEnv';

const SAMPLES = path.resolve(import.meta.dirname, '../sample/configs');
const sample = (file: string): Record<string, any> =>
  JSON.parse(readFileSync(path.join(SAMPLES, file), 'utf8')) as Record<string, any>;
const CONFIG_A = () => sample('failed-annotated-by-session.json');
const CONFIG_B = () => sample('all-raw-by-result.json');

let env: TestEnv;
/** A second, separate set of buckets for the uninterrupted reference runs, so keys can be compared one to one. */
let referenceRoot: string;

beforeAll(async () => {
  env = await setupTestEnv();
  await env.seed();
  referenceRoot = path.join(path.dirname(env.destRoot), 'reference-destinations');
});

afterAll(async () => {
  await env.cleanup();
});

const isManifest = (key: string) => key.includes('/_manifests/');

/** Every file in a bucket, as keys, sorted, with their bytes. Manifests are left out. */
async function bucketFiles(destRoot: string, prefix: string): Promise<Map<string, Buffer>> {
  const bucket = path.join(destRoot, 'acme-bucket');
  const entries = await readdir(path.join(bucket, prefix), { recursive: true, withFileTypes: true });
  const keys = entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(bucket, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .filter((k) => !isManifest(k))
    .sort();
  return new Map(await Promise.all(keys.map(async (k) => [k, await readFile(path.join(bucket, k))] as const)));
}

async function readManifest(destRoot: string, run: ExportRun): Promise<Record<string, any>> {
  return JSON.parse(await readFile(path.join(destRoot, 'acme-bucket', manifestKey(run)), 'utf8')) as Record<string, any>;
}

async function runOf(runId: string): Promise<ExportRun> {
  const run = await ExportRunModel.findOne({ tenantId: 'acme', _id: runId }).lean<ExportRun>();
  if (!run) throw new Error(`run ${runId} not found`);
  return run;
}

async function itemsOf(runId: string): Promise<ExportItem[]> {
  return ExportItemModel.find({ tenantId: 'acme', runId }).sort({ destKey: 1 }).lean<ExportItem[]>();
}

/** The part of the ledger that must not depend on whether the run was interrupted. */
const ledger = (items: ExportItem[]) =>
  items.map((i) => ({
    imageId: i.imageId, recordId: i.recordId, sessionId: i.sessionId, destKey: i.destKey, ref: i.ref,
    status: i.status, reason: i.reason, sha256: i.sha256, sizeBytes: i.sizeBytes,
  }));

/** Records every key put, by runner, while writing to the real destination under `destRoot`. */
function countingPuts(log: Array<{ runnerId: string; key: string }>, runnerId: string, destRoot = env.destRoot): Partial<EngineDeps> {
  return {
    destinationFor: (c: Connection) => {
      const inner = createDestination(c, { destRoot });
      return {
        stat: (key) => inner.stat(key),
        put: (key, body) => { log.push({ runnerId, key }); return inner.put(key, body); },
      };
    },
  };
}

/** Runs a config to the end with no faults, into the reference buckets. */
async function referenceRun(config: Record<string, any>, overrides: Partial<EngineDeps> = {}) {
  await saveDefinition('acme', config);
  const deps = env.deps({ runnerId: 'reference', destinationFor: (c) => createDestination(c, { destRoot: referenceRoot }), ...overrides });
  const started = await startRun('acme', config.name as string, deps);
  const run = await executeRun('acme', started._id, deps);
  return { run, items: await itemsOf(run._id) };
}

describe('a crash between upload and ledger write (fix.md test 3)', () => {
  const config = { ...CONFIG_A(), name: 'crash-after-upload', concurrency: 1 };
  const puts: Array<{ runnerId: string; key: string }> = [];
  let reference: Awaited<ReturnType<typeof referenceRun>>;
  let run: ExportRun;
  let inDoubt: string | undefined;

  beforeAll(async () => {
    reference = await referenceRun({ ...config, name: 'crash-reference' });
    expect(reference.run.status).toBe('completed_with_errors');

    await saveDefinition('acme', config);
    let uploads = 0;
    const runner1 = env.deps({
      runnerId: 'runner-1',
      ...countingPuts(puts, 'runner-1'),
      faults: scriptedFaults([{
        point: 'deliver.afterUpload',
        // concurrency 1 fixes the order: the third upload is the one that never gets its tick.
        match: (info) => { if (++uploads !== 3) return false; inDoubt = info.imageId; return true; },
        error: () => new SimulatedCrash('process died after the third upload'),
      }]),
    });
    run = await startRun('acme', config.name, runner1);
    await expect(executeRun('acme', run._id, runner1)).rejects.toBeInstanceOf(SimulatedCrash);
  });

  it('leaves the run delivering, the lease held, and the in-doubt image uploaded but not ticked', async () => {
    const stopped = await runOf(run._id);
    expect(stopped.status).toBe('delivering');
    expect(stopped.lease?.owner).toBe('runner-1');
    expect(stopped.lease!.expiresAt.getTime()).toBeGreaterThan(env.clock.now().getTime());

    const item = (await itemsOf(run._id)).find((i) => i.imageId === inDoubt)!;
    expect(item.status).toBe('pending');
    const files = await bucketFiles(env.destRoot, 'inspections');
    expect(files.has(item.destKey)).toBe(true);
    expect(puts.filter((p) => p.runnerId === 'runner-1')).toHaveLength(3);
    expect((await getProgress('acme', run._id, env.deps())).stalled).toBe(false);
  });

  it('another runner is refused while the lease is live, then resumes after it expires', async () => {
    const runner2 = env.deps({ runnerId: 'runner-2', ...countingPuts(puts, 'runner-2') });
    await expect(executeRun('acme', run._id, runner2)).rejects.toBeInstanceOf(LeaseHeldError);

    env.clock.advance(TEST_LEASE_MS + 1);
    expect((await getProgress('acme', run._id, env.deps())).stalled).toBe(true);

    run = await executeRun('acme', run._id, runner2);
    expect(run.status).toBe('completed_with_errors');
    expect(run.lease).toBeNull();
  });

  it('uploads every image exactly once across both runners', () => {
    const imageKeys = puts.map((p) => p.key).filter((k) => !isManifest(k));
    expect(imageKeys.sort()).toEqual([...new Set(imageKeys)].sort());
    expect(imageKeys).toHaveLength(5);
    expect(puts.filter((p) => isManifest(p.key))).toEqual([{ runnerId: 'runner-2', key: manifestKey(run) }]);
  });

  it('the in-doubt image is delivered with reused: true', async () => {
    const item = (await itemsOf(run._id)).find((i) => i.imageId === inDoubt)!;
    expect(item).toMatchObject({ status: 'delivered', reused: true });
  });

  it('the ledger and destination files equal an uninterrupted run', async () => {
    expect(ledger(await itemsOf(run._id))).toEqual(ledger(reference.items));
    const [ours, theirs] = [await bucketFiles(env.destRoot, 'inspections'), await bucketFiles(referenceRoot, 'inspections')];
    expect([...ours.keys()]).toEqual([...theirs.keys()]);
    for (const [key, bytes] of ours) expect(bytes.equals(theirs.get(key)!)).toBe(true);
  });

  it('the manifest lists equal those of an uninterrupted run', async () => {
    const [ours, theirs] = [await readManifest(env.destRoot, run), await readManifest(referenceRoot, reference.run)];
    expect(ours.status).toBe(theirs.status);
    expect(ours.counts).toEqual(theirs.counts);
    expect(ours.delivered).toEqual(theirs.delivered);
    expect(ours.skipped).toEqual(theirs.skipped);
    expect(ours.failed).toEqual(theirs.failed);
  });
});

describe('a crash after a planning page', () => {
  it('resumes from the saved position; the ledger and files equal an uninterrupted run', async () => {
    const config = { ...CONFIG_B(), name: 'crash-after-page', destination: { connectionId: 'acme-bucket', prefix: 'crash-after-page' } };
    const reference = await referenceRun({ ...config, name: 'page-crash-reference' }, { pageSize: 1000 });
    expect(reference.run.status).toBe('succeeded');

    await saveDefinition('acme', config);
    const puts: Array<{ runnerId: string; key: string }> = [];
    const runner1 = env.deps({
      runnerId: 'runner-1',
      pageSize: 3,
      ...countingPuts(puts, 'runner-1'),
      faults: scriptedFaults([{
        point: 'plan.afterPage',
        match: (info) => info.page === 2,
        error: () => new SimulatedCrash('process died after planning page 2'),
      }]),
    });
    const started = await startRun('acme', config.name, runner1);
    await expect(executeRun('acme', started._id, runner1)).rejects.toBeInstanceOf(SimulatedCrash);

    const stopped = await runOf(started._id);
    expect(stopped.status).toBe('planning');
    expect(stopped.planCursor).toEqual({ lastSeq: 6, done: false });
    expect(stopped.lease?.owner).toBe('runner-1');
    expect(await itemsOf(started._id)).toHaveLength(6);
    expect(puts).toEqual([]);

    env.clock.advance(TEST_LEASE_MS + 1);
    const runner2 = env.deps({ runnerId: 'runner-2', pageSize: 3, ...countingPuts(puts, 'runner-2') });
    const done = await executeRun('acme', started._id, runner2);
    expect(done.status).toBe('succeeded');
    expect(done.planCursor).toEqual({ lastSeq: 40, done: true });

    const items = await itemsOf(started._id);
    expect(items).toHaveLength(40);
    expect(ledger(items)).toEqual(ledger(reference.items));
    expect(items.every((i) => !i.reused && i.attempts === 1)).toBe(true);
    expect(puts.filter((p) => !isManifest(p.key))).toHaveLength(40);

    const [ours, theirs] = [await bucketFiles(env.destRoot, 'crash-after-page'), await bucketFiles(referenceRoot, 'crash-after-page')];
    expect([...ours.keys()]).toEqual([...theirs.keys()]);
    for (const [key, bytes] of ours) expect(bytes.equals(theirs.get(key)!)).toBe(true);
  });
});
