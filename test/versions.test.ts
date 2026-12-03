import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExportDefinitionModel } from '../src/models/exportDefinition.model';
import { ExportItemModel } from '../src/models/exportItem.model';
import { getLatestDefinition, saveDefinition } from '../src/services/engine/exportDefinition.service';
import { executeRun, startRun } from '../src/services/engine/runner.service';
import type { ExportDefinition, ExportItem } from '../src/types';
import { ValidationError } from '../src/utils/errors';
import { setupTestEnv, type TestEnv } from './helpers/testEnv';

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

const stored = (tenantId: string, name: string, version: number) =>
  ExportDefinitionModel.findOne({ tenantId, name, version }).lean<ExportDefinition>();

/** Every file under a folder of the acme bucket, as keys relative to the bucket, without manifests. */
async function filesUnder(prefix: string): Promise<string[]> {
  const bucket = path.join(env.destRoot, 'acme-bucket');
  const entries = await readdir(path.join(bucket, prefix), { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(bucket, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .filter((k) => !k.includes('/_manifests/'))
    .sort();
}

describe('versions', () => {
  it('saving a changed config creates version 2 and leaves version 1 unchanged', async () => {
    const v1 = await saveDefinition('acme', { ...CONFIG_A(), name: 'versioned' });
    const v1Stored = await stored('acme', 'versioned', 1);
    expect(v1Stored).toEqual(v1);

    const v2 = await saveDefinition('acme', { ...CONFIG_A(), name: 'versioned', layout: { keyTemplate: 'flat/{image.id}.{image.ext}' } });
    expect(v2.version).toBe(2);
    expect(v2._id).not.toBe(v1._id);
    expect(await stored('acme', 'versioned', 1)).toEqual(v1Stored);
    expect((await getLatestDefinition('acme', 'versioned')).config.layout.keyTemplate).toBe('flat/{image.id}.{image.ext}');
  });

  it('a rejected config does not use up a version number', async () => {
    await saveDefinition('acme', { ...CONFIG_A(), name: 'no-gaps' });
    await expect(saveDefinition('acme', { ...CONFIG_A(), name: 'no-gaps', concurrency: 0 })).rejects.toBeInstanceOf(ValidationError);
    const next = await saveDefinition('acme', { ...CONFIG_A(), name: 'no-gaps' });
    expect(next.version).toBe(2);
  });

  it('a run started on version 1 and executed after version 2 was saved uses version 1\'s naming', async () => {
    await saveDefinition('acme', { ...CONFIG_A(), name: 'pinned-naming', destination: { connectionId: 'acme-bucket', prefix: 'pinned-v1' } });
    const run = await startRun('acme', 'pinned-naming', env.deps());

    await saveDefinition('acme', {
      ...CONFIG_A(), name: 'pinned-naming',
      layout: { keyTemplate: 'by-id/{image.id}.{image.ext}' },
      destination: { connectionId: 'acme-bucket', prefix: 'pinned-v2' },
    });

    const done = await executeRun('acme', run._id, env.deps());
    expect(done).toMatchObject({ status: 'completed_with_errors', definitionVersion: 1 });
    const items = await ExportItemModel.find({ tenantId: 'acme', runId: run._id }).lean<ExportItem[]>();
    expect(items.every((i) => /^pinned-v1\/S-10\d\/SN-\d+_annotated_img-\d+-ann\.jpg$/.test(i.destKey))).toBe(true);
    expect(await filesUnder('pinned-v1')).toHaveLength(5);
    expect(await filesUnder('pinned-v2')).toEqual([]);

    // The next run picks up version 2.
    const next = await executeRun('acme', (await startRun('acme', 'pinned-naming', env.deps()))._id, env.deps());
    expect(next.definitionVersion).toBe(2);
    expect(await filesUnder('pinned-v2')).toEqual([
      'pinned-v2/by-id/img-0004-ann.jpg', 'pinned-v2/by-id/img-0012-ann.jpg', 'pinned-v2/by-id/img-0016-ann.jpg',
      'pinned-v2/by-id/img-0020-ann.jpg', 'pinned-v2/by-id/img-0024-ann.jpg',
    ]);
  });
});
