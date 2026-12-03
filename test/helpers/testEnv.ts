import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../../src/db';
import { ExportDefinitionModel } from '../../src/models/exportDefinition.model';
import { loadEnv } from '../../src/env';
import { defaultDeps, type EngineDeps } from '../../src/services/engine/engineDeps.service';
import { seed, type SeedInfo } from '../../src/services/seed.service';
import type { ExportDefinition } from '../../src/types';
import { parseConfig } from '../../src/validators/exportConfig.validator';

export interface TestEnv {
  dbName: string;                 // unique per call
  storageRoot: string;            // unique temporary folder
  destRoot: string;               // unique temporary folder
  seed(): Promise<SeedInfo>;
  /** defaultDeps with the clock below, an instant recording sleep, random() = 0.5 and a 1 s lease. */
  deps(overrides?: Partial<EngineDeps>): EngineDeps;
  /** A fixed clock shared by every deps() of this environment. It moves only when told to. */
  clock: { now(): Date; advance(ms: number): void; set(date: Date): void };
  /** Every delay passed to sleep(), in order. */
  sleeps: number[];
  /** Every event passed to log(), in order. */
  logs: Array<{ event: string; fields: Record<string, unknown> }>;
  cleanup(): Promise<void>;       // drops the database, removes the folders, disconnects
}

/**
 * Stores a definition the way saveDefinition did before chunk 9: shape checked,
 * but not checked against the database. Tests use it to show that the engine
 * stays inside its tenant even if a bad config got in (by an old version, a
 * bug, or a direct database write).
 */
export async function insertUncheckedDefinition(tenantId: string, input: unknown): Promise<ExportDefinition> {
  const parsed = parseConfig(input);
  if (!parsed.ok) throw new Error(`config shape is invalid: ${JSON.stringify(parsed.errors)}`);
  const latest = await ExportDefinitionModel.findOne({ tenantId, name: parsed.config.name })
    .sort({ version: -1 }).select({ version: 1 }).lean<{ version: number }>();
  const definition: ExportDefinition = {
    _id: randomUUID(), tenantId, name: parsed.config.name, version: (latest?.version ?? 0) + 1,
    config: parsed.config, createdAt: new Date(),
  };
  await ExportDefinitionModel.create(definition);
  return definition;
}

export const TEST_START_TIME = new Date('2026-12-03T10:00:00.000Z');
export const TEST_LEASE_MS = 1_000;

/**
 * Connects Mongoose to a fresh database `loopr_test_<random>` on the server in
 * MONGODB_URI and creates fresh temporary folders. Each test file runs in its own
 * worker, so each file gets its own connection. Within one file, call `cleanup`
 * before calling `setupTestEnv` again.
 */
export async function setupTestEnv(): Promise<TestEnv> {
  const { mongodbUri } = loadEnv();
  const dbName = `loopr_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'loopr-test-'));
  const storageRoot = path.join(baseDir, 'storage');
  const destRoot = path.join(baseDir, 'destinations');
  await mkdir(storageRoot, { recursive: true });
  await mkdir(destRoot, { recursive: true });

  await connectDb(mongodbUri, dbName);

  let nowMs = TEST_START_TIME.getTime();
  const clock = {
    now: () => new Date(nowMs),
    advance: (ms: number) => { nowMs += ms; },
    set: (date: Date) => { nowMs = date.getTime(); },
  };
  const sleeps: number[] = [];
  const logs: TestEnv['logs'] = [];

  return {
    dbName,
    storageRoot,
    destRoot,
    clock,
    sleeps,
    logs,
    seed: () => seed({ storageRoot }),
    deps: (overrides = {}) =>
      defaultDeps({ storageRoot, destRoot }, {
        now: clock.now,
        sleep: async (ms) => { sleeps.push(ms); },
        random: () => 0.5,
        runnerId: 'test-runner-1',
        leaseMs: TEST_LEASE_MS,
        log: (event, fields) => { logs.push({ event, fields }); },
        ...overrides,
      }),
    async cleanup() {
      try {
        if (mongoose.connection.db?.databaseName === dbName) {
          await mongoose.connection.dropDatabase();
        }
      } finally {
        await disconnectDb();
        await rm(baseDir, { recursive: true, force: true });
      }
    },
  };
}
