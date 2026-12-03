/**
 * Manual check for chunk 5: saves a config as a new version, starts a run and
 * plans it, then prints the run and its ledger. Writes to the database (a
 * definition, a run and its items); uploads nothing.
 *
 *   npm run plan -- sample/configs/failed-annotated-by-session.json
 *   npm run plan -- sample/configs/all-raw-by-result.json --page-size 10 --crash-after-page 2
 *   npm run plan -- --resume <runId>
 *   options: --tenant <id> (default acme), --page-size <n>, --crash-after-page <n>
 */
import { readFileSync } from 'node:fs';
import { connectDb, disconnectDb } from '../db';
import { loadEnv } from '../env';
import { ExportItemModel } from '../models/exportItem.model';
import { ExportRunModel } from '../models/exportRun.model';
import { defaultDeps } from '../services/engine/engineDeps.service';
import { saveDefinition } from '../services/engine/exportDefinition.service';
import { acquireLease, releaseLease } from '../services/engine/lease.service';
import { plan } from '../services/engine/planner.service';
import { startRun } from '../services/engine/runner.service';
import type { ExportItem, ExportRun } from '../types';
import { SimulatedCrash, ValidationError } from '../utils/errors';
import { noFaults, scriptedFaults } from '../utils/faultInjector';

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const tenantId = option('tenant') ?? 'acme';
const resumeId = option('resume');
const pageSize = Number(option('page-size') ?? 200);
const crashAfterPage = option('crash-after-page');
const configFile = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
if (!resumeId && !configFile) {
  console.error('usage: npm run plan -- <config.json> [options]   or   npm run plan -- --resume <runId>');
  process.exit(1);
}

const env = loadEnv();
const deps = defaultDeps(env, {
  // A fixed runner ID: after a simulated crash the lease stays held, and only the
  // same owner may take it back before it expires. This lets --resume run at once.
  runnerId: 'plan-script',
  pageSize,
  log: () => undefined,
  faults: crashAfterPage
    ? scriptedFaults([{
        point: 'plan.afterPage',
        match: (info) => info.page === Number(crashAfterPage),
        error: () => new SimulatedCrash(`simulated crash after page ${crashAfterPage}`),
      }])
    : noFaults,
});

await connectDb(env.mongodbUri);
try {
  let run: ExportRun;
  if (resumeId) {
    const found = await ExportRunModel.findOne({ tenantId, _id: resumeId }).lean<ExportRun>();
    if (!found) throw new Error(`no run ${resumeId} for tenant ${tenantId}`);
    run = found;
    console.log(`Resuming run ${run._id} from seq ${run.planCursor.lastSeq}`);
  } else {
    const definition = await saveDefinition(tenantId, JSON.parse(readFileSync(configFile!, 'utf8')));
    console.log(`Saved "${definition.name}" as version ${definition.version}`);
    run = await startRun(tenantId, definition.name, deps);
    console.log(`Started run ${run._id} with frozen line seq <= ${run.boundary.maxSeq}`);
  }

  try {
    await acquireLease(tenantId, run._id, deps);
    await plan(run, deps);
    await releaseLease(tenantId, run._id, deps);
  } catch (error) {
    if (!(error instanceof SimulatedCrash)) throw error;
    console.log(`\n*** ${error.message}. Resume with: npm run plan -- --resume ${run._id} --tenant ${tenantId}`);
  }

  const after = await ExportRunModel.findOne({ tenantId, _id: run._id }).lean<ExportRun>();
  console.log(`\nstatus: ${after?.status}   planCursor: ${JSON.stringify(after?.planCursor)}`);
  if (after?.lastError) console.log(`lastError: ${after.lastError}`);

  const total = await ExportItemModel.countDocuments({ tenantId, runId: run._id });
  console.log(`ledger: ${total} item(s)`);
  const shown = await ExportItemModel.find({ tenantId, runId: run._id }).sort({ destKey: 1 }).limit(10).lean<ExportItem[]>();
  for (const item of shown) console.log(`  ${item.status.padEnd(8)} ${item.imageId.padEnd(14)} ${item.destKey}`);
  if (total > shown.length) console.log(`  … and ${total - shown.length} more`);
} catch (error) {
  if (error instanceof ValidationError) {
    console.log('INVALID config:');
    for (const e of error.errors) console.log(`  ${e.path}: ${e.message}`);
    process.exitCode = 1;
  } else {
    throw error;
  }
} finally {
  await disconnectDb();
}
