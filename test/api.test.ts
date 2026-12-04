import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { createDestination } from '../src/services/destinations/destinationRegistry.service';
import type { EngineDeps } from '../src/services/engine/engineDeps.service';
import { saveDefinition } from '../src/services/engine/exportDefinition.service';
import { executeRun, startRun } from '../src/services/engine/runner.service';
import type { Connection, RunProgress } from '../src/types';
import { createBackgroundTasks, type BackgroundTasks } from '../src/utils/backgroundTasks';
import { DestinationUnavailableError, ImageUnavailableError, SimulatedCrash } from '../src/utils/errors';
import { scriptedFaults } from '../src/utils/faultInjector';
import { setupTestEnv, TEST_LEASE_MS, type TestEnv } from './helpers/testEnv';

const SAMPLES = path.resolve(import.meta.dirname, '../sample/configs');
const sample = (file: string): Record<string, any> =>
  JSON.parse(readFileSync(path.join(SAMPLES, file), 'utf8')) as Record<string, any>;
const CONFIG_A = () => sample('failed-annotated-by-session.json');
const CONFIG_B = () => sample('all-raw-by-result.json');
const ORIGIN = 'http://localhost:5173';
const FINAL = ['succeeded', 'completed_with_errors', 'failed', 'paused'];

let env: TestEnv;

beforeAll(async () => {
  env = await setupTestEnv();
  await env.seed();
});

afterAll(async () => {
  await env.cleanup();
});

/** An app over the test environment, with its own background tasks to wait on. */
function makeApp(overrides: Partial<EngineDeps> = {}): { app: express.Express; background: BackgroundTasks } {
  const deps = env.deps(overrides);
  const background = createBackgroundTasks(deps.log);
  return { app: createApp({ deps, background, corsOrigin: ORIGIN }), background };
}

const api = (tenantId: string) => `/api/tenants/${tenantId}`;

/**
 * Polls the status route until the run is final. Between polls it waits for the
 * background work to settle instead of sleeping, so no real time passes.
 */
async function pollUntilFinal(app: express.Express, background: BackgroundTasks, tenantId: string, runId: string): Promise<RunProgress> {
  for (let poll = 0; poll < 10; poll++) {
    const res = await request(app).get(`${api(tenantId)}/runs/${runId}`).expect(200);
    if (FINAL.includes(res.body.status as string)) return res.body as RunProgress;
    await background.idle();
  }
  throw new Error(`run ${runId} did not finish`);
}

async function filesUnder(prefix: string): Promise<string[]> {
  const bucket = path.join(env.destRoot, 'acme-bucket');
  const entries = await readdir(path.join(bucket, prefix), { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(bucket, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();
}

describe('save, start, observe', () => {
  let app: express.Express;
  let background: BackgroundTasks;
  let runId: string;
  beforeAll(() => { ({ app, background } = makeApp()); });

  it('saves a config: 201 with name and version', async () => {
    const res = await request(app).post(`${api('acme')}/exports`).send(CONFIG_A()).expect(201);
    expect(res.body).toEqual({ name: 'failed-annotated-by-session', version: 1 });
  });

  it('starts a run: 202 with its ID, before the work is done', async () => {
    const res = await request(app).post(`${api('acme')}/exports/failed-annotated-by-session/runs`).expect(202);
    expect(res.body).toEqual({ runId: expect.any(String) });
    runId = res.body.runId as string;
    expect(background.size).toBe(1);
  });

  it('the status route reports the run until it is final, and the files are at the destination', async () => {
    const progress = await pollUntilFinal(app, background, 'acme', runId);
    expect(progress).toMatchObject({
      runId, status: 'completed_with_errors', stalled: false,
      definitionName: 'failed-annotated-by-session', definitionVersion: 1, boundary: { maxSeq: 40 },
      counts: { planned: 6, pending: 0, delivered: 5, skipped: 1, failed: 0, reused: 0 },
      pauseReason: null, lastError: null,
    });
    expect(typeof progress.createdAt).toBe('string'); // dates travel as ISO strings
    expect(await filesUnder('inspections')).toEqual([
      'inspections/S-101/SN-1004_annotated_img-0004-ann.jpg',
      'inspections/S-102/SN-1012_annotated_img-0012-ann.jpg',
      'inspections/S-102/SN-1016_annotated_img-0016-ann.jpg',
      'inspections/S-103/SN-1020_annotated_img-0020-ann.jpg',
      'inspections/S-103/SN-1024_annotated_img-0024-ann.jpg',
      `inspections/_manifests/${runId}.json`,
    ]);
  });

  it('lists the run\'s items, filtered by status and paged', async () => {
    const skipped = await request(app).get(`${api('acme')}/runs/${runId}/items?status=skipped`).expect(200);
    expect(skipped.body.items.map((i: { imageId: string; reason: string }) => [i.imageId, i.reason])).toEqual([['img-0008-ann', 'image_not_found']]);
    expect(skipped.body.nextAfter).toBeNull();

    const first = await request(app).get(`${api('acme')}/runs/${runId}/items?limit=4`).expect(200);
    expect(first.body.items).toHaveLength(4);
    const second = await request(app).get(`${api('acme')}/runs/${runId}/items?limit=4&after=${first.body.nextAfter}`).expect(200);
    expect(second.body.items).toHaveLength(2);
    expect(second.body.nextAfter).toBeNull();
  });

  it('refuses a bad item query with 400', async () => {
    const res = await request(app).get(`${api('acme')}/runs/${runId}/items?status=lost&limit=0`).expect(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toEqual(['status', 'limit']);
  });

  it('GET /runs lists the run with its counts', async () => {
    const res = await request(app).get(`${api('acme')}/runs`).expect(200);
    expect(res.body.runs.find((r: RunProgress) => r.runId === runId)).toMatchObject({ status: 'completed_with_errors', counts: { delivered: 5 } });
  });
});

describe('errors', () => {
  let app: express.Express;
  beforeAll(() => { ({ app } = makeApp()); });

  it('an invalid config answers 400 with the list of errors', async () => {
    const res = await request(app).post(`${api('acme')}/exports`).send(sample('invalid-example.json')).expect(400);
    expect(res.body.error).toMatchObject({ code: 'validation_failed', message: expect.any(String) });
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toEqual(
      expect.arrayContaining(['source.workspaceIds', 'layout.keyTemplate', 'schedule']),
    );
  });

  it('a config naming another tenant\'s connection answers 400; the tenant comes from the URL only', async () => {
    const res = await request(app).post(`${api('acme')}/exports`)
      .send({ ...CONFIG_A(), name: 'sneaky', tenantId: 'globex', destination: { connectionId: 'globex-bucket', prefix: 'x' } })
      .expect(400);
    expect(res.body.error.details).toEqual(expect.arrayContaining([
      { path: 'tenantId', message: 'unknown field' },
      { path: 'destination.connectionId', message: 'connection "globex-bucket" does not exist for this tenant' },
    ]));
  });

  it('a body that is not valid JSON answers 400', async () => {
    const res = await request(app).post(`${api('acme')}/exports`).set('Content-Type', 'application/json').send('{"name": ').expect(400);
    expect(res.body.error).toMatchObject({ code: 'validation_failed', message: 'the request body is not valid JSON' });
  });

  it('an unknown tenant answers 404 on every route', async () => {
    for (const [method, url] of [['get', '/exports'], ['post', '/exports'], ['get', '/runs'], ['get', '/runs/x'], ['post', '/runs/x/resume']] as const) {
      const res = await request(app)[method](`${api('initech')}${url}`).send({});
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    }
  });

  it('starting an export that does not exist answers 404', async () => {
    const res = await request(app).post(`${api('acme')}/exports/no-such-export/runs`).expect(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('a run that does not exist answers 404', async () => {
    await request(app).get(`${api('acme')}/runs/no-such-run`).expect(404);
    await request(app).get(`${api('acme')}/runs/no-such-run/items`).expect(404);
    await request(app).post(`${api('acme')}/runs/no-such-run/resume`).expect(404);
  });

  it('an unknown path answers 404 with the error body', async () => {
    const res = await request(app).get('/api/nothing').expect(404);
    expect(res.body).toEqual({ error: { code: 'not_found', message: 'no route for GET /api/nothing', details: [] } });
  });
});

describe('tenant isolation', () => {
  it('tenant globex receives 404 for a run of acme', async () => {
    const { app } = makeApp();
    await saveDefinition('acme', { ...CONFIG_A(), name: 'acme-private' });
    const run = await startRun('acme', 'acme-private', env.deps());
    for (const url of [`/runs/${run._id}`, `/runs/${run._id}/items`]) {
      expect((await request(app).get(`${api('globex')}${url}`)).status).toBe(404);
    }
    expect((await request(app).post(`${api('globex')}/runs/${run._id}/resume`)).status).toBe(404);
    expect((await request(app).post(`${api('globex')}/exports/acme-private/runs`)).status).toBe(404);
    const runs = await request(app).get(`${api('globex')}/runs`).expect(200);
    expect(runs.body.runs.map((r: RunProgress) => r.runId)).not.toContain(run._id);
  });
});

describe('resume', () => {
  it('finishes a run that was interrupted, and answers 409 while another runner holds the lease', async () => {
    const config = { ...CONFIG_B(), name: 'interrupted', destination: { connectionId: 'acme-bucket', prefix: 'interrupted' } };
    await saveDefinition('acme', config);
    const crashing = env.deps({
      runnerId: 'crashed-runner',
      faults: scriptedFaults([{ point: 'deliver.afterUpload', error: () => new SimulatedCrash('process died') }]),
    });
    const run = await startRun('acme', config.name, crashing);
    await expect(executeRun('acme', run._id, crashing)).rejects.toBeInstanceOf(SimulatedCrash);

    const { app, background } = makeApp();
    const held = await request(app).post(`${api('acme')}/runs/${run._id}/resume`).expect(409);
    expect(held.body.error.code).toBe('lease_held');
    // The holder's name (host and process) is for the server log, not for the tenant.
    expect(held.body.error.message).not.toContain('crashed-runner');
    expect(env.logs.some((l) => l.event === 'lease.held' && l.fields.owner === 'crashed-runner')).toBe(true);

    env.clock.advance(TEST_LEASE_MS + 1);
    expect((await request(app).get(`${api('acme')}/runs/${run._id}`).expect(200)).body.stalled).toBe(true);
    const res = await request(app).post(`${api('acme')}/runs/${run._id}/resume`).expect(202);
    expect(res.body).toEqual({ runId: run._id });

    const done = await pollUntilFinal(app, background, 'acme', run._id);
    expect(done).toMatchObject({ status: 'succeeded', counts: { planned: 40, delivered: 40, reused: 1 } });
  });

  it('two resumes of the same run in one server: one proceeds, the other answers 409', async () => {
    await saveDefinition('acme', { ...CONFIG_B(), name: 'double-resume', destination: { connectionId: 'acme-bucket', prefix: 'double-resume' } });
    const run = await startRun('acme', 'double-resume', env.deps());

    // Hold every upload until the second request has been answered.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { app, background } = makeApp({
      destinationFor: (c: Connection) => {
        const inner = createDestination(c, { destRoot: env.destRoot });
        return { stat: (key) => inner.stat(key), put: async (key: string, body: Readable) => { await gate; return inner.put(key, body); } };
      },
    });

    await request(app).post(`${api('acme')}/runs/${run._id}/resume`).expect(202);
    const second = await request(app).post(`${api('acme')}/runs/${run._id}/resume`).expect(409);
    expect(second.body.error.code).toBe('lease_held');

    release();
    expect((await pollUntilFinal(app, background, 'acme', run._id)).status).toBe('succeeded');
  });

  it('resumes a run that ended with failed items', async () => {
    const flaky = makeApp({
      faults: scriptedFaults([{
        point: 'source.open', times: Infinity, match: (i) => i.imageId === 'img-0012-raw', error: () => new ImageUnavailableError('flaky'),
      }]),
    });
    await request(flaky.app).post(`${api('acme')}/exports`)
      .send({ ...CONFIG_B(), name: 'partly-failed', destination: { connectionId: 'acme-bucket', prefix: 'partly-failed' } })
      .expect(201);
    const { runId } = (await request(flaky.app).post(`${api('acme')}/exports/partly-failed/runs`).expect(202)).body as { runId: string };
    expect(await pollUntilFinal(flaky.app, flaky.background, 'acme', runId)).toMatchObject({ status: 'completed_with_errors', counts: { failed: 1 } });

    const healthy = makeApp();
    await request(healthy.app).post(`${api('acme')}/runs/${runId}/resume`).expect(202);
    // Straight after the 202 the run already shows as working, so a polling client keeps polling.
    expect((await request(healthy.app).get(`${api('acme')}/runs/${runId}`).expect(200)).body).toMatchObject({ status: 'delivering', counts: { pending: 1, failed: 0 } });
    expect(await pollUntilFinal(healthy.app, healthy.background, 'acme', runId)).toMatchObject({ status: 'succeeded', counts: { delivered: 40, failed: 0 } });
  });

  it('resumes a paused run, which shows as delivering straight after the 202', async () => {
    const down = makeApp({
      faults: scriptedFaults([{ point: 'destination.put', times: Infinity, error: () => new DestinationUnavailableError('bucket offline') }]),
    });
    await request(down.app).post(`${api('acme')}/exports`)
      .send({ ...CONFIG_B(), name: 'was-paused', concurrency: 1, destination: { connectionId: 'acme-bucket', prefix: 'was-paused' } })
      .expect(201);
    const { runId } = (await request(down.app).post(`${api('acme')}/exports/was-paused/runs`).expect(202)).body as { runId: string };
    expect(await pollUntilFinal(down.app, down.background, 'acme', runId)).toMatchObject({ status: 'paused', pauseReason: expect.stringContaining('bucket offline') });

    const healthy = makeApp();
    await request(healthy.app).post(`${api('acme')}/runs/${runId}/resume`).expect(202);
    expect((await request(healthy.app).get(`${api('acme')}/runs/${runId}`).expect(200)).body).toMatchObject({ status: 'delivering', pauseReason: null });
    expect(await pollUntilFinal(healthy.app, healthy.background, 'acme', runId)).toMatchObject({ status: 'succeeded', counts: { delivered: 40 } });
  });
});

describe('background errors', () => {
  it('are logged, not thrown: the request already got its 202, and the run stays resumable', async () => {
    const before = env.logs.length;
    const { app, background } = makeApp({
      runnerId: 'doomed',
      faults: scriptedFaults([{ point: 'plan.afterPage', error: () => new SimulatedCrash('process died while planning') }]),
    });
    await request(app).post(`${api('acme')}/exports`).send({ ...CONFIG_B(), name: 'doomed', destination: { connectionId: 'acme-bucket', prefix: 'doomed' } }).expect(201);
    const { runId } = (await request(app).post(`${api('acme')}/exports/doomed/runs`).expect(202)).body as { runId: string };
    await background.idle();

    const failure = env.logs.slice(before).find((l) => l.event === 'background.failed');
    expect(failure?.fields).toMatchObject({ tenantId: 'acme', runId, errorName: 'SimulatedCrash', error: 'process died while planning' });
    // The server still answers, and the run waits for a resume.
    const progress = (await request(app).get(`${api('acme')}/runs/${runId}`).expect(200)).body as RunProgress;
    expect(progress).toMatchObject({ status: 'planning', stalled: false });
    env.clock.advance(TEST_LEASE_MS + 1);
    expect((await request(app).get(`${api('acme')}/runs/${runId}`).expect(200)).body.stalled).toBe(true);
  });
});

describe('GET /exports and GET /runs', () => {
  it('GET /exports lists each saved export with its latest version, sorted by name', async () => {
    const { app } = makeApp();
    await request(app).post(`${api('globex')}/exports`).send({ ...CONFIG_B(), name: 'zeta', source: { workspaceIds: ['ws-main'] }, destination: { connectionId: 'globex-bucket', prefix: '' } }).expect(201);
    await request(app).post(`${api('globex')}/exports`).send({ ...CONFIG_B(), name: 'alpha', source: { workspaceIds: ['ws-main'] }, destination: { connectionId: 'globex-bucket', prefix: '' } }).expect(201);
    await request(app).post(`${api('globex')}/exports`).send({ ...CONFIG_B(), name: 'alpha', source: { workspaceIds: ['ws-main'] }, destination: { connectionId: 'globex-bucket', prefix: 'v2' } }).expect(201);

    const res = await request(app).get(`${api('globex')}/exports`).expect(200);
    expect(res.body).toEqual({
      exports: [
        { name: 'alpha', version: 2, createdAt: expect.any(String) },
        { name: 'zeta', version: 1, createdAt: expect.any(String) },
      ],
    });
  });

  it('GET /runs lists newest first, at most 50', async () => {
    const { app } = makeApp();
    await saveDefinition('globex', { ...CONFIG_B(), name: 'many-runs', source: { workspaceIds: ['ws-main'] }, destination: { connectionId: 'globex-bucket', prefix: '' } });
    const ids: string[] = [];
    for (let i = 0; i < 52; i++) {
      env.clock.advance(1);
      ids.push((await startRun('globex', 'many-runs', env.deps()))._id);
    }
    const res = await request(app).get(`${api('globex')}/runs`).expect(200);
    expect(res.body.runs).toHaveLength(50);
    expect(res.body.runs.map((r: RunProgress) => r.runId)).toEqual(ids.reverse().slice(0, 50));
    expect(res.body.runs[0]).toMatchObject({ status: 'planning', stalled: true, counts: { planned: 0 } });
  });
});

describe('CORS', () => {
  let app: express.Express;
  beforeAll(() => { ({ app } = makeApp()); });

  it('a request from the allowed origin receives the CORS header', async () => {
    const res = await request(app).get(`${api('acme')}/runs`).set('Origin', ORIGIN).expect(200);
    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
  });

  it('a request from another origin does not', async () => {
    const res = await request(app).get('/health').set('Origin', 'https://evil.example').expect(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('a preflight OPTIONS request answers 204 with the allowed methods and header', async () => {
    const res = await request(app)
      .options(`${api('acme')}/exports`)
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Content-Type')
      .expect(204);
    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(res.headers['access-control-allow-methods']).toBe('GET, POST, OPTIONS');
    expect(res.headers['access-control-allow-headers']).toBe('Content-Type');
  });

  it('error answers carry the header too, so the page can read them', async () => {
    const res = await request(app).get(`${api('initech')}/runs`).set('Origin', ORIGIN).expect(404);
    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
  });
});
