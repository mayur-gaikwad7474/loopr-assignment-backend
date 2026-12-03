import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExportItemModel } from '../src/models/exportItem.model';
import { ExportRunModel } from '../src/models/exportRun.model';
import { createDestination } from '../src/services/destinations/destinationRegistry.service';
import type { EngineDeps } from '../src/services/engine/engineDeps.service';
import { saveDefinition } from '../src/services/engine/exportDefinition.service';
import { acquireLease, releaseLease, renewLease } from '../src/services/engine/lease.service';
import { executeRun, startRun } from '../src/services/engine/runner.service';
import type { Connection, ExportItem, ExportRun } from '../src/types';
import { LeaseHeldError, LeaseLostError, NotFoundError } from '../src/utils/errors';
import type { FaultInjector, FaultPoint } from '../src/utils/faultInjector';
import { setupTestEnv, TEST_LEASE_MS, type TestEnv } from './helpers/testEnv';

const SAMPLES = path.resolve(import.meta.dirname, '../sample/configs');
const sample = (file: string): Record<string, any> =>
  JSON.parse(readFileSync(path.join(SAMPLES, file), 'utf8')) as Record<string, any>;
const CONFIG_A = () => sample('failed-annotated-by-session.json');
const CONFIG_B = () => sample('all-raw-by-result.json');

let env: TestEnv;

beforeAll(async () => {
  env = await setupTestEnv();
  await env.seed();
  await saveDefinition('acme', { ...CONFIG_A(), name: 'lease-test' });
});

afterAll(async () => {
  await env.cleanup();
});

const runner = (runnerId: string, overrides: Partial<EngineDeps> = {}) => env.deps({ runnerId, ...overrides });
const later = (ms: number) => new Date(env.clock.now().getTime() + ms);

async function runOf(runId: string): Promise<ExportRun> {
  const run = await ExportRunModel.findOne({ tenantId: 'acme', _id: runId }).lean<ExportRun>();
  if (!run) throw new Error(`run ${runId} not found`);
  return run;
}

async function itemsOf(runId: string): Promise<ExportItem[]> {
  return ExportItemModel.find({ tenantId: 'acme', runId }).sort({ destKey: 1 }).lean<ExportItem[]>();
}

const newRun = (name = 'lease-test') => startRun('acme', name, runner('runner-1'));

describe('acquireLease', () => {
  it('takes a free run for this runner until now + leaseMs, and returns the run', async () => {
    const run = await newRun();
    const taken = await acquireLease('acme', run._id, runner('runner-1'));
    expect(taken.lease).toEqual({ owner: 'runner-1', expiresAt: later(TEST_LEASE_MS) });
    expect(taken).toEqual(await runOf(run._id));
  });

  it('refuses another runner while the lease is live, and leaves the lease unchanged', async () => {
    const run = await newRun();
    const held = await acquireLease('acme', run._id, runner('runner-1'));
    env.clock.advance(TEST_LEASE_MS); // exactly at expiry the lease is still live
    await expect(acquireLease('acme', run._id, runner('runner-2'))).rejects.toBeInstanceOf(LeaseHeldError);
    expect((await runOf(run._id)).lease).toEqual(held.lease);
  });

  it('lets the holder take it again, extending the expiry', async () => {
    const run = await newRun();
    await acquireLease('acme', run._id, runner('runner-1'));
    env.clock.advance(500);
    const again = await acquireLease('acme', run._id, runner('runner-1'));
    expect(again.lease).toEqual({ owner: 'runner-1', expiresAt: later(TEST_LEASE_MS) });
  });

  it('after the lease expires, another runner can take it', async () => {
    const run = await newRun();
    await acquireLease('acme', run._id, runner('runner-1'));
    env.clock.advance(TEST_LEASE_MS + 1);
    const taken = await acquireLease('acme', run._id, runner('runner-2'));
    expect(taken.lease).toEqual({ owner: 'runner-2', expiresAt: later(TEST_LEASE_MS) });
  });

  it('when many runners race for a free run, exactly one wins', async () => {
    const run = await newRun();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => acquireLease('acme', run._id, runner(`racer-${i}`))),
    );
    const won = results.filter((r): r is PromiseFulfilledResult<ExportRun> => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost.every((r) => r.reason instanceof LeaseHeldError)).toBe(true);
    expect((await runOf(run._id)).lease?.owner).toBe(won[0]!.value.lease?.owner);
  });

  it('throws NotFoundError for an unknown run or a run of another tenant', async () => {
    const run = await newRun();
    await expect(acquireLease('acme', 'no-such-run', runner('runner-1'))).rejects.toBeInstanceOf(NotFoundError);
    await expect(acquireLease('globex', run._id, runner('runner-1'))).rejects.toBeInstanceOf(NotFoundError);
    expect((await runOf(run._id)).lease).toBeNull();
  });
});

describe('renewLease and releaseLease', () => {
  it('renewLease extends the holder\'s expiry, even after it passed if nobody took over', async () => {
    const run = await newRun();
    await acquireLease('acme', run._id, runner('runner-1'));
    env.clock.advance(TEST_LEASE_MS + 5);
    await renewLease('acme', run._id, runner('runner-1'));
    expect((await runOf(run._id)).lease).toEqual({ owner: 'runner-1', expiresAt: later(TEST_LEASE_MS) });
  });

  it('renewLease throws LeaseLostError for a runner that does not hold the lease', async () => {
    const run = await newRun();
    await expect(renewLease('acme', run._id, runner('runner-1'))).rejects.toBeInstanceOf(LeaseLostError);

    await acquireLease('acme', run._id, runner('runner-1'));
    env.clock.advance(TEST_LEASE_MS + 1);
    await acquireLease('acme', run._id, runner('runner-2'));
    await expect(renewLease('acme', run._id, runner('runner-1'))).rejects.toBeInstanceOf(LeaseLostError);
    expect((await runOf(run._id)).lease?.owner).toBe('runner-2');
  });

  it('renewLease for another tenant\'s run throws LeaseLostError and changes nothing', async () => {
    const run = await newRun();
    const held = await acquireLease('acme', run._id, runner('runner-1'));
    env.clock.advance(100);
    await expect(renewLease('globex', run._id, runner('runner-1'))).rejects.toBeInstanceOf(LeaseLostError);
    expect((await runOf(run._id)).lease).toEqual(held.lease);
  });

  it('releaseLease clears the lease only for its holder', async () => {
    const run = await newRun();
    const held = await acquireLease('acme', run._id, runner('runner-1'));
    await releaseLease('acme', run._id, runner('runner-2'));
    await releaseLease('globex', run._id, runner('runner-1'));
    expect((await runOf(run._id)).lease).toEqual(held.lease);

    await releaseLease('acme', run._id, runner('runner-1'));
    expect((await runOf(run._id)).lease).toBeNull();
    // A released run is free for anyone at once.
    await expect(acquireLease('acme', run._id, runner('runner-2'))).resolves.toMatchObject({ lease: { owner: 'runner-2' } });
  });
});

describe('executeRun and the lease', () => {
  it('throws LeaseHeldError while another runner holds a live lease, and changes nothing (fix.md test 9)', async () => {
    const run = await newRun();
    const held = await acquireLease('acme', run._id, runner('runner-1'));
    await expect(executeRun('acme', run._id, runner('runner-2'))).rejects.toBeInstanceOf(LeaseHeldError);
    const after = await runOf(run._id);
    expect(after.status).toBe('planning');
    expect(after.lease).toEqual(held.lease);
    expect(await itemsOf(run._id)).toEqual([]);
  });

  it('releases the lease when the run finishes, and when called on a finished run', async () => {
    const run = await newRun();
    const done = await executeRun('acme', run._id, runner('runner-1'));
    expect(done.status).toBe('completed_with_errors');
    expect(done.lease).toBeNull();
    expect(await runOf(run._id)).toEqual(done);

    const again = await executeRun('acme', run._id, runner('runner-2'));
    expect(again).toEqual(done);
  });

  it('a stale lease does not block: after expiry another runner finishes the run', async () => {
    const run = await newRun();
    await ExportRunModel.updateOne(
      { tenantId: 'acme', _id: run._id },
      { $set: { lease: { owner: 'dead-runner', expiresAt: later(TEST_LEASE_MS) } } },
    );
    await expect(executeRun('acme', run._id, runner('runner-2'))).rejects.toBeInstanceOf(LeaseHeldError);
    env.clock.advance(TEST_LEASE_MS + 1);
    const done = await executeRun('acme', run._id, runner('runner-2'));
    expect(done.status).toBe('completed_with_errors');
    expect(done.lease).toBeNull();
  });
});

/**
 * A fault injector that, on the first hit of `point`, moves the clock past the
 * lease and lets `thief` take the run over. The runner being robbed carries on
 * until its next checkpoint.
 */
function takeOverAt(point: FaultPoint, thief: EngineDeps): FaultInjector & { taken: boolean } {
  const injector = {
    taken: false,
    async hit(p: FaultPoint, info: { runId?: string }) {
      if (p !== point || injector.taken) return;
      injector.taken = true;
      env.clock.advance(TEST_LEASE_MS + 1);
      await acquireLease('acme', info.runId!, thief);
    },
  };
  return injector;
}

/** Records every key put to the destination, by the runner that put it. */
function countingPuts(log: Array<{ runnerId: string; key: string }>, runnerId: string): Partial<EngineDeps> {
  return {
    destinationFor: (c: Connection) => {
      const inner = createDestination(c, { destRoot: env.destRoot });
      return {
        stat: (key) => inner.stat(key),
        put: (key, body) => { log.push({ runnerId, key }); return inner.put(key, body); },
      };
    },
  };
}

describe('a runner whose lease was taken over', () => {
  it('stops with LeaseLostError at its next checkpoint while delivering; the new holder finishes', async () => {
    await saveDefinition('acme', { ...CONFIG_A(), name: 'stolen-delivery', concurrency: 1, destination: { connectionId: 'acme-bucket', prefix: 'stolen-delivery' } });
    const run = await newRun('stolen-delivery');
    const puts: Array<{ runnerId: string; key: string }> = [];
    const thief = runner('runner-2', countingPuts(puts, 'runner-2'));
    const faults = takeOverAt('deliver.afterUpload', thief);

    await expect(executeRun('acme', run._id, runner('runner-1', { faults, ...countingPuts(puts, 'runner-1') })))
      .rejects.toBeInstanceOf(LeaseLostError);
    expect(faults.taken).toBe(true);
    // runner-1 finished the item in hand, then stopped: one upload, no more.
    expect(puts.filter((p) => p.runnerId === 'runner-1')).toHaveLength(1);
    expect((await runOf(run._id)).lease?.owner).toBe('runner-2');

    const done = await executeRun('acme', run._id, thief);
    expect(done.status).toBe('completed_with_errors');
    const items = await itemsOf(run._id);
    expect(items.map((i) => i.status).sort()).toEqual(['delivered', 'delivered', 'delivered', 'delivered', 'delivered', 'skipped']);
    // Every image was uploaded exactly once across both runners, plus one manifest.
    const imageKeys = puts.map((p) => p.key).filter((k) => !k.includes('/_manifests/'));
    expect(imageKeys.sort()).toEqual(items.filter((i) => i.status === 'delivered').map((i) => i.destKey).sort());
  });

  it('stops with LeaseLostError at its next page while planning; the new holder finishes', async () => {
    await saveDefinition('acme', { ...CONFIG_B(), name: 'stolen-plan', destination: { connectionId: 'acme-bucket', prefix: 'stolen-plan' } });
    const run = await newRun('stolen-plan');
    const thief = runner('runner-2', { pageSize: 4 });
    const faults = takeOverAt('plan.afterPage', thief);

    await expect(executeRun('acme', run._id, runner('runner-1', { pageSize: 4, faults }))).rejects.toBeInstanceOf(LeaseLostError);
    const stopped = await runOf(run._id);
    expect(stopped.status).toBe('planning');
    // runner-1 saved page 2, then found it had lost the run at the checkpoint.
    expect(stopped.planCursor).toEqual({ lastSeq: 8, done: false });
    expect(stopped.lease?.owner).toBe('runner-2');

    const done = await executeRun('acme', run._id, thief);
    expect(done.status).toBe('succeeded');
    const items = await itemsOf(run._id);
    expect(items).toHaveLength(40);
    expect(items.every((i) => i.status === 'delivered')).toBe(true);
  });
});
