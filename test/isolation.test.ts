import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExportDefinitionModel } from '../src/models/exportDefinition.model';
import { ExportItemModel } from '../src/models/exportItem.model';
import { ExportRunModel } from '../src/models/exportRun.model';
import { acquireLease } from '../src/services/engine/lease.service';
import { saveDefinition } from '../src/services/engine/exportDefinition.service';
import { getProgress, listItems } from '../src/services/engine/progress.service';
import { executeRun, startRun } from '../src/services/engine/runner.service';
import type { ExportItem, ExportRun } from '../src/types';
import { NotFoundError } from '../src/utils/errors';
import { insertUncheckedDefinition, setupTestEnv, type TestEnv } from './helpers/testEnv';

const SAMPLES = path.resolve(import.meta.dirname, '../sample/configs');
const CONFIG_A = (): Record<string, any> =>
  JSON.parse(readFileSync(path.join(SAMPLES, 'failed-annotated-by-session.json'), 'utf8')) as Record<string, any>;

let env: TestEnv;

beforeAll(async () => {
  env = await setupTestEnv();
  await env.seed();
});

afterAll(async () => {
  await env.cleanup();
});

const runOf = (tenantId: string, runId: string) => ExportRunModel.findOne({ tenantId, _id: runId }).lean<ExportRun>();

describe('a run reads only the config copy stored inside it', () => {
  it('editing the definition document in place does not change a started run', async () => {
    await saveDefinition('acme', { ...CONFIG_A(), name: 'own-copy', destination: { connectionId: 'acme-bucket', prefix: 'own-copy' } });
    const run = await startRun('acme', 'own-copy', env.deps());

    // Nothing in the code edits a saved version. Do it behind the engine's back,
    // as a bug or a hand-written query would, and the run must not notice.
    await ExportDefinitionModel.updateOne(
      { tenantId: 'acme', name: 'own-copy', version: 1 },
      { $set: { 'config.layout.keyTemplate': 'hijacked/{image.id}', 'config.destination.prefix': 'hijacked' } },
    );

    const done = await executeRun('acme', run._id, env.deps());
    expect(done.config.destination.prefix).toBe('own-copy');
    const items = await ExportItemModel.find({ tenantId: 'acme', runId: run._id }).lean<ExportItem[]>();
    expect(items.every((i) => i.destKey.startsWith('own-copy/S-10'))).toBe(true);
    const bucket = await readdir(path.join(env.destRoot, 'acme-bucket'));
    expect(bucket).toContain('own-copy');
    expect(bucket).not.toContain('hijacked');
  });

  it('deleting the definition does not stop a started run', async () => {
    await saveDefinition('acme', { ...CONFIG_A(), name: 'deleted-later', destination: { connectionId: 'acme-bucket', prefix: 'deleted-later' } });
    const run = await startRun('acme', 'deleted-later', env.deps());
    await ExportDefinitionModel.deleteMany({ tenantId: 'acme', name: 'deleted-later' });
    expect((await executeRun('acme', run._id, env.deps())).status).toBe('completed_with_errors');
  });
});

describe('tenant fences on runs', () => {
  let run: ExportRun;

  beforeAll(async () => {
    await saveDefinition('acme', { ...CONFIG_A(), name: 'fenced', destination: { connectionId: 'acme-bucket', prefix: 'fenced' } });
    run = await startRun('acme', 'fenced', env.deps());
  });

  it('getProgress, listItems and executeRun with the wrong tenant throw NotFoundError', async () => {
    await expect(getProgress('globex', run._id, env.deps())).rejects.toBeInstanceOf(NotFoundError);
    await expect(listItems('globex', run._id, {})).rejects.toBeInstanceOf(NotFoundError);
    await expect(executeRun('globex', run._id, env.deps())).rejects.toBeInstanceOf(NotFoundError);
    await expect(acquireLease('globex', run._id, env.deps())).rejects.toBeInstanceOf(NotFoundError);
  });

  it('a wrong-tenant call changes nothing: no lease, no items, still planning', async () => {
    const after = await runOf('acme', run._id);
    expect(after).toMatchObject({ status: 'planning', lease: null });
    expect(await ExportItemModel.countDocuments({ runId: run._id })).toBe(0);
  });

  it('the right tenant still runs it', async () => {
    expect((await executeRun('acme', run._id, env.deps())).status).toBe('completed_with_errors');
    const progress = await getProgress('acme', run._id, env.deps());
    expect(progress.counts.planned).toBe(6);
  });

  it('startRun cannot start another tenant\'s export', async () => {
    await expect(startRun('globex', 'fenced', env.deps())).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('defence in depth: a bad config that got in anyway', () => {
  it('an acme config naming globex\'s workspace and connection plans nothing from globex and writes nothing to its bucket', async () => {
    await insertUncheckedDefinition('acme', {
      ...CONFIG_A(), name: 'crossing',
      source: { workspaceIds: ['ws-main'] },
      select: {},
      destination: { connectionId: 'globex-bucket', prefix: 'stolen' },
    });
    const run = await startRun('acme', 'crossing', env.deps());
    const done = await executeRun('acme', run._id, env.deps());

    // The workspace filter is applied inside acme's records only: nothing matches.
    expect(await ExportItemModel.countDocuments({ runId: run._id })).toBe(0);
    // The connection is looked up inside acme only: it does not exist, so the run pauses.
    expect(done.status).toBe('paused');
    expect(done.pauseReason).toContain('globex-bucket');
    expect(await readdir(env.destRoot)).not.toContain('globex-bucket');
  });
});
