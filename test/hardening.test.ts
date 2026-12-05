import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { ConnectionModel } from '../src/models/connection.model';
import { nextSeq } from '../src/models/counter.model';
import { ExportItemModel } from '../src/models/exportItem.model';
import { ExportRunModel } from '../src/models/exportRun.model';
import { InspectionRecordModel } from '../src/models/inspectionRecord.model';
import { SessionModel } from '../src/models/session.model';
import { WorkspaceModel } from '../src/models/workspace.model';
import type { EngineDeps } from '../src/services/engine/engineDeps.service';
import { saveDefinition } from '../src/services/engine/exportDefinition.service';
import { manifestKey } from '../src/services/engine/finalizer.service';
import { acquireLease } from '../src/services/engine/lease.service';
import { sourceFilter } from '../src/services/engine/planner.service';
import { getProgress, itemsPageQuery, statusCountsPipeline } from '../src/services/engine/progress.service';
import { executeRun, startRun } from '../src/services/engine/runner.service';
import { storagePathFor } from '../src/services/seed.service';
import { mapStreamErrors } from '../src/services/storage/localFile.service';
import type { ExportItem, ExportRun, ImageEntry, ImageKind, InspectionRecord } from '../src/types';
import { createBackgroundTasks, type BackgroundTasks } from '../src/utils/backgroundTasks';
import { DestinationUnavailableError, ImageUnavailableError } from '../src/utils/errors';
import { scriptedFaults } from '../src/utils/faultInjector';
import { validateTemplate } from '../src/utils/keyTemplate';
import { parseConfig } from '../src/validators/exportConfig.validator';
import { setupTestEnv, TEST_LEASE_MS, type TestEnv } from './helpers/testEnv';

/**
 * Regression tests for problems found in review. Each test builds its own
 * workspace, session and records, so its run sees nothing else.
 */

let env: TestEnv;
const isRoot = process.getuid?.() === 0; // root ignores file permissions

beforeAll(async () => {
  env = await setupTestEnv();
  await env.seed();
});

afterAll(async () => {
  await env.cleanup();
});

const bucket = (root = 'acme-bucket') => path.join(env.destRoot, root);
const readManifest = async (run: ExportRun, root?: string) =>
  JSON.parse(await readFile(path.join(bucket(root), manifestKey(run)), 'utf8')) as Record<string, any>;
const itemsOf = (runId: string) =>
  ExportItemModel.find({ tenantId: 'acme', runId }).sort({ destKey: 1 }).lean<ExportItem[]>();
const runOf = async (runId: string) => (await ExportRunModel.findOne({ tenantId: 'acme', _id: runId }).lean<ExportRun>())!;

let counter = 0;

/** A fresh workspace with one session. */
async function newWorkspace(): Promise<{ workspaceId: string; sessionId: string }> {
  counter += 1;
  const workspaceId = `ws-h-${counter}`;
  const sessionId = `H-${counter}`;
  await WorkspaceModel.create({ _id: workspaceId, tenantId: 'acme', name: workspaceId });
  await SessionModel.create({
    _id: sessionId, tenantId: 'acme', workspaceId, name: sessionId, startedAt: new Date('2026-11-05T00:00:00Z'),
  });
  return { workspaceId, sessionId };
}

const bytesOf = (recordId: string, imageId: string) => Buffer.from(`image ${imageId} of record ${recordId}\n`.repeat(8));

/** Inserts a record with v1 images, and writes the image files. */
async function addRecord(
  ws: { workspaceId: string; sessionId: string },
  opts: { id: string; serialNumber?: string; sessionId?: string; images?: Array<{ imageId: string; kind?: ImageKind }> },
): Promise<InspectionRecord> {
  const images: ImageEntry[] = (opts.images ?? [{ imageId: `${opts.id}-img` }]).map((image) => ({
    imageId: image.imageId, kind: image.kind ?? 'raw', ext: 'jpg',
    ref: { scheme: 'v1', path: `hardening/${opts.id}/${image.imageId}-${image.kind ?? 'raw'}.jpg` },
  }));
  for (const image of images) {
    const file = storagePathFor(env.storageRoot, 'acme', image.ref);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytesOf(opts.id, image.imageId));
  }
  const record: InspectionRecord = {
    _id: opts.id, tenantId: 'acme', workspaceId: ws.workspaceId, sessionId: opts.sessionId ?? ws.sessionId,
    seq: await nextSeq('acme'), inspectedAt: new Date('2026-11-05T10:00:00Z'), result: 'pass', defectType: null,
    serialNumber: opts.serialNumber ?? `SN-${opts.id}`, metadata: {}, images,
  };
  await InspectionRecordModel.create(record);
  return record;
}

function config(name: string, workspaceId: string, extra: Record<string, any> = {}): Record<string, any> {
  return {
    name,
    source: { workspaceIds: [workspaceId] },
    select: {},
    layout: { keyTemplate: '{record.id}/{image.id}.{image.ext}' },
    destination: { connectionId: 'acme-bucket', prefix: name },
    ...extra,
  };
}

/** Saves a config, starts a run of it and executes it once. */
async function runOnce(cfg: Record<string, any>, deps: EngineDeps = env.deps()) {
  await saveDefinition('acme', cfg);
  const started = await startRun('acme', cfg.name as string, deps);
  const run = await executeRun('acme', started._id, deps);
  return { run, items: await itemsOf(run._id) };
}

function makeApp(overrides: Partial<EngineDeps> = {}): { app: express.Express; background: BackgroundTasks } {
  const deps = env.deps(overrides);
  const background = createBackgroundTasks(deps.log);
  return { app: createApp({ deps, background, corsOrigin: 'http://localhost:5173' }), background };
}
const api = '/api/tenants/acme';

describe('finding 1: a "." folder in a template or prefix', () => {
  it('validateTemplate refuses a segment that is exactly "."', () => {
    expect(validateTemplate('./{image.id}.jpg')).not.toEqual([]);
    expect(validateTemplate('a/./{image.id}.jpg')).not.toEqual([]);
    expect(validateTemplate('{session.name}/.')).not.toEqual([]);
    // A name that merely starts with a dot is fine.
    expect(validateTemplate('.hidden/{image.id}.jpg')).toEqual([]);
    expect(validateTemplate('{record.id}/{image.id}.{image.ext}')).toEqual([]);
  });

  it('the prefix refuses a "." segment too', async () => {
    const ws = await newWorkspace();
    for (const prefix of ['.', 'a/./b', './a']) {
      const result = parseConfig({ ...config('dot-prefix', ws.workspaceId), destination: { connectionId: 'acme-bucket', prefix } });
      expect(result.ok, `prefix ${JSON.stringify(prefix)}`).toBe(false);
    }
    expect(parseConfig(config('ok-prefix', ws.workspaceId)).ok).toBe(true);
  });
});

describe('finding 2: a source stream that fails before it is read', () => {
  it('does not crash the process; the reader receives ImageUnavailableError', async () => {
    const source = new Readable({
      read() { this.destroy(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' })); },
    });
    const out = mapStreamErrors(source);
    // Let the failure happen while nobody is reading yet, as during put()'s mkdir.
    for (let tick = 0; tick < 5; tick++) await new Promise((resolve) => setImmediate(resolve));

    const drain = async () => { for await (const chunk of out) void chunk; };
    await expect(drain()).rejects.toBeInstanceOf(ImageUnavailableError);
  });
});

describe('finding 3: a record or image the engine cannot process', () => {
  it('a record naming a session that does not exist fails the run with the reason', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-ORPHAN', sessionId: 'S-GONE' });
    const { run, items } = await runOnce(config('orphan-session', ws.workspaceId));
    expect(run.status).toBe('failed');
    expect(run.lastError).toContain('R-ORPHAN');
    expect(run.lastError).toContain('S-GONE');
    expect(run.lease).toBeNull();
    expect(items).toEqual([]);
  });

  it('a record stored without an images list is planned as having no images', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-WITH' });
    await InspectionRecordModel.collection.insertOne({
      _id: 'R-BARE', tenantId: 'acme', workspaceId: ws.workspaceId, sessionId: ws.sessionId, seq: await nextSeq('acme'),
      inspectedAt: new Date('2026-11-05T10:00:00Z'), result: 'pass', defectType: null, serialNumber: 'SN-BARE', metadata: {},
    } as never);
    const { run, items } = await runOnce(config('bare-record', ws.workspaceId));
    expect(run.status).toBe('succeeded');
    expect(items.map((i) => i.recordId)).toEqual(['R-WITH']);
  });

  it('an image reference in an unknown format is skipped; the other images are delivered', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-GOOD' });
    await InspectionRecordModel.collection.insertOne({
      _id: 'R-V9', tenantId: 'acme', workspaceId: ws.workspaceId, sessionId: ws.sessionId, seq: await nextSeq('acme'),
      inspectedAt: new Date('2026-11-05T10:00:00Z'), result: 'pass', defectType: null, serialNumber: 'SN-V9', metadata: {},
      images: [{ imageId: 'R-V9-img', kind: 'raw', ext: 'jpg', ref: { scheme: 'v9', locator: 'somewhere' } }],
    } as never);
    const { run, items } = await runOnce(config('unknown-scheme', ws.workspaceId));
    expect(run.status).toBe('completed_with_errors');
    expect(run.lease).toBeNull();
    expect(items.find((i) => i.recordId === 'R-V9')).toMatchObject({ status: 'skipped', reason: 'unsupported_reference' });
    expect(items.find((i) => i.recordId === 'R-GOOD')).toMatchObject({ status: 'delivered' });
    expect((await readManifest(run)).skipped).toEqual([{ imageId: 'R-V9-img', recordId: 'R-V9', reason: 'unsupported_reference' }]);
  });

  it('an unexpected error on one image fails that image only, and keeps its details out of the ledger', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-A' });
    await addRecord(ws, { id: 'R-B' });
    const before = env.logs.length;
    const deps = env.deps({
      faults: scriptedFaults([{
        point: 'source.open', times: Infinity, match: (i) => i.imageId === 'R-A-img',
        error: () => new TypeError('secret internal detail'),
      }]),
    });
    const { run, items } = await runOnce(config('one-bad-item', ws.workspaceId), deps);
    expect(run.status).toBe('completed_with_errors');
    const bad = items.find((i) => i.recordId === 'R-A')!;
    expect(bad.status).toBe('failed');
    expect(bad.lastError).not.toContain('secret internal detail');
    expect(items.find((i) => i.recordId === 'R-B')).toMatchObject({ status: 'delivered' });
    // The server log keeps the real cause.
    expect(JSON.stringify(env.logs.slice(before))).toContain('secret internal detail');
  });

  it('an unexpected error while planning is recorded on the run and the lease is released', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-P1' });
    await saveDefinition('acme', config('plan-breaks', ws.workspaceId));
    const breaking = env.deps({
      faults: scriptedFaults([{ point: 'plan.afterPage', error: () => new Error('database went away: secret-host:27017') }]),
    });
    const started = await startRun('acme', 'plan-breaks', breaking);
    await expect(executeRun('acme', started._id, breaking)).rejects.toThrow('database went away');

    const stored = await runOf(started._id);
    expect(stored.status).toBe('planning');
    expect(stored.lease).toBeNull();
    expect(stored.lastError).toEqual(expect.any(String));
    expect(stored.lastError).not.toContain('secret-host');
    expect((await getProgress('acme', started._id, env.deps())).stalled).toBe(true);

    // Resumable at once, and a clean finish clears the old error.
    const done = await executeRun('acme', started._id, env.deps({ runnerId: 'second-runner' }));
    expect(done.status).toBe('succeeded');
    expect(done.lastError).toBeNull();
  });
});

describe('finding 4: a key the destination cannot store', () => {
  it('a segment longer than the file system allows skips that image; the run is not paused', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-LONG', serialNumber: 'L'.repeat(300) });
    await addRecord(ws, { id: 'R-SHORT', serialNumber: 'SN-SHORT' });
    const { run, items } = await runOnce(config('long-key', ws.workspaceId, {
      layout: { keyTemplate: '{record.serialNumber}/{image.id}.{image.ext}' },
    }));
    expect(run.status).toBe('completed_with_errors');
    expect(run.pauseReason).toBeNull();
    expect(items.find((i) => i.recordId === 'R-LONG')).toMatchObject({ status: 'skipped', reason: 'key_rejected' });
    expect(items.find((i) => i.recordId === 'R-SHORT')).toMatchObject({ status: 'delivered' });
    expect((await readManifest(run)).counts).toEqual({ delivered: 1, skipped: 1, failed: 0 });
  });

  it('a file name of 240 characters is stored: the temporary name does not add to it', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-240', serialNumber: 'N'.repeat(240) });
    const { run, items } = await runOnce(config('long-file-name', ws.workspaceId, {
      layout: { keyTemplate: '{record.serialNumber}_{image.id}' },
    }));
    expect(run.status).toBe('succeeded');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: 'delivered' });
  });
});

describe('finding 5: two images with the same image ID', () => {
  it('in two records, both are exported when their keys differ', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'DUP-A', images: [{ imageId: 'dup-img' }] });
    await addRecord(ws, { id: 'DUP-B', images: [{ imageId: 'dup-img' }] });
    const { run, items } = await runOnce(config('dup-across-records', ws.workspaceId));
    expect(run.status).toBe('succeeded');
    expect(items.map((i) => [i.recordId, i.imageId, i.status])).toEqual([
      ['DUP-A', 'dup-img', 'delivered'],
      ['DUP-B', 'dup-img', 'delivered'],
    ]);
    const manifest = await readManifest(run);
    expect(manifest.counts.delivered).toBe(2);
    for (const recordId of ['DUP-A', 'DUP-B']) {
      const stored = await readFile(path.join(bucket(), `dup-across-records/${recordId}/dup-img.jpg`));
      expect(stored.equals(bytesOf(recordId, 'dup-img'))).toBe(true);
    }
  });

  it('in two records whose keys collide, the run fails while planning and nothing is uploaded', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'COL-A', images: [{ imageId: 'same-img' }] });
    await addRecord(ws, { id: 'COL-B', images: [{ imageId: 'same-img' }] });
    const { run } = await runOnce(config('dup-colliding', ws.workspaceId, {
      layout: { keyTemplate: '{image.id}.{image.ext}' },
    }));
    expect(run.status).toBe('failed');
    expect(run.lastError).toContain('same key');
    await expect(readFile(path.join(bucket(), 'dup-colliding/same-img.jpg'))).rejects.toThrow();
  });

  it('twice in one record, the run fails while planning and names the record', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'TWICE', images: [{ imageId: 'twin', kind: 'raw' }, { imageId: 'twin', kind: 'annotated' }] });
    const { run } = await runOnce(config('dup-in-record', ws.workspaceId, {
      layout: { keyTemplate: '{record.id}/{image.kind}_{image.id}.{image.ext}' },
    }));
    expect(run.status).toBe('failed');
    expect(run.lastError).toContain('TWICE');
    expect(run.lastError).toContain('twin');
  });
});

describe('finding 6: a short destination failure', () => {
  it('three uploads failing at the same moment are retried after a delay; the run is not paused', async () => {
    const ws = await newWorkspace();
    for (let i = 1; i <= 8; i++) await addRecord(ws, { id: `BLIP-${i}` });
    const before = env.sleeps.length;
    // Three different images each fail on their first upload, whatever order the four workers run in.
    const deps = env.deps({
      faults: scriptedFaults(['BLIP-1-img', 'BLIP-2-img', 'BLIP-3-img'].map((imageId) => ({
        point: 'destination.put' as const, times: 1, match: (info: { imageId?: string }) => info.imageId === imageId,
        error: () => new DestinationUnavailableError('connection reset'),
      }))),
    });
    const { run, items } = await runOnce(config('destination-blip', ws.workspaceId, { concurrency: 4 }), deps);
    expect(run.status).toBe('succeeded');
    expect(items.every((i) => i.status === 'delivered' && i.attempts === 1)).toBe(true);
    // Each of the three waited once before trying again (200 ms base, jitter 0.75).
    expect(env.sleeps.slice(before)).toEqual([150, 150, 150]);
  });
});

describe('finding 7: a retry delay longer than the lease', () => {
  it('the lease stays live while the runner waits, so nobody else can take the run', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-SLOW' });
    await saveDefinition('acme', config('long-backoff', ws.workspaceId, { concurrency: 1, retry: { maxAttempts: 3, baseDelayMs: 4000 } }));

    const seen: Array<{ stalled: boolean; thief: string }> = [];
    let runId = '';
    const deps = env.deps({
      // Waiting really moves the clock here, as it would in production.
      sleep: async (ms) => {
        env.clock.advance(ms);
        const { stalled } = await getProgress('acme', runId, env.deps());
        const thief = await acquireLease('acme', runId, env.deps({ runnerId: 'thief' })).then(() => 'took the run', (e: Error) => e.name);
        seen.push({ stalled, thief });
      },
      faults: scriptedFaults([{ point: 'source.open', times: 2, error: () => new ImageUnavailableError('storage timed out') }]),
    });
    const started = await startRun('acme', 'long-backoff', deps);
    runId = started._id;
    const run = await executeRun('acme', runId, deps);

    expect(run.status).toBe('succeeded');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => !s.stalled && s.thief === 'LeaseHeldError')).toBe(true);
    // 4000 * 0.75 and 8000 * 0.75 were waited in full, in slices shorter than the lease.
    expect(seen.length).toBeGreaterThan(Math.floor(9000 / TEST_LEASE_MS));
  });
});

describe('finding 8: server folders must not reach the tenant', () => {
  it.skipIf(isRoot)('an unreadable source image: the ledger and the manifest name no server path', async () => {
    const ws = await newWorkspace();
    const record = await addRecord(ws, { id: 'R-LOCKED' });
    const file = storagePathFor(env.storageRoot, 'acme', record.images[0]!.ref);
    await chmod(file, 0o000);
    try {
      const { run, items } = await runOnce(config('locked-image', ws.workspaceId));
      expect(run.status).toBe('completed_with_errors');
      expect(items[0]).toMatchObject({ status: 'failed' });
      expect(items[0]!.lastError).toContain('EACCES');
      expect(items[0]!.lastError).not.toContain(env.storageRoot);
      const manifest = await readFile(path.join(bucket(), manifestKey(run)), 'utf8');
      expect(manifest).not.toContain(env.storageRoot);
    } finally {
      await chmod(file, 0o644);
    }
  });

  it.skipIf(isRoot)('a destination that refuses writes: the pause reason names no server path', async () => {
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-RO' });
    await ConnectionModel.create({
      _id: 'ro-bucket', tenantId: 'acme', type: 'local-folder', settings: { root: 'ro-bucket' }, secretRef: 'vault://acme/ro',
    });
    await mkdir(bucket('ro-bucket'), { recursive: true });
    await chmod(bucket('ro-bucket'), 0o555);
    try {
      const { run } = await runOnce(config('read-only-bucket', ws.workspaceId, {
        destination: { connectionId: 'ro-bucket', prefix: 'read-only-bucket' },
      }));
      expect(run.status).toBe('paused');
      expect(run.pauseReason).toContain('EACCES');
      expect(run.pauseReason).not.toContain(env.destRoot);
    } finally {
      await chmod(bucket('ro-bucket'), 0o755);
    }
  });
});

/** Every value stored under `key`, anywhere inside an explain result. */
function valuesOf(explained: unknown, key: string, found: unknown[] = []): unknown[] {
  if (explained && typeof explained === 'object') {
    for (const [k, v] of Object.entries(explained as Record<string, unknown>)) {
      if (k === key) found.push(v);
      valuesOf(v, key, found);
    }
  }
  return found;
}

describe('findings 10 and 11: the status queries stay on an index', () => {
  const runs = ['explain-run-a', 'explain-run-b', 'explain-run-c'];

  beforeAll(async () => {
    const docs = runs.flatMap((runId) => Array.from({ length: 300 }, (_, i) => ({
      _id: randomUUID(), tenantId: 'acme', runId, recordId: `R-${i}`, sessionId: 'S', imageId: `img-${i}`,
      ref: { scheme: 'v1', path: `p/${i}.jpg` }, destKey: `k/${i}.jpg`, status: i % 5 === 0 ? 'pending' : 'delivered',
      attempts: 1, sha256: null, sizeBytes: null, reused: i % 7 === 0, reason: null, lastError: null, deliveredAt: null,
    })));
    await ExportItemModel.insertMany(docs);
  });

  it('counting a run\'s items per status reads the index only, not one item document', async () => {
    const explained = await ExportItemModel.aggregate(statusCountsPipeline('acme', ['explain-run-b'])).explain('executionStats');
    expect(valuesOf(explained, 'totalDocsExamined')).toEqual([0]);
    expect(valuesOf(explained, 'totalKeysExamined')).toEqual([300]);
    // And the counts are right.
    const rows = await ExportItemModel.aggregate<{ _id: { status: string }; n: number; reused: number }>(statusCountsPipeline('acme', ['explain-run-b']));
    expect(Object.fromEntries(rows.map((r) => [r._id.status, [r.n, r.reused]]))).toEqual({ pending: [60, 9], delivered: [240, 34] });
  });

  it('one page of a run\'s items examines only the documents it returns', async () => {
    for (const opts of [{}, { status: 'delivered' as const }]) {
      const explained = await itemsPageQuery('acme', 'explain-run-b', opts, 51).explain('executionStats');
      expect(valuesOf(explained, 'nReturned')[0]).toBe(51);
      expect(valuesOf(explained, 'totalDocsExamined')).toEqual([51]);
      // The plan MongoDB chose needs no sort step: the index gives the order.
      const winningPlan = (explained as unknown as { queryPlanner: { winningPlan: unknown } }).queryPlanner.winningPlan;
      expect(valuesOf(winningPlan, 'stage')).not.toContain('SORT');
    }
  });
});

describe('finding 12: the preview script and the planner select the same records', () => {
  it('sourceFilter covers workspaces, sessions and the half-open date window', () => {
    expect(sourceFilter('acme', {
      workspaceIds: ['ws-plant-1'], sessionIds: ['S-101'],
      inspectedFrom: '2026-11-01T00:00:00Z', inspectedTo: '2026-11-02T00:00:00Z',
    })).toEqual({
      tenantId: 'acme',
      workspaceId: { $in: ['ws-plant-1'] },
      sessionId: { $in: ['S-101'] },
      inspectedAt: { $gte: new Date('2026-11-01T00:00:00Z'), $lt: new Date('2026-11-02T00:00:00Z') },
    });
    expect(sourceFilter('acme', { workspaceIds: ['ws-plant-1'] })).toEqual({ tenantId: 'acme', workspaceId: { $in: ['ws-plant-1'] } });
  });
});

describe('finding 13: HTTP errors that are not about the body', () => {
  it('a malformed URL answers 400 without blaming the body', async () => {
    const { app } = makeApp();
    const res = await request(app).get(`${api}/runs/%E0%A4%A`).expect(400);
    expect(res.body.error.code).toBe('bad_request');
    expect(res.body.error.message).not.toContain('body');
  });

  it('a body over the size limit answers 413', async () => {
    const { app } = makeApp();
    const res = await request(app).post(`${api}/exports`).send({ name: 'x', padding: 'p'.repeat(1_100_000) }).expect(413);
    expect(res.body.error.code).toBe('payload_too_large');
  });

  it('a body in an encoding the API cannot decode answers 415 and saves nothing', async () => {
    const { app } = makeApp();
    const res = await request(app)
      .post(`${api}/exports`)
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'x-unknown')
      .send(JSON.stringify(config('encoded-export', 'ws-plant-1')))
      .expect(415);
    expect(res.body.error).toEqual({
      code: 'unsupported_media_type',
      message: 'the request body uses an encoding that is not supported',
      details: [],
    });
    const list = await request(app).get(`${api}/exports`).expect(200);
    expect(list.body.exports.map((e: { name: string }) => e.name)).not.toContain('encoded-export');
  });
});

describe('finding 14: resuming a run that cannot be resumed', () => {
  it('answers 409 not_resumable for a failed, a succeeded and an only-skipped run, and leaves the lease free', async () => {
    const { app } = makeApp();

    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-DONE' });
    const succeeded = (await runOnce(config('resume-succeeded', ws.workspaceId))).run;
    expect(succeeded.status).toBe('succeeded');

    const gone = await addRecord(ws, { id: 'R-MISSING' });
    await rm(storagePathFor(env.storageRoot, 'acme', gone.images[0]!.ref));
    const onlySkipped = (await runOnce(config('resume-only-skipped', ws.workspaceId))).run;
    expect(onlySkipped.status).toBe('completed_with_errors');
    const failed = (await runOnce(config('resume-failed', ws.workspaceId, { onMissingImage: 'fail' }))).run;
    expect(failed.status).toBe('failed');

    for (const run of [succeeded, onlySkipped, failed]) {
      const res = await request(app).post(`${api}/runs/${run._id}/resume`);
      expect(res.status, run.status).toBe(409);
      expect(res.body.error.code).toBe('not_resumable');
      expect(res.body.error.message).toContain(run.status);
      const after = await runOf(run._id);
      expect(after.status).toBe(run.status);
      expect(after.lease).toBeNull();
    }
  });
});

describe('finding 15: internal details in API answers', () => {
  it('items carry no storage reference and no tenant ID', async () => {
    const { app } = makeApp();
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-PUBLIC' });
    const { run } = await runOnce(config('public-items', ws.workspaceId));
    const res = await request(app).get(`${api}/runs/${run._id}/items`).expect(200);
    expect(res.body.items).toHaveLength(1);
    const item = res.body.items[0] as Record<string, unknown>;
    expect(item).not.toHaveProperty('ref');
    expect(item).not.toHaveProperty('tenantId');
    expect(item).toMatchObject({ recordId: 'R-PUBLIC', imageId: 'R-PUBLIC-img', status: 'delivered', destKey: 'public-items/R-PUBLIC/R-PUBLIC-img.jpg' });
    expect(typeof item._id).toBe('string');
  });

  it('a 409 for a held lease does not name the runner that holds it', async () => {
    const { app } = makeApp();
    const ws = await newWorkspace();
    await addRecord(ws, { id: 'R-HELD' });
    await saveDefinition('acme', config('held-run', ws.workspaceId));
    const run = await startRun('acme', 'held-run', env.deps());
    await acquireLease('acme', run._id, env.deps({ runnerId: 'worker-host-17:4242:abcd' }));
    const res = await request(app).post(`${api}/runs/${run._id}/resume`).expect(409);
    expect(res.body.error.code).toBe('lease_held');
    expect(res.body.error.message).not.toContain('worker-host-17');
    expect(res.body.error.message).toContain(new Date(env.clock.now().getTime() + TEST_LEASE_MS).toISOString());
  });
});
