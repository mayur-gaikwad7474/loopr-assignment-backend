import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AnyBulkWriteOperation } from 'mongoose';
import { ConnectionModel } from '../models/connection.model';
import { raiseSeqTo } from '../models/counter.model';
import { InspectionRecordModel } from '../models/inspectionRecord.model';
import { SessionModel } from '../models/session.model';
import { TenantModel } from '../models/tenant.model';
import { WorkspaceModel } from '../models/workspace.model';
import type {
  Connection, ImageEntry, ImageRef, InspectionRecord, Result, Session, Tenant, Workspace,
} from '../types';

export interface SeedInfo {
  tenants: string[];
  missingImageIds: string[];
  flakyImageId: string;
  counts: { records: Record<string, number>; images: Record<string, number> };
}

/** Records the reference, but no file is written. */
export const MISSING_IMAGE_IDS = ['img-0008-ann', 'img-0028-ann'] as const;
/** Normal data; tests and the demo make it flaky with a fault rule on `source.open`. */
export const FLAKY_IMAGE_ID = 'img-0012-ann';
/** acme records with seq up to this value use v1 (legacy) references. */
const LAST_LEGACY_SEQ = 16;
const FIRST_INSPECTION = Date.parse('2026-11-01T08:00:00Z');
const HOUR_MS = 3_600_000;

interface TenantSpec {
  tenant: Tenant;
  workspaces: Workspace[];
  /** Sessions in seq order; each takes the next `recordsPerSession` records. */
  sessions: Array<{ id: string; workspaceId: string }>;
  recordsPerSession: number;
  recordCount: number;
  recordId(seq: number): string;
  serialNumber(seq: number): string;
  imageId(seq: number, kind: 'raw' | 'ann'): string;
  connection: Connection;
}

const TENANTS: TenantSpec[] = [
  {
    tenant: { _id: 'acme', name: 'Acme Manufacturing' },
    workspaces: [
      { _id: 'ws-plant-1', tenantId: 'acme', name: 'Plant 1' },
      { _id: 'ws-plant-2', tenantId: 'acme', name: 'Plant 2' },
    ],
    sessions: [
      { id: 'S-101', workspaceId: 'ws-plant-1' },
      { id: 'S-102', workspaceId: 'ws-plant-1' },
      { id: 'S-103', workspaceId: 'ws-plant-1' },
      { id: 'S-201', workspaceId: 'ws-plant-2' },
      { id: 'S-202', workspaceId: 'ws-plant-2' },
    ],
    recordsPerSession: 8,
    recordCount: 40,
    recordId: (seq) => `R-${pad4(seq)}`,
    serialNumber: (seq) => `SN-${1000 + seq}`,
    imageId: (seq, kind) => `img-${pad4(seq)}-${kind}`,
    connection: {
      _id: 'acme-bucket', tenantId: 'acme', type: 'local-folder',
      settings: { root: 'acme-bucket' }, secretRef: 'vault://acme/bucket',
    },
  },
  {
    tenant: { _id: 'globex', name: 'Globex Corporation' },
    workspaces: [{ _id: 'ws-main', tenantId: 'globex', name: 'Main line' }],
    sessions: [
      { id: 'G-001', workspaceId: 'ws-main' },
      { id: 'G-002', workspaceId: 'ws-main' },
    ],
    recordsPerSession: 10,
    recordCount: 20,
    recordId: (seq) => `G-R-${pad4(seq)}`,
    serialNumber: (seq) => `GX-${1000 + seq}`,
    imageId: (seq, kind) => `g-img-${pad4(seq)}-${kind}`,
    connection: {
      _id: 'globex-bucket', tenantId: 'globex', type: 'local-folder',
      settings: { root: 'globex-bucket' }, secretRef: 'vault://globex/bucket',
    },
  },
];

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function inspectedAtFor(seq: number): Date {
  return new Date(FIRST_INSPECTION + seq * HOUR_MS);
}

/** About 2 KB of fixed bytes derived from the tenant and image ID. A stand-in, not a real JPEG. */
export function imageBytes(tenantId: string, imageId: string): Buffer {
  const blocks: Buffer[] = [];
  for (let i = 0; i < 64; i++) {
    blocks.push(createHash('sha256').update(`${tenantId}:${imageId}:${i}`).digest());
  }
  return Buffer.concat(blocks); // 64 * 32 = 2048 bytes
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Where the resolver will look for a reference (appendix H). */
export function storagePathFor(storageRoot: string, tenantId: string, ref: ImageRef): string {
  return ref.scheme === 'v1'
    ? path.join(storageRoot, 'legacy', tenantId, ref.path)
    : path.join(storageRoot, 'blobs', tenantId, ref.key);
}

interface PlannedImage { entry: ImageEntry; bytes: Buffer }

function buildTenantData(spec: TenantSpec): {
  sessions: Session[];
  records: InspectionRecord[];
  images: PlannedImage[];
} {
  const tenantId = spec.tenant._id;
  const sessions: Session[] = spec.sessions.map((s, index) => {
    const firstSeq = index * spec.recordsPerSession + 1;
    return {
      _id: s.id,
      tenantId,
      workspaceId: s.workspaceId,
      name: s.id,
      startedAt: new Date(inspectedAtFor(firstSeq).getTime() - HOUR_MS / 2),
    };
  });

  const records: InspectionRecord[] = [];
  const images: PlannedImage[] = [];

  for (let seq = 1; seq <= spec.recordCount; seq++) {
    const session = sessions[Math.floor((seq - 1) / spec.recordsPerSession)];
    if (!session) throw new Error(`seed: no session for ${tenantId} seq ${seq}`);
    const inspectedAt = inspectedAtFor(seq);
    const result: Result = seq % 4 === 0 ? 'fail' : 'pass';
    const defectType = result === 'fail' ? (seq % 8 === 0 ? 'scratch' : 'dent') : null;
    const legacy = tenantId === 'acme' && seq <= LAST_LEGACY_SEQ;

    const entries: ImageEntry[] = (['raw', 'ann'] as const).map((suffix) => {
      const imageId = spec.imageId(seq, suffix);
      const bytes = imageBytes(tenantId, imageId);
      const sha256 = sha256Hex(bytes);
      const ref: ImageRef = legacy
        ? { scheme: 'v1', path: `${inspectedAt.getUTCFullYear()}/${imageId}.jpg` }
        : { scheme: 'v2', key: `sha256/${sha256.slice(0, 2)}/${sha256}`, sha256, sizeBytes: bytes.length };
      const entry: ImageEntry = {
        imageId,
        kind: suffix === 'raw' ? 'raw' : 'annotated',
        ext: 'jpg',
        ref,
      };
      images.push({ entry, bytes });
      return entry;
    });

    records.push({
      _id: spec.recordId(seq),
      tenantId,
      workspaceId: session.workspaceId,
      sessionId: session._id,
      seq,
      inspectedAt,
      result,
      defectType,
      serialNumber: spec.serialNumber(seq),
      metadata: { station: `ST-${((seq - 1) % 3) + 1}`, modelVersion: 'v3.2' },
      images: entries,
    });
  }

  return { sessions, records, images };
}

function upsertAll<T extends { _id: string }>(docs: T[]): AnyBulkWriteOperation<T>[] {
  return docs.map((doc) => ({
    replaceOne: { filter: { _id: doc._id } as never, replacement: doc as never, upsert: true },
  }));
}

/**
 * Writes the fixed sample dataset (appendix K). Repeatable: every document is
 * upserted by `_id` and every file is rewritten with the same bytes, so seeding
 * twice gives the same data with no duplicates.
 */
export async function seed(opts: { storageRoot: string }): Promise<SeedInfo> {
  await Promise.all([
    TenantModel.createIndexes(),
    WorkspaceModel.createIndexes(),
    SessionModel.createIndexes(),
    InspectionRecordModel.createIndexes(),
    ConnectionModel.createIndexes(),
  ]);

  const missing = new Set<string>(MISSING_IMAGE_IDS);
  const info: SeedInfo = {
    tenants: [],
    missingImageIds: [...MISSING_IMAGE_IDS],
    flakyImageId: FLAKY_IMAGE_ID,
    counts: { records: {}, images: {} },
  };

  for (const spec of TENANTS) {
    const tenantId = spec.tenant._id;
    const { sessions, records, images } = buildTenantData(spec);

    await TenantModel.bulkWrite(upsertAll([spec.tenant]));
    await WorkspaceModel.bulkWrite(upsertAll(spec.workspaces));
    await SessionModel.bulkWrite(upsertAll(sessions));
    await ConnectionModel.bulkWrite(upsertAll([spec.connection]));
    await InspectionRecordModel.bulkWrite(upsertAll(records));
    // Later records created with nextSeq must continue after the seeded ones.
    await raiseSeqTo(tenantId, spec.recordCount);

    for (const { entry, bytes } of images) {
      const file = storagePathFor(opts.storageRoot, tenantId, entry.ref);
      if (missing.has(entry.imageId)) {
        await rm(file, { force: true });
        continue;
      }
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
    }

    info.tenants.push(tenantId);
    info.counts.records[tenantId] = records.length;
    info.counts.images[tenantId] = images.length;
  }

  return info;
}
