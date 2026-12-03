import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExportItemModel } from '../src/models/exportItem.model';
import { ExportRunModel } from '../src/models/exportRun.model';
import { WorkspaceModel } from '../src/models/workspace.model';
import { createDestination } from '../src/services/destinations/destinationRegistry.service';
import type { EngineDeps } from '../src/services/engine/engineDeps.service';
import { saveDefinition } from '../src/services/engine/exportDefinition.service';
import { manifestKey } from '../src/services/engine/finalizer.service';
import { acquireLease, releaseLease } from '../src/services/engine/lease.service';
import { plan } from '../src/services/engine/planner.service';
import { getProgress, listItems } from '../src/services/engine/progress.service';
import { executeRun, startRun } from '../src/services/engine/runner.service';
import { imageBytes } from '../src/services/seed.service';
import type { Connection, ExportItem, ExportRun } from '../src/types';
import type { Destination } from '../src/types/destination.types';
import { NotFoundError } from '../src/utils/errors';
import { setupTestEnv, type TestEnv } from './helpers/testEnv';

const SAMPLES = path.resolve(import.meta.dirname, '../sample/configs');
const sample = (file: string): Record<string, any> =>
  JSON.parse(readFileSync(path.join(SAMPLES, file), 'utf8')) as Record<string, any>;
const CONFIG_A = () => sample('failed-annotated-by-session.json');
const CONFIG_B = () => sample('all-raw-by-result.json');

const CONFIG_A_KEYS = [
  'inspections/S-101/SN-1004_annotated_img-0004-ann.jpg',
  'inspections/S-102/SN-1012_annotated_img-0012-ann.jpg',
  'inspections/S-102/SN-1016_annotated_img-0016-ann.jpg',
  'inspections/S-103/SN-1020_annotated_img-0020-ann.jpg',
  'inspections/S-103/SN-1024_annotated_img-0024-ann.jpg',
];

let env: TestEnv;

beforeAll(async () => {
  env = await setupTestEnv();
  await env.seed();
});

afterAll(async () => {
  await env.cleanup();
});

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const bucket = () => path.join(env.destRoot, 'acme-bucket');
const readObject = (key: string) => readFile(path.join(bucket(), key));

/** Every file under a folder of the bucket, as keys relative to the bucket, sorted. */
async function filesUnder(prefix: string): Promise<string[]> {
  const entries = await readdir(path.join(bucket(), prefix), { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(bucket(), path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();
}

async function itemsOf(tenantId: string, runId: string): Promise<ExportItem[]> {
  return ExportItemModel.find({ tenantId, runId }).sort({ destKey: 1 }).lean<ExportItem[]>();
}

async function readManifest(run: ExportRun): Promise<Record<string, any>> {
  return JSON.parse((await readObject(manifestKey(run))).toString('utf8')) as Record<string, any>;
}

/** Saves a config and runs it to the end: start, plan, deliver, finalize. */
async function runExport(tenantId: string, config: Record<string, any>, deps = env.deps()) {
  await saveDefinition(tenantId, config);
  const started = await startRun(tenantId, config.name as string, deps);
  const run = await executeRun(tenantId, started._id, deps);
  return { run, items: await itemsOf(tenantId, run._id) };
}

/** Wraps the real destination so a test can count or hold back uploads. */
function wrapDestinations(wrap: (inner: Destination) => Destination): Partial<EngineDeps> {
  return { destinationFor: (c: Connection) => wrap(createDestination(c, { destRoot: env.destRoot })) };
}

function countingPuts(): { keys: string[]; overrides: Partial<EngineDeps> } {
  const keys: string[] = [];
  return {
    keys,
    overrides: wrapDestinations((inner) => ({
      stat: (key) => inner.stat(key),
      put: (key, body) => { keys.push(key); return inner.put(key, body); },
    })),
  };
}

describe('executeRun: sample config A (appendix L)', () => {
  let run: ExportRun;
  let items: ExportItem[];

  beforeAll(async () => {
    ({ run, items } = await runExport('acme', CONFIG_A()));
  });

  it('ends completed_with_errors with finishedAt set', () => {
    expect(run.status).toBe('completed_with_errors');
    expect(run.finishedAt).toEqual(env.clock.now());
    expect(run.lastError).toBeNull();
  });

  it('gives every item the outcome in appendix L', () => {
    expect(items.map((i) => [i.imageId, i.status, i.reason])).toEqual([
      ['img-0004-ann', 'delivered', null],
      ['img-0008-ann', 'skipped', 'image_not_found'],
      ['img-0012-ann', 'delivered', null],
      ['img-0016-ann', 'delivered', null],
      ['img-0020-ann', 'delivered', null],
      ['img-0024-ann', 'delivered', null],
    ]);
    for (const item of items.filter((i) => i.status === 'delivered')) {
      const bytes = imageBytes('acme', item.imageId);
      expect(item).toMatchObject({
        attempts: 1, reused: false, sha256: sha256(bytes), sizeBytes: bytes.length,
        deliveredAt: env.clock.now(), lastError: null,
      });
    }
    expect(items.find((i) => i.status === 'skipped')).toMatchObject({ sha256: null, deliveredAt: null });
  });

  it('writes exactly the five delivered files, and nothing for the missing image', async () => {
    expect(await filesUnder('inspections/S-101')).toEqual([CONFIG_A_KEYS[0]]);
    expect((await filesUnder('inspections')).filter((k) => !k.startsWith('inspections/_manifests/'))).toEqual(CONFIG_A_KEYS);
  });

  it('copies old (v1) and new (v2) images with bytes equal to the source', async () => {
    const v1 = items.find((i) => i.imageId === 'img-0004-ann')!;
    const v2 = items.find((i) => i.imageId === 'img-0024-ann')!;
    expect([v1.ref.scheme, v2.ref.scheme]).toEqual(['v1', 'v2']);
    for (const item of [v1, v2]) {
      expect((await readObject(item.destKey)).equals(imageBytes('acme', item.imageId))).toBe(true);
    }
    if (v2.ref.scheme === 'v2') expect(v2.sha256).toBe(v2.ref.sha256);
  });

  it('writes a manifest that matches appendix I', async () => {
    expect(manifestKey(run)).toBe(`inspections/_manifests/${run._id}.json`);
    const manifest = await readManifest(run);
    expect(manifest).toEqual({
      runId: run._id,
      tenantId: 'acme',
      export: { name: 'failed-annotated-by-session', version: 1 },
      boundary: { maxSeq: 40 },
      status: 'completed_with_errors',
      generatedAt: '2026-12-03T10:00:00.000Z',
      counts: { delivered: 5, skipped: 1, failed: 0 },
      delivered: CONFIG_A_KEYS.map((key) => {
        const item = items.find((i) => i.destKey === key)!;
        const bytes = imageBytes('acme', item.imageId);
        return { key, imageId: item.imageId, recordId: item.recordId, sessionId: item.sessionId, sha256: sha256(bytes), sizeBytes: bytes.length };
      }),
      skipped: [{ imageId: 'img-0008-ann', recordId: 'R-0008', reason: 'image_not_found' }],
      failed: [],
    });
  });

  it('getProgress counts equal the ledger', async () => {
    const progress = await getProgress('acme', run._id, env.deps());
    expect(progress).toEqual({
      runId: run._id,
      status: 'completed_with_errors',
      stalled: false,
      definitionName: 'failed-annotated-by-session',
      definitionVersion: 1,
      boundary: { maxSeq: 40 },
      counts: { planned: 6, pending: 0, delivered: 5, skipped: 1, failed: 0, reused: 0 },
      pauseReason: null,
      lastError: null,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
    });
    for (const status of ['pending', 'delivered', 'skipped', 'failed'] as const) {
      expect(progress.counts[status]).toBe(await ExportItemModel.countDocuments({ tenantId: 'acme', runId: run._id, status }));
    }
  });

  it('listItems pages through the ledger and filters by status', async () => {
    const seen: string[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await listItems('acme', run._id, { limit: 4, after });
      seen.push(...result.items.map((i) => i._id));
      if (!result.nextAfter) break;
      expect(result.items).toHaveLength(4);
      after = result.nextAfter;
    }
    expect(seen).toEqual(items.map((i) => i._id).sort());

    const skipped = await listItems('acme', run._id, { status: 'skipped' });
    expect(skipped.items.map((i) => i.imageId)).toEqual(['img-0008-ann']);
    expect(skipped.nextAfter).toBeNull();
  });

  it('another tenant cannot see the run or its items', async () => {
    await expect(getProgress('globex', run._id, env.deps())).rejects.toBeInstanceOf(NotFoundError);
    await expect(listItems('globex', run._id, {})).rejects.toBeInstanceOf(NotFoundError);
    await expect(executeRun('globex', run._id, env.deps())).rejects.toBeInstanceOf(NotFoundError);
  });

  it('executeRun on a finished run changes and uploads nothing', async () => {
    const puts = countingPuts();
    const again = await executeRun('acme', run._id, env.deps(puts.overrides));
    expect(again).toEqual(run);
    expect(puts.keys).toEqual([]);
  });
});

describe('executeRun: sample config B', () => {
  it('delivers forty different files and ends succeeded (fix.md test 2)', async () => {
    const { run, items } = await runExport('acme', CONFIG_B(), env.deps({ pageSize: 3 }));
    expect(run.status).toBe('succeeded');
    expect(items).toHaveLength(40);
    expect(items.every((i) => i.status === 'delivered' && !i.reused && i.attempts === 1)).toBe(true);

    const files = (await filesUnder('raw-archive')).filter((k) => !k.startsWith('raw-archive/_manifests/'));
    expect(files).toEqual(items.map((i) => i.destKey).sort());
    expect(files).toEqual(expect.arrayContaining([
      'raw-archive/S-101/pass/20261101_img-0001-raw.jpg',
      'raw-archive/S-102/fail/20261102_img-0016-raw.jpg',
    ]));
    for (const item of items) {
      expect((await readObject(item.destKey)).equals(imageBytes('acme', item.imageId))).toBe(true);
    }

    const manifest = await readManifest(run);
    expect(manifest.status).toBe('succeeded');
    expect(manifest.counts).toEqual({ delivered: 40, skipped: 0, failed: 0 });
    expect(manifest.delivered.map((d: { key: string }) => d.key)).toEqual(files);
  });

  it('a second run uploads nothing: every item is delivered with reused: true (fix.md test 11)', async () => {
    const config = { ...CONFIG_B(), name: 'reuse', destination: { connectionId: 'acme-bucket', prefix: 'reuse' } };
    const first = await runExport('acme', config);
    expect(first.run.status).toBe('succeeded');
    expect(first.items.every((i) => !i.reused)).toBe(true);

    const puts = countingPuts();
    const second = await runExport('acme', config, env.deps(puts.overrides));
    expect(second.run.status).toBe('succeeded');
    expect(second.items).toHaveLength(40);
    // Both v1 (checksum computed from the source) and v2 (checksum from the reference) are reused.
    expect(new Set(second.items.map((i) => i.ref.scheme))).toEqual(new Set(['v1', 'v2']));
    for (const item of second.items) {
      const bytes = imageBytes('acme', item.imageId);
      expect(item).toMatchObject({ status: 'delivered', reused: true, attempts: 0, sha256: sha256(bytes), sizeBytes: bytes.length });
    }
    expect(puts.keys).toEqual([manifestKey(second.run)]);
    expect((await getProgress('acme', second.run._id, env.deps())).counts).toMatchObject({ delivered: 40, reused: 40 });

    // Two runs over the same data differ only in runId and generatedAt (appendix I).
    const strip = ({ runId: _r, generatedAt: _g, ...rest }: Record<string, any>) => rest;
    const [a, b] = [await readManifest(first.run), await readManifest(second.run)];
    expect(strip(b)).toEqual({ ...strip(a), export: { name: 'reuse', version: 2 } });
  });

  it('replaces an object whose checksum differs from the source', async () => {
    const config = { ...CONFIG_B(), name: 'overwrite', destination: { connectionId: 'acme-bucket', prefix: 'overwrite' } };
    const first = await runExport('acme', config);
    const victim = first.items.find((i) => i.ref.scheme === 'v1')!;
    const dest = createDestination(
      { _id: 'acme-bucket', tenantId: 'acme', type: 'local-folder', settings: { root: 'acme-bucket' }, secretRef: '' },
      { destRoot: env.destRoot },
    );
    const { Readable } = await import('node:stream');
    await dest.put(victim.destKey, Readable.from([Buffer.from('tampered')]));

    const puts = countingPuts();
    const second = await runExport('acme', config, env.deps(puts.overrides));
    expect(puts.keys).toEqual([victim.destKey, manifestKey(second.run)]);
    expect(second.items.find((i) => i.imageId === victim.imageId)).toMatchObject({ reused: false, attempts: 1 });
    expect((await readObject(victim.destKey)).equals(imageBytes('acme', victim.imageId))).toBe(true);
  });
});

describe('deliver', () => {
  it('works on config.concurrency items at a time', async () => {
    const concurrency = 3;
    let inFlight = 0;
    let maxInFlight = 0;
    let open = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const deps = env.deps(wrapDestinations((inner) => ({
      stat: (key) => inner.stat(key),
      async put(key: string, body: Readable) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Hold the first uploads until `concurrency` of them are running at once.
        if (inFlight === concurrency) { open = true; release(); }
        if (!open) await gate;
        try { return await inner.put(key, body); } finally { inFlight -= 1; }
      },
    })));
    const { run, items } = await runExport('acme', {
      ...CONFIG_B(), name: 'parallel', concurrency, destination: { connectionId: 'acme-bucket', prefix: 'parallel' },
    }, deps);
    expect(run.status).toBe('succeeded');
    expect(items.every((i) => i.status === 'delivered')).toBe(true);
    expect(maxInFlight).toBe(concurrency);
  });

  it('a run with nothing selected succeeds with an empty manifest', async () => {
    await WorkspaceModel.create({ _id: 'ws-empty', tenantId: 'acme', name: 'A workspace with no records' });
    const { run, items } = await runExport('acme', {
      ...CONFIG_B(), name: 'nothing', source: { workspaceIds: ['ws-empty'] }, destination: { connectionId: 'acme-bucket', prefix: 'nothing' },
    });
    expect(items).toEqual([]);
    expect(run.status).toBe('succeeded');
    expect(await readManifest(run)).toMatchObject({ counts: { delivered: 0, skipped: 0, failed: 0 }, delivered: [], skipped: [], failed: [] });
  });

  it('getProgress reports a planned run with no lease as stalled, with every item pending', async () => {
    await saveDefinition('acme', { ...CONFIG_A(), name: 'planned-only' });
    const run = await startRun('acme', 'planned-only', env.deps());
    // Plan under the lease, then give it up, as a runner that stopped after planning would.
    await acquireLease('acme', run._id, env.deps());
    await plan(run, env.deps());
    await releaseLease('acme', run._id, env.deps());
    const progress = await getProgress('acme', run._id, env.deps());
    expect(progress.status).toBe('delivering');
    expect(progress.stalled).toBe(true);
    expect(progress.counts).toEqual({ planned: 6, pending: 6, delivered: 0, skipped: 0, failed: 0, reused: 0 });

    // A live lease means someone is working on it; an expired one means stalled again.
    const expiresAt = new Date(env.clock.now().getTime() + 1000);
    await ExportRunModel.updateOne({ tenantId: 'acme', _id: run._id }, { $set: { lease: { owner: 'someone', expiresAt } } });
    expect((await getProgress('acme', run._id, env.deps())).stalled).toBe(false);
    env.clock.advance(1001);
    expect((await getProgress('acme', run._id, env.deps())).stalled).toBe(true);
  });
});
