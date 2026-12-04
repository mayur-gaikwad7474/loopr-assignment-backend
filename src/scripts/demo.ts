/**
 * The whole story in one command, against the MongoDB in MONGODB_URI and the
 * folders in STORAGE_ROOT and DEST_ROOT:
 *
 *   1. seed the sample data;
 *   2. run sample config A (one image is missing, one is flaky);
 *   3. run sample config B on the same data: a different folder tree, no code change;
 *   4. start a third run in a child process, really kill it halfway (SIGKILL),
 *      and resume it from the ledger, printing the counts before and after.
 *
 *   npm run demo
 *
 * Engine events (one JSON line each, with tenant and run ID) go to
 * data/demo-events.log, so this output stays readable.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectDb, disconnectDb } from '../db';
import { loadEnv } from '../env';
import { ExportItemModel } from '../models/exportItem.model';
import { createDestination } from '../services/destinations/destinationRegistry.service';
import { defaultDeps, type EngineDeps } from '../services/engine/engineDeps.service';
import { saveDefinition } from '../services/engine/exportDefinition.service';
import { manifestKey } from '../services/engine/finalizer.service';
import { getProgress } from '../services/engine/progress.service';
import { executeRun, startRun } from '../services/engine/runner.service';
import { FLAKY_IMAGE_ID, seed } from '../services/seed.service';
import type { Connection, ExportItem, RunProgress } from '../types';
import { ImageUnavailableError } from '../utils/errors';
import { scriptedFaults } from '../utils/faultInjector';

const TENANT = 'acme';
const BUCKET_ROOT = 'acme-bucket';
const CRASH_PREFIX = 'crash-demo';
/** Short enough that the demo does not wait long for it to expire; renewed after every image. */
const CHILD_LEASE_MS = 3_000;
/** The child's destination is slowed down so the kill lands halfway through. */
const CHILD_DELAY_PER_UPLOAD_MS = 120;
const KILL_AFTER_DELIVERED = 15;

const env = loadEnv();
const SCRIPT = fileURLToPath(import.meta.url);
const SAMPLES = path.resolve(path.dirname(SCRIPT), '../../sample/configs');
const EVENT_LOG = path.resolve('data/demo-events.log');

const sample = (file: string): Record<string, any> =>
  JSON.parse(readFileSync(path.join(SAMPLES, file), 'utf8')) as Record<string, any>;

/** Engine dependencies whose events are appended to the event log as JSON lines. */
function demoDeps(overrides: Partial<EngineDeps> = {}): EngineDeps {
  return defaultDeps(env, {
    log: (event, fields) => appendFileSync(EVENT_LOG, `${JSON.stringify({ time: new Date().toISOString(), pid: process.pid, event, ...fields })}\n`),
    ...overrides,
  });
}

const counts = (p: RunProgress) =>
  `planned ${p.counts.planned}, delivered ${p.counts.delivered} (reused ${p.counts.reused}), skipped ${p.counts.skipped}, failed ${p.counts.failed}, pending ${p.counts.pending}`;

async function filesUnder(prefix: string): Promise<string[]> {
  const bucket = path.join(env.destRoot, BUCKET_ROOT);
  const entries = await readdir(path.join(bucket, prefix), { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile() && !e.name.endsWith('.tmp'))
    .map((e) => path.relative(bucket, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .filter((k) => !k.includes('/_manifests/'))
    .sort();
}

function heading(text: string): void {
  console.log(`\n${text}\n${'-'.repeat(text.length)}`);
}

/** Saves a sample config and runs it to the end in this process. */
async function runSample(config: Record<string, any>, deps: EngineDeps) {
  const definition = await saveDefinition(TENANT, config);
  const started = await startRun(TENANT, definition.name, deps);
  const run = await executeRun(TENANT, started._id, deps);
  return { definition, run, progress: await getProgress(TENANT, run._id, deps) };
}

// ---------------------------------------------------------------------------
// Child mode: execute one run with a slow destination until the parent kills us.
// ---------------------------------------------------------------------------

async function child(runId: string): Promise<void> {
  await connectDb(env.mongodbUri);
  const deps = demoDeps({
    runnerId: `demo-child-${process.pid}`,
    leaseMs: CHILD_LEASE_MS,
    destinationFor: (connection: Connection) => {
      const inner = createDestination(connection, { destRoot: env.destRoot });
      return {
        stat: (key) => inner.stat(key),
        put: async (key, body) => {
          await sleep(CHILD_DELAY_PER_UPLOAD_MS);
          return inner.put(key, body);
        },
      };
    },
  });
  await executeRun(TENANT, runId, deps);
  // Reaching this line means the parent never killed us.
  await disconnectDb();
}

// ---------------------------------------------------------------------------
// Parent mode: the demo.
// ---------------------------------------------------------------------------

async function demo(): Promise<void> {
  mkdirSync(path.dirname(EVENT_LOG), { recursive: true });
  rmSync(EVENT_LOG, { force: true });
  await connectDb(env.mongodbUri);

  console.log('Loopr export demo');
  console.log(`database ${env.mongodbUri}`);
  console.log(`images   ${env.storageRoot}`);
  console.log(`bucket   ${path.join(env.destRoot, BUCKET_ROOT)}`);

  // Start from an empty bucket for the demo's folders, so every step shows real uploads.
  for (const prefix of ['inspections', 'raw-archive', CRASH_PREFIX]) {
    rmSync(path.join(env.destRoot, BUCKET_ROOT, prefix), { recursive: true, force: true });
  }

  heading('1. Seed the sample data');
  const info = await seed({ storageRoot: env.storageRoot });
  console.log(`tenants ${info.tenants.join(', ')}; acme has ${info.counts.records.acme} records and ${info.counts.images.acme} image references`);
  console.log(`missing images: ${info.missingImageIds.join(', ')}; flaky image: ${info.flakyImageId}`);

  heading('2. Sample config A: failed inspections, annotated images, by session');
  const flaky = scriptedFaults([{
    point: 'source.open', times: 2, match: (i) => i.imageId === FLAKY_IMAGE_ID,
    error: () => new ImageUnavailableError('storage timed out (simulated)'),
  }]);
  const a = await runSample(sample('failed-annotated-by-session.json'), demoDeps({ faults: flaky }));
  const aItems = await ExportItemModel.find({ tenantId: TENANT, runId: a.run._id }).sort({ destKey: 1 }).lean<ExportItem[]>();
  console.log(`version ${a.definition.version}, run ${a.run._id}`);
  console.log(`status ${a.run.status}: ${counts(a.progress)}`);
  for (const item of aItems) {
    const note = item.status === 'skipped' ? `skipped, ${item.reason}` : `delivered after ${item.attempts} attempt(s)`;
    console.log(`  ${item.imageId.padEnd(13)} ${note.padEnd(28)} ${item.destKey}`);
  }
  console.log(`manifest ${manifestKey(a.run)}`);

  heading('3. Sample config B: all raw images, by session and result, dated');
  const b = await runSample(sample('all-raw-by-result.json'), demoDeps());
  const bFiles = await filesUnder('raw-archive');
  console.log(`version ${b.definition.version}, run ${b.run._id}`);
  console.log(`status ${b.run.status}: ${counts(b.progress)}`);
  console.log(`${bFiles.length} files, for example:`);
  for (const key of [bFiles[0], bFiles[1], bFiles[bFiles.length - 1]]) console.log(`  ${key}`);
  console.log('Same data, different config, different folder tree. No code changed.');

  heading('4. Crash and resume');
  const crashConfig = { ...sample('all-raw-by-result.json'), name: 'crash-demo', concurrency: 2, destination: { connectionId: BUCKET_ROOT, prefix: CRASH_PREFIX } };
  await saveDefinition(TENANT, crashConfig);
  const run = await startRun(TENANT, crashConfig.name, demoDeps());

  const childProcess = spawn(process.execPath, [...process.execArgv, SCRIPT, '--child', run._id], { stdio: ['ignore', 'inherit', 'inherit'] });
  console.log(`run ${run._id} started in child process ${childProcess.pid} (destination slowed to ${CHILD_DELAY_PER_UPLOAD_MS} ms per image)`);
  const exited = new Promise<number | null>((resolve) => childProcess.on('exit', (code) => resolve(code)));

  let killed = false;
  for (let i = 0; i < 300 && childProcess.exitCode === null; i++) {
    const delivered = await ExportItemModel.countDocuments({ tenantId: TENANT, runId: run._id, status: 'delivered' });
    if (delivered >= KILL_AFTER_DELIVERED) {
      childProcess.kill('SIGKILL');
      killed = true;
      break;
    }
    await sleep(50);
  }
  await exited;
  if (!killed) throw new Error('the child finished before it could be killed; raise CHILD_DELAY_PER_UPLOAD_MS');

  const before = await getProgress(TENANT, run._id, demoDeps());
  console.log(`killed the child with SIGKILL. No cleanup ran; the lease is still held.`);
  console.log(`before resume: status ${before.status}, stalled ${before.stalled}: ${counts(before)}`);
  console.log(`files in the bucket: ${(await filesUnder(CRASH_PREFIX)).length}`);

  process.stdout.write(`waiting for the dead runner's lease to expire (${CHILD_LEASE_MS / 1000} s)`);
  for (;;) {
    if ((await getProgress(TENANT, run._id, demoDeps())).stalled) break;
    process.stdout.write('.');
    await sleep(500);
  }
  console.log(' expired: the status API now reports the run as stalled');

  const uploads: string[] = [];
  const resumer = demoDeps({
    runnerId: `demo-resume-${process.pid}`,
    destinationFor: (connection: Connection) => {
      const inner = createDestination(connection, { destRoot: env.destRoot });
      return { stat: (key) => inner.stat(key), put: (key, body) => { uploads.push(key); return inner.put(key, body); } };
    },
  });
  const finished = await executeRun(TENANT, run._id, resumer);
  const after = await getProgress(TENANT, run._id, resumer);
  const imageUploads = uploads.filter((k) => !k.includes('/_manifests/')).length;
  const inDoubt = after.counts.reused;
  console.log(`after resume:  status ${finished.status}: ${counts(after)}`);
  console.log(`the resume uploaded ${imageUploads} image(s): the ${before.counts.pending} that were pending, minus ${inDoubt} found already there`);
  if (inDoubt > 0) {
    console.log(`  ${inDoubt} image(s) were uploaded by the child just before it died, but never ticked in the ledger;`);
    console.log('  the resume found each with the same checksum and ticked it without uploading again.');
  }
  const crashFiles = await filesUnder(CRASH_PREFIX);
  const ok = crashFiles.length === after.counts.planned && before.counts.delivered + imageUploads + inDoubt === after.counts.planned;
  console.log(`files in the bucket: ${crashFiles.length} for ${after.counts.planned} images. Each image was uploaded exactly once: ${ok ? 'yes' : 'NO'}`);
  console.log(`manifest ${manifestKey(finished)}`);

  heading('Where to look');
  console.log(`delivered files   ${path.join(env.destRoot, BUCKET_ROOT)}/{inspections,raw-archive,${CRASH_PREFIX}}`);
  console.log(`manifests         <prefix>/_manifests/<runId>.json in the same folders`);
  console.log(`engine events     ${EVENT_LOG}`);
  await disconnectDb();
  if (!ok) process.exitCode = 1;
}

const childIndex = process.argv.indexOf('--child');
if (childIndex !== -1) await child(process.argv[childIndex + 1]!);
else await demo();
