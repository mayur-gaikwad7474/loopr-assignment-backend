import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConnectionModel } from '../src/models/connection.model';
import { nextSeq } from '../src/models/counter.model';
import { InspectionRecordModel } from '../src/models/inspectionRecord.model';
import { SessionModel } from '../src/models/session.model';
import { TenantModel } from '../src/models/tenant.model';
import { WorkspaceModel } from '../src/models/workspace.model';
import { storagePathFor, type SeedInfo } from '../src/services/seed.service';
import type { InspectionRecord } from '../src/types';
import { setupTestEnv, type TestEnv } from './helpers/testEnv';

let env: TestEnv;
let info: SeedInfo;

beforeAll(async () => {
  env = await setupTestEnv();
  info = await env.seed();
});

afterAll(async () => {
  await env.cleanup();
});

async function recordsOf(tenantId: string): Promise<InspectionRecord[]> {
  return InspectionRecordModel.find({ tenantId }).sort({ seq: 1 }).lean<InspectionRecord[]>();
}

/** Everything the seed writes for a tenant, in a stable order, for comparison. */
async function snapshot(tenantId: string) {
  return {
    tenants: await TenantModel.find({ _id: tenantId }).lean(),
    workspaces: await WorkspaceModel.find({ tenantId }).sort({ _id: 1 }).lean(),
    sessions: await SessionModel.find({ tenantId }).sort({ _id: 1 }).lean(),
    connections: await ConnectionModel.find({ tenantId }).sort({ _id: 1 }).lean(),
    records: await recordsOf(tenantId),
  };
}

async function fileHashes(tenantId: string): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const record of await recordsOf(tenantId)) {
    for (const image of record.images) {
      const file = storagePathFor(env.storageRoot, tenantId, image.ref);
      try {
        out[image.imageId] = createHash('sha256').update(await readFile(file)).digest('hex');
      } catch {
        out[image.imageId] = null;
      }
    }
  }
  return out;
}

describe('seed: counts match the sample dataset', () => {
  it('reports the expected SeedInfo', () => {
    expect(info).toEqual({
      tenants: ['acme', 'globex'],
      missingImageIds: ['img-0008-ann', 'img-0028-ann'],
      flakyImageId: 'img-0012-ann',
      counts: { records: { acme: 40, globex: 20 }, images: { acme: 80, globex: 40 } },
    });
  });

  it('writes the tenants, workspaces, sessions and connections', async () => {
    expect(await TenantModel.countDocuments({ _id: { $in: ['acme', 'globex'] } })).toBe(2);

    const acmeWs = await WorkspaceModel.find({ tenantId: 'acme' }).sort({ _id: 1 }).lean();
    expect(acmeWs.map((w) => w._id)).toEqual(['ws-plant-1', 'ws-plant-2']);
    const globexWs = await WorkspaceModel.find({ tenantId: 'globex' }).lean();
    expect(globexWs.map((w) => w._id)).toEqual(['ws-main']);

    const acmeSessions = await SessionModel.find({ tenantId: 'acme' }).sort({ _id: 1 }).lean();
    expect(acmeSessions.map((s) => [s._id, s.workspaceId, s.name])).toEqual([
      ['S-101', 'ws-plant-1', 'S-101'],
      ['S-102', 'ws-plant-1', 'S-102'],
      ['S-103', 'ws-plant-1', 'S-103'],
      ['S-201', 'ws-plant-2', 'S-201'],
      ['S-202', 'ws-plant-2', 'S-202'],
    ]);
    const globexSessions = await SessionModel.find({ tenantId: 'globex' }).sort({ _id: 1 }).lean();
    expect(globexSessions.map((s) => [s._id, s.workspaceId])).toEqual([
      ['G-001', 'ws-main'],
      ['G-002', 'ws-main'],
    ]);

    const acmeConn = await ConnectionModel.findOne({ tenantId: 'acme' }).lean();
    expect(acmeConn).toMatchObject({
      _id: 'acme-bucket', type: 'local-folder', settings: { root: 'acme-bucket' },
      secretRef: 'vault://acme/bucket',
    });
    const globexConn = await ConnectionModel.findOne({ tenantId: 'globex' }).lean();
    expect(globexConn).toMatchObject({ _id: 'globex-bucket', settings: { root: 'globex-bucket' } });
  });

  it('writes 40 acme and 20 globex records with seq 1..n and the right sessions', async () => {
    const acme = await recordsOf('acme');
    expect(acme).toHaveLength(40);
    expect(acme.map((r) => r.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(acme[0]?._id).toBe('R-0001');
    expect(acme[39]?._id).toBe('R-0040');
    const perSession = (records: InspectionRecord[]) =>
      records.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.sessionId]: (acc[r.sessionId] ?? 0) + 1 }), {});
    expect(perSession(acme)).toEqual({ 'S-101': 8, 'S-102': 8, 'S-103': 8, 'S-201': 8, 'S-202': 8 });
    expect(acme.slice(0, 8).every((r) => r.sessionId === 'S-101')).toBe(true);
    expect(acme.slice(8, 16).every((r) => r.sessionId === 'S-102')).toBe(true);

    const globex = await recordsOf('globex');
    expect(globex).toHaveLength(20);
    expect(globex.map((r) => r._id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `G-R-${String(i + 1).padStart(4, '0')}`),
    );
    expect(perSession(globex)).toEqual({ 'G-001': 10, 'G-002': 10 });
    expect(globex.every((r) => r.workspaceId === 'ws-main')).toBe(true);
  });

  it('derives result, defect type, serial number and time from seq', async () => {
    const acme = await recordsOf('acme');
    for (const r of acme) {
      expect(r.serialNumber).toBe(`SN-${1000 + r.seq}`);
      expect(r.result).toBe(r.seq % 4 === 0 ? 'fail' : 'pass');
      expect(r.defectType).toBe(r.seq % 4 !== 0 ? null : r.seq % 8 === 0 ? 'scratch' : 'dent');
      expect(r.inspectedAt.toISOString()).toBe(
        new Date(Date.parse('2026-11-01T08:00:00Z') + r.seq * 3_600_000).toISOString(),
      );
    }
    expect(acme.filter((r) => r.result === 'fail')).toHaveLength(10);
    const g = (await recordsOf('globex'))[0];
    expect(g?.serialNumber).toBe('GX-1001');
  });

  it('gives every record one raw and one annotated jpg image with the expected IDs', async () => {
    for (const r of await recordsOf('acme')) {
      const n = String(r.seq).padStart(4, '0');
      expect(r.images.map((i) => [i.imageId, i.kind, i.ext])).toEqual([
        [`img-${n}-raw`, 'raw', 'jpg'],
        [`img-${n}-ann`, 'annotated', 'jpg'],
      ]);
    }
    for (const r of await recordsOf('globex')) {
      expect(r.images.map((i) => i.imageId).every((id) => id.startsWith('g-img-'))).toBe(true);
    }
    const total = async (tenantId: string) =>
      (await recordsOf(tenantId)).reduce((n, r) => n + r.images.length, 0);
    expect(await total('acme')).toBe(80);
    expect(await total('globex')).toBe(40);
  });
});

describe('seed: both reference formats and the missing images', () => {
  it('uses v1 for acme seq 1..16 and v2 for everything else', async () => {
    for (const r of await recordsOf('acme')) {
      for (const image of r.images) {
        if (r.seq <= 16) {
          expect(image.ref).toEqual({ scheme: 'v1', path: `2026/${image.imageId}.jpg` });
        } else {
          expect(image.ref.scheme).toBe('v2');
        }
      }
    }
    for (const r of await recordsOf('globex')) {
      expect(r.images.every((i) => i.ref.scheme === 'v2')).toBe(true);
    }
  });

  it('writes a file for every present image; v2 files match their sha256, key and size', async () => {
    const missing = new Set(info.missingImageIds);
    for (const tenantId of info.tenants) {
      for (const r of await recordsOf(tenantId)) {
        for (const image of r.images) {
          if (missing.has(image.imageId)) continue;
          const bytes = await readFile(storagePathFor(env.storageRoot, tenantId, image.ref));
          expect(bytes.length).toBeGreaterThanOrEqual(1024);
          if (image.ref.scheme === 'v2') {
            const hex = createHash('sha256').update(bytes).digest('hex');
            expect(image.ref.sha256).toBe(hex);
            expect(image.ref.key).toBe(`sha256/${hex.slice(0, 2)}/${hex}`);
            expect(image.ref.sizeBytes).toBe(bytes.length);
          }
        }
      }
    }
  });

  it('keeps the reference of each missing image but writes no file for it', async () => {
    const acme = await recordsOf('acme');
    const byId = new Map(acme.flatMap((r) => r.images.map((i) => [i.imageId, i] as const)));
    const v1Missing = byId.get('img-0008-ann');
    const v2Missing = byId.get('img-0028-ann');
    expect(v1Missing?.ref.scheme).toBe('v1');
    expect(v2Missing?.ref.scheme).toBe('v2');
    for (const image of [v1Missing, v2Missing]) {
      await expect(access(storagePathFor(env.storageRoot, 'acme', image!.ref))).rejects.toThrow();
    }
    // The flaky image is ordinary data with a file on disk.
    const flaky = byId.get(info.flakyImageId);
    await expect(access(storagePathFor(env.storageRoot, 'acme', flaky!.ref))).resolves.toBeUndefined();
  });

  it('gives different tenants and images different bytes', async () => {
    const hashes = { ...(await fileHashes('acme')), ...(await fileHashes('globex')) };
    const present = Object.values(hashes).filter((h): h is string => h !== null);
    expect(present).toHaveLength(118);
    expect(new Set(present).size).toBe(present.length);
  });
});

describe('seed: repeatable', () => {
  it('gives the same data and files when run twice, with no duplicates', async () => {
    const before = { acme: await snapshot('acme'), globex: await snapshot('globex') };
    const filesBefore = { acme: await fileHashes('acme'), globex: await fileHashes('globex') };

    const again = await env.seed();

    expect(again).toEqual(info);
    expect({ acme: await snapshot('acme'), globex: await snapshot('globex') }).toEqual(before);
    expect({ acme: await fileHashes('acme'), globex: await fileHashes('globex') }).toEqual(filesBefore);
    expect(await InspectionRecordModel.countDocuments({ tenantId: 'acme' })).toBe(40);
    expect(await InspectionRecordModel.countDocuments({ tenantId: 'globex' })).toBe(20);
    expect(await SessionModel.countDocuments({ tenantId: 'acme' })).toBe(5);
    expect(await ConnectionModel.countDocuments({ tenantId: 'acme' })).toBe(1);
  });

  it('enforces a unique seq per tenant in the database', async () => {
    const indexes = await InspectionRecordModel.collection.indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: { tenantId: 1, seq: 1 }, unique: true })]),
    );
  });
});

describe('nextSeq', () => {
  it('continues after the seeded records', async () => {
    const a = await nextSeq('acme');
    const b = await nextSeq('acme');
    expect(a).toBeGreaterThan(40);
    expect(b).toBe(a + 1);
  });

  it('returns strictly increasing numbers within a tenant, starting at 1', async () => {
    const values: number[] = [];
    for (let i = 0; i < 5; i++) values.push(await nextSeq('initech'));
    expect(values).toEqual([1, 2, 3, 4, 5]);
  });

  it('keeps tenants independent of each other', async () => {
    expect(await nextSeq('umbrella')).toBe(1);
    expect(await nextSeq('hooli')).toBe(1);
    expect(await nextSeq('umbrella')).toBe(2);
    expect(await nextSeq('hooli')).toBe(2);
  });

  it('never repeats a number when called many times at once, on two tenants', async () => {
    const calls = 100;
    const results = await Promise.all(
      Array.from({ length: calls * 2 }, (_, i) => nextSeq(i % 2 === 0 ? 'stark' : 'wayne')),
    );
    const stark = results.filter((_, i) => i % 2 === 0).sort((x, y) => x - y);
    const wayne = results.filter((_, i) => i % 2 === 1).sort((x, y) => x - y);
    const expected = Array.from({ length: calls }, (_, i) => i + 1);
    expect(stark).toEqual(expected);
    expect(wayne).toEqual(expected);
  });
});
