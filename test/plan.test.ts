import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nextSeq } from '../src/models/counter.model';
import { ExportItemModel } from '../src/models/exportItem.model';
import { ExportRunModel } from '../src/models/exportRun.model';
import { InspectionRecordModel } from '../src/models/inspectionRecord.model';
import { getLatestDefinition, saveDefinition } from '../src/services/engine/exportDefinition.service';
import { acquireLease } from '../src/services/engine/lease.service';
import { plan } from '../src/services/engine/planner.service';
import { startRun } from '../src/services/engine/runner.service';
import type { ExportItem, ExportRun, InspectionRecord } from '../src/types';
import { NotFoundError, SimulatedCrash, ValidationError } from '../src/utils/errors';
import { noFaults, scriptedFaults } from '../src/utils/faultInjector';
import { WorkspaceModel } from '../src/models/workspace.model';
import { insertUncheckedDefinition, setupTestEnv, type TestEnv } from './helpers/testEnv';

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

async function runOf(tenantId: string, runId: string): Promise<ExportRun> {
  const run = await ExportRunModel.findOne({ tenantId, _id: runId }).lean<ExportRun>();
  if (!run) throw new Error(`run ${runId} not found`);
  return run;
}

async function itemsOf(tenantId: string, runId: string): Promise<ExportItem[]> {
  return ExportItemModel.find({ tenantId, runId }).sort({ destKey: 1 }).lean<ExportItem[]>();
}

/** The part of the ledger that must be identical between two plans of the same data. */
const ledger = (items: ExportItem[]) =>
  items.map((i) => ({ imageId: i.imageId, recordId: i.recordId, sessionId: i.sessionId, destKey: i.destKey, ref: i.ref, status: i.status }));

/** Saves a config under a new name for this test, and starts and plans a run of it. */
async function planNew(tenantId: string, config: Record<string, any>, deps = env.deps(), save = saveDefinition) {
  const definition = await save(tenantId, config);
  const run = await startRun(tenantId, definition.name, deps);
  // plan renews the lease at every page, so it must be held, as executeRun does.
  await acquireLease(tenantId, run._id, deps);
  await plan(run, deps);
  return { run: await runOf(tenantId, run._id), items: await itemsOf(tenantId, run._id) };
}

/** Inserts an extra acme record, the way new data arrives while exports run. */
async function insertRecord(overrides: Partial<InspectionRecord> & { _id: string }): Promise<InspectionRecord> {
  const seq = await nextSeq('acme');
  const n = String(seq).padStart(4, '0');
  const record: InspectionRecord = {
    tenantId: 'acme', workspaceId: 'ws-plant-1', sessionId: 'S-101', seq,
    inspectedAt: new Date('2026-11-03T00:00:00Z'), result: 'fail', defectType: 'dent',
    serialNumber: `SN-NEW-${n}`, metadata: {},
    images: [{ imageId: `img-new-${n}-ann`, kind: 'annotated', ext: 'jpg', ref: { scheme: 'v1', path: `2026/img-new-${n}-ann.jpg` } }],
    ...overrides,
  };
  await InspectionRecordModel.create(record);
  return record;
}

describe('export definitions', () => {
  it('saves a config as version 1, then version 2, and returns the latest', async () => {
    const v1 = await saveDefinition('acme', { ...CONFIG_A(), name: 'versions-test' });
    const v2 = await saveDefinition('acme', { ...CONFIG_A(), name: 'versions-test', concurrency: 2 });
    expect([v1.version, v2.version]).toEqual([1, 2]);
    expect(v1._id).not.toBe(v2._id);
    const latest = await getLatestDefinition('acme', 'versions-test');
    expect(latest.version).toBe(2);
    expect(latest.config.concurrency).toBe(2);
    expect(latest.tenantId).toBe('acme');
  });

  it('stores the parsed config, with defaults filled in', async () => {
    const saved = await saveDefinition('acme', { ...CONFIG_B(), name: 'defaults-test' });
    expect(saved.config.retry).toEqual({ maxAttempts: 3, baseDelayMs: 200 });
    expect(saved.config.concurrency).toBe(4);
    expect((await getLatestDefinition('acme', 'defaults-test')).config).toEqual(saved.config);
  });

  it('keeps an empty select object (no filter) when stored', async () => {
    const saved = await saveDefinition('acme', { ...CONFIG_B(), name: 'empty-select', select: {} });
    expect((await getLatestDefinition('acme', saved.name)).config.select).toEqual({});
  });

  it('rejects an invalid config with ValidationError and every error', async () => {
    const error = await saveDefinition('acme', sample('invalid-example.json')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).errors.map((e) => e.path)).toEqual(
      expect.arrayContaining(['source.workspaceIds', 'layout.keyTemplate', 'schedule']),
    );
  });

  it('gives each tenant its own versions, and hides other tenants\' definitions', async () => {
    await saveDefinition('acme', { ...CONFIG_A(), name: 'shared-name' });
    await saveDefinition('acme', { ...CONFIG_A(), name: 'shared-name' });
    const globex = await saveDefinition('globex', {
      ...CONFIG_A(), name: 'shared-name', source: { workspaceIds: ['ws-main'] }, destination: { connectionId: 'globex-bucket', prefix: '' },
    });
    expect(globex.version).toBe(1);
    await expect(getLatestDefinition('globex', 'versions-test')).rejects.toBeInstanceOf(NotFoundError);
    await expect(getLatestDefinition('acme', 'no-such-export')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('creates distinct versions when saved many times at once', async () => {
    const saved = await Promise.all(
      Array.from({ length: 8 }, () => saveDefinition('acme', { ...CONFIG_A(), name: 'parallel-saves' })),
    );
    expect(saved.map((d) => d.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe('startRun', () => {
  it('stores a copy of the config and the frozen line, and starts in planning', async () => {
    await saveDefinition('acme', CONFIG_A());
    const run = await startRun('acme', 'failed-annotated-by-session', env.deps());
    const definition = await getLatestDefinition('acme', 'failed-annotated-by-session');
    expect(run).toMatchObject({
      tenantId: 'acme',
      definitionName: 'failed-annotated-by-session',
      definitionVersion: definition.version,
      config: definition.config,
      status: 'planning',
      boundary: { maxSeq: 40 },
      planCursor: { lastSeq: 0, done: false },
      lease: null,
      pauseReason: null,
      lastError: null,
      finishedAt: null,
    });
    expect(run.createdAt).toEqual(env.clock.now());
    expect(await runOf('acme', run._id)).toEqual(run);
  });

  it('keeps its own config copy when a new version is saved later', async () => {
    await saveDefinition('acme', { ...CONFIG_A(), name: 'pinned' });
    const run = await startRun('acme', 'pinned', env.deps());
    await saveDefinition('acme', { ...CONFIG_A(), name: 'pinned', destination: { connectionId: 'acme-bucket', prefix: 'v2' } });
    expect((await runOf('acme', run._id)).config.destination.prefix).toBe('inspections');
    expect((await runOf('acme', run._id)).definitionVersion).toBe(1);
  });

  it('throws NotFoundError for an export the tenant does not have', async () => {
    await expect(startRun('globex', 'failed-annotated-by-session', env.deps())).rejects.toBeInstanceOf(NotFoundError);
  });

  it('uses 0 as the frozen line for a tenant with no records', async () => {
    // initech has no workspaces at all, so no config of it could pass validation.
    await insertUncheckedDefinition('initech', { ...CONFIG_A(), name: 'empty-tenant' });
    const run = await startRun('initech', 'empty-tenant', env.deps());
    expect(run.boundary).toEqual({ maxSeq: 0 });
    await acquireLease('initech', run._id, env.deps());
    await plan(run, env.deps());
    expect(await itemsOf('initech', run._id)).toEqual([]);
    expect((await runOf('initech', run._id)).status).toBe('delivering');
  });
});

describe('plan', () => {
  it('sample config A: the ledger holds exactly the six images and keys in appendix L', async () => {
    const { run, items } = await planNew('acme', CONFIG_A());
    expect(items.map((i) => [i.imageId, i.destKey])).toEqual([
      ['img-0004-ann', 'inspections/S-101/SN-1004_annotated_img-0004-ann.jpg'],
      ['img-0008-ann', 'inspections/S-101/SN-1008_annotated_img-0008-ann.jpg'],
      ['img-0012-ann', 'inspections/S-102/SN-1012_annotated_img-0012-ann.jpg'],
      ['img-0016-ann', 'inspections/S-102/SN-1016_annotated_img-0016-ann.jpg'],
      ['img-0020-ann', 'inspections/S-103/SN-1020_annotated_img-0020-ann.jpg'],
      ['img-0024-ann', 'inspections/S-103/SN-1024_annotated_img-0024-ann.jpg'],
    ]);
    for (const item of items) {
      expect(item).toMatchObject({
        tenantId: 'acme', runId: run._id, status: 'pending', attempts: 0,
        sha256: null, sizeBytes: null, reused: false, reason: null, lastError: null, deliveredAt: null,
      });
    }
    expect(items.find((i) => i.imageId === 'img-0004-ann')).toMatchObject({
      recordId: 'R-0004', sessionId: 'S-101', ref: { scheme: 'v1', path: '2026/img-0004-ann.jpg' },
    });
    expect(items.find((i) => i.imageId === 'img-0024-ann')?.ref.scheme).toBe('v2');
    expect(run.status).toBe('delivering');
    expect(run.planCursor).toEqual({ lastSeq: 24, done: true });
    expect(run.boundary).toEqual({ maxSeq: 40 });
  });

  it('sample config B: 40 raw images, all with different keys', async () => {
    const { items } = await planNew('acme', CONFIG_B());
    expect(items).toHaveLength(40);
    expect(new Set(items.map((i) => i.destKey)).size).toBe(40);
    expect(items.every((i) => i.imageId.endsWith('-raw'))).toBe(true);
    expect(items.map((i) => i.destKey)).toEqual(expect.arrayContaining([
      'raw-archive/S-101/pass/20261101_img-0001-raw.jpg',
      'raw-archive/S-102/fail/20261102_img-0016-raw.jpg',
    ]));
  });

  it('a record inserted after startRun is not planned; the next run gets it (fix.md test 7)', async () => {
    await saveDefinition('acme', { ...CONFIG_A(), name: 'late-arrival' });
    const run = await startRun('acme', 'late-arrival', env.deps());
    const late = await insertRecord({ _id: 'R-LATE-1' });
    try {
      expect(late.seq).toBeGreaterThan(run.boundary.maxSeq);
      await acquireLease('acme', run._id, env.deps());
      await plan(run, env.deps());
      const items = await itemsOf('acme', run._id);
      expect(items).toHaveLength(6);
      expect(items.map((i) => i.recordId)).not.toContain('R-LATE-1');

      const next = await startRun('acme', 'late-arrival', env.deps());
      expect(next.boundary.maxSeq).toBe(late.seq);
      await acquireLease('acme', next._id, env.deps());
      await plan(next, env.deps());
      expect((await itemsOf('acme', next._id)).map((i) => i.recordId)).toContain('R-LATE-1');
    } finally {
      await InspectionRecordModel.deleteOne({ tenantId: 'acme', _id: 'R-LATE-1' });
    }
  });

  it('planning the same run twice creates no duplicate items', async () => {
    const { run, items } = await planNew('acme', { ...CONFIG_B(), name: 'plan-twice' });
    const deps = env.deps();

    // A second call on a finished plan does nothing.
    await plan(run, deps);
    expect(await itemsOf('acme', run._id)).toEqual(items);

    // Rewind the position, as if every page were planned again after a crash.
    await ExportRunModel.updateOne(
      { tenantId: 'acme', _id: run._id },
      { $set: { status: 'planning', planCursor: { lastSeq: 0, done: false } } },
    );
    await plan(await runOf('acme', run._id), deps);
    const again = await itemsOf('acme', run._id);
    expect(again).toHaveLength(40);
    expect(again).toEqual(items); // same _ids, same fields: $setOnInsert changed nothing
    expect((await runOf('acme', run._id)).planCursor).toEqual({ lastSeq: 40, done: true });
  });

  it('planning a page again never resets an item that already has an outcome', async () => {
    const { run, items } = await planNew('acme', { ...CONFIG_B(), name: 'replan-after-delivery' });
    const done = items[0]!;
    const progress = {
      status: 'delivered', attempts: 1, sha256: 'a'.repeat(64), sizeBytes: 2048, deliveredAt: env.clock.now(),
    } as const;
    await ExportItemModel.updateOne({ tenantId: 'acme', _id: done._id }, { $set: progress });

    await ExportRunModel.updateOne(
      { tenantId: 'acme', _id: run._id },
      { $set: { status: 'planning', planCursor: { lastSeq: 0, done: false } } },
    );
    await plan(await runOf('acme', run._id), env.deps());

    const after = await ExportItemModel.findOne({ tenantId: 'acme', _id: done._id }).lean<ExportItem>();
    expect(after).toMatchObject(progress);
    expect(await ExportItemModel.countDocuments({ tenantId: 'acme', runId: run._id })).toBe(40);
  });

  it('a fault after the first page stops planning; planning again completes it with an identical ledger', async () => {
    const config = { ...CONFIG_B(), name: 'paged' };
    const reference = await planNew('acme', config, env.deps({ pageSize: 1000 }));

    const deps = env.deps({
      pageSize: 2,
      faults: scriptedFaults([{ point: 'plan.afterPage', error: () => new SimulatedCrash('process died after page 1') }]),
    });
    const run = await startRun('acme', 'paged', deps);
    await acquireLease('acme', run._id, deps);
    await expect(plan(run, deps)).rejects.toBeInstanceOf(SimulatedCrash);

    const stopped = await runOf('acme', run._id);
    expect(stopped.status).toBe('planning');
    expect(stopped.planCursor).toEqual({ lastSeq: 2, done: false });
    expect((await itemsOf('acme', run._id)).map((i) => i.imageId)).toEqual(['img-0001-raw', 'img-0002-raw']);

    await plan(stopped, env.deps({ pageSize: 2 }));
    const completed = await runOf('acme', run._id);
    expect(completed.status).toBe('delivering');
    expect(completed.planCursor.done).toBe(true);
    expect(ledger(await itemsOf('acme', run._id))).toEqual(ledger(reference.items));
  });

  it('reports each page to the fault injector with the run ID and page number', async () => {
    const seen: Array<{ runId?: string; page?: number }> = [];
    const deps = env.deps({ pageSize: 10, faults: { hit: async (point, info) => { if (point === 'plan.afterPage') seen.push(info); } } });
    const definition = await saveDefinition('acme', { ...CONFIG_B(), name: 'page-count' });
    const run = await startRun('acme', definition.name, deps);
    await acquireLease('acme', run._id, deps);
    await plan(run, deps);
    expect(seen).toEqual([1, 2, 3, 4].map((page) => ({ runId: run._id, page })));
  });

  it('two images that render to the same key fail the run, naming the key; nothing is uploaded', async () => {
    // "img-dup/1" and "img-dup_1" both clean to "img-dup_1", so the keys collide.
    await WorkspaceModel.create({ _id: 'ws-collide', tenantId: 'acme', name: 'Collisions' });
    const record = await insertRecord({
      _id: 'R-COLLIDE', workspaceId: 'ws-collide',
      images: [
        { imageId: 'img-dup/1', kind: 'raw', ext: 'jpg', ref: { scheme: 'v1', path: '2026/a.jpg' } },
        { imageId: 'img-dup_1', kind: 'raw', ext: 'jpg', ref: { scheme: 'v1', path: '2026/b.jpg' } },
      ],
    });
    try {
      const { run } = await planNew('acme', {
        ...CONFIG_B(), name: 'collide', source: { workspaceIds: ['ws-collide'] },
        layout: { keyTemplate: '{session.name}/{image.id}.{image.ext}' },
      });
      expect(run.status).toBe('failed');
      expect(run.lastError).toContain('raw-archive/S-101/img-dup_1.jpg');
      expect(run.lastError).toContain('img-dup/1');
      expect(run.lastError).toContain('img-dup_1');
      expect(run.finishedAt).toEqual(env.clock.now());
      expect(run.planCursor.done).toBe(false);
      expect(await readdir(env.destRoot)).toEqual([]);
      expect(record.seq).toBeGreaterThan(0);

      // Planning again leaves it failed and does nothing.
      await plan(run, env.deps());
      expect((await runOf('acme', run._id)).status).toBe('failed');
    } finally {
      await InspectionRecordModel.deleteOne({ tenantId: 'acme', _id: 'R-COLLIDE' });
      await WorkspaceModel.deleteOne({ tenantId: 'acme', _id: 'ws-collide' });
    }
  });

  it('filters by session and by date range (from inclusive, to exclusive)', async () => {
    const bySession = await planNew('acme', { ...CONFIG_B(), name: 'one-session', source: { workspaceIds: ['ws-plant-2'], sessionIds: ['S-201'] } });
    expect(bySession.items).toHaveLength(8);
    expect(bySession.items.every((i) => i.sessionId === 'S-201')).toBe(true);

    // seq n was inspected at 08:00 + n hours, so this window holds seq 4, 5, 6 and 7.
    const byDate = await planNew('acme', {
      ...CONFIG_B(), name: 'four-hours',
      source: { workspaceIds: ['ws-plant-1'], inspectedFrom: '2026-11-01T12:00:00Z', inspectedTo: '2026-11-01T16:00:00Z' },
    });
    expect(byDate.items.map((i) => i.recordId).sort()).toEqual(['R-0004', 'R-0005', 'R-0006', 'R-0007']);
  });

  it('planning for tenant acme creates no item from tenant globex', async () => {
    // validateConfig refuses ws-main for acme; this shows planning is fenced even if such a config got in.
    const { items } = await planNew(
      'acme', { ...CONFIG_B(), name: 'acme-only', source: { workspaceIds: ['ws-plant-1', 'ws-plant-2', 'ws-main'] } },
      env.deps(), insertUncheckedDefinition,
    );
    expect(items).toHaveLength(40);
    expect(items.every((i) => i.tenantId === 'acme' && i.recordId.startsWith('R-') && !i.imageId.startsWith('g-'))).toBe(true);
  });

  it('a globex config that names an acme workspace plans nothing', async () => {
    const { run, items } = await planNew(
      'globex', { ...CONFIG_B(), name: 'sneaky', source: { workspaceIds: ['ws-plant-1'] } }, env.deps(), insertUncheckedDefinition,
    );
    expect(items).toEqual([]);
    expect(run.boundary).toEqual({ maxSeq: 20 });

    const own = await planNew('globex', {
      ...CONFIG_B(), name: 'own', source: { workspaceIds: ['ws-main'] }, destination: { connectionId: 'globex-bucket', prefix: 'raw-archive' },
    });
    expect(own.items).toHaveLength(20);
    expect(own.items.every((i) => i.tenantId === 'globex' && i.imageId.startsWith('g-img-'))).toBe(true);
  });
});

describe('fault injector', () => {
  it('noFaults never throws', async () => {
    await expect(noFaults.hit('deliver.afterUpload', { imageId: 'x' })).resolves.toBeUndefined();
  });

  it('a rule throws on its first `times` matching hits, then lets hits pass', async () => {
    const faults = scriptedFaults([
      { point: 'source.open', match: (i) => i.imageId === 'img-0012-ann', times: 2, error: () => new Error('flaky') },
    ]);
    await expect(faults.hit('source.open', { imageId: 'img-0004-ann' })).resolves.toBeUndefined();
    await expect(faults.hit('destination.put', { imageId: 'img-0012-ann' })).resolves.toBeUndefined();
    await expect(faults.hit('source.open', { imageId: 'img-0012-ann' })).rejects.toThrow('flaky');
    await expect(faults.hit('source.open', { imageId: 'img-0012-ann' })).rejects.toThrow('flaky');
    await expect(faults.hit('source.open', { imageId: 'img-0012-ann' })).resolves.toBeUndefined();
  });

  it('defaults to one hit, and allows Infinity', async () => {
    const faults = scriptedFaults([
      { point: 'plan.afterPage', error: () => new Error('once') },
      { point: 'destination.put', times: Infinity, error: () => new Error('always') },
    ]);
    await expect(faults.hit('plan.afterPage', {})).rejects.toThrow('once');
    await expect(faults.hit('plan.afterPage', {})).resolves.toBeUndefined();
    for (let i = 0; i < 50; i++) await expect(faults.hit('destination.put', {})).rejects.toThrow('always');
  });
});
