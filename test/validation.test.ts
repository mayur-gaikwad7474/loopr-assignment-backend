import { readFileSync } from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExportDefinitionModel } from '../src/models/exportDefinition.model';
import { validateConfig } from '../src/services/configValidation.service';
import { saveDefinition } from '../src/services/engine/exportDefinition.service';
import type { ConfigError } from '../src/types';
import { ValidationError } from '../src/utils/errors';
import { setupTestEnv, type TestEnv } from './helpers/testEnv';

const SAMPLES = path.resolve(import.meta.dirname, '../sample/configs');
const sample = (file: string): Record<string, any> =>
  JSON.parse(readFileSync(path.join(SAMPLES, file), 'utf8')) as Record<string, any>;
const CONFIG_A = () => sample('failed-annotated-by-session.json');
const CONFIG_B = () => sample('all-raw-by-result.json');

let env: TestEnv;

beforeAll(async () => {
  env = await setupTestEnv();
  await env.seed();
  // A connection whose type no destination is registered for. Written with the
  // driver, because the Mongoose model only allows registered types.
  await mongoose.connection.collection('connections').insertOne({
    _id: 'acme-ftp' as never, tenantId: 'acme', type: 'ftp', settings: { root: 'acme-ftp' }, secretRef: 'vault://acme/ftp',
  });
});

afterAll(async () => {
  await env.cleanup();
});

async function errorsFor(input: unknown, tenantId = 'acme'): Promise<ConfigError[]> {
  const result = await validateConfig(tenantId, input);
  if (result.ok) throw new Error('expected the config to be rejected');
  return result.errors;
}

/** A copy of sample A with one change, for one rule. */
const withA = (change: (c: Record<string, any>) => void) => {
  const config = CONFIG_A();
  change(config);
  return config;
};

describe('validateConfig: both samples pass (fix.md test 1)', () => {
  it('sample A passes, with defaults filled in', async () => {
    const result = await validateConfig('acme', CONFIG_A());
    expect(result).toEqual({ ok: true, config: { ...CONFIG_A(), concurrency: 4 } });
  });

  it('sample B passes, with defaults filled in', async () => {
    const result = await validateConfig('acme', CONFIG_B());
    expect(result).toEqual({ ok: true, config: { ...CONFIG_B(), retry: { maxAttempts: 3, baseDelayMs: 200 }, concurrency: 4 } });
  });

  it('a config with session and date filters passes', async () => {
    const result = await validateConfig('acme', withA((c) => {
      c.source = { workspaceIds: ['ws-plant-1', 'ws-plant-2'], sessionIds: ['S-101', 'S-201'], inspectedFrom: '2026-11-01T00:00:00Z', inspectedTo: '2026-11-02T00:00:00Z' };
    }));
    expect(result.ok).toBe(true);
  });
});

/**
 * One case per rule in appendix F. Each bad config is rejected with an error
 * whose path names the field, and a message that says what is wrong.
 */
const RULES: Array<{ rule: string; config: () => unknown; path: string; message: RegExp }> = [
  // Shape rules
  { rule: 'unknown top-level field', config: () => withA((c) => { c.schedule = 'hourly'; }), path: 'schedule', message: /unknown field/ },
  { rule: 'unknown nested field', config: () => withA((c) => { c.select.imageKind = ['raw']; }), path: 'select.imageKind', message: /unknown field/ },
  { rule: 'tenantId is not a config field', config: () => withA((c) => { c.tenantId = 'globex'; }), path: 'tenantId', message: /unknown field/ },
  { rule: 'name: allowed characters', config: () => withA((c) => { c.name = 'Bad Name'; }), path: 'name', message: /a-z, 0-9/ },
  { rule: 'name: at most 64 characters', config: () => withA((c) => { c.name = 'a'.repeat(65); }), path: 'name', message: /1 to 64/ },
  { rule: 'name: required', config: () => withA((c) => { delete c.name; }), path: 'name', message: /required/ },
  { rule: 'source.workspaceIds: at least one', config: () => withA((c) => { c.source.workspaceIds = []; }), path: 'source.workspaceIds', message: /at least one/ },
  { rule: 'source.inspectedFrom: ISO date-time', config: () => withA((c) => { c.source.inspectedFrom = 'yesterday'; }), path: 'source.inspectedFrom', message: /ISO date-time/ },
  { rule: 'source.inspectedTo: ISO date-time', config: () => withA((c) => { c.source.inspectedTo = '2026-13-01'; }), path: 'source.inspectedTo', message: /ISO date-time/ },
  {
    rule: 'source: from before to',
    config: () => withA((c) => { c.source.inspectedFrom = '2026-11-02T00:00:00Z'; c.source.inspectedTo = '2026-11-01T00:00:00Z'; }),
    path: 'source.inspectedTo', message: /after source.inspectedFrom/,
  },
  { rule: 'select.results: allowed values', config: () => withA((c) => { c.select.results = ['failed']; }), path: 'select.results.0', message: /.+/ },
  { rule: 'select.imageKinds: allowed values', config: () => withA((c) => { c.select.imageKinds = ['thumbnail']; }), path: 'select.imageKinds.0', message: /.+/ },
  { rule: 'select.defectTypes: strings', config: () => withA((c) => { c.select.defectTypes = [42]; }), path: 'select.defectTypes.0', message: /.+/ },
  { rule: 'layout.keyTemplate: at most 256 characters', config: () => withA((c) => { c.layout.keyTemplate = `${'a'.repeat(250)}/{image.id}`; }), path: 'layout.keyTemplate', message: /256/ },
  { rule: 'destination.prefix: allowed characters', config: () => withA((c) => { c.destination.prefix = 'in spections'; }), path: 'destination.prefix', message: /A-Z a-z 0-9/ },
  { rule: 'destination.prefix: no ..', config: () => withA((c) => { c.destination.prefix = 'a/../b'; }), path: 'destination.prefix', message: /\.\./ },
  { rule: 'destination.prefix: no leading /', config: () => withA((c) => { c.destination.prefix = '/inspections'; }), path: 'destination.prefix', message: /start or end/ },
  { rule: 'destination.prefix: no trailing /', config: () => withA((c) => { c.destination.prefix = 'inspections/'; }), path: 'destination.prefix', message: /start or end/ },
  { rule: 'onMissingImage: skip or fail', config: () => withA((c) => { c.onMissingImage = 'ignore'; }), path: 'onMissingImage', message: /.+/ },
  { rule: 'retry.maxAttempts: 1 to 10', config: () => withA((c) => { c.retry.maxAttempts = 11; }), path: 'retry.maxAttempts', message: /between 1 and 10/ },
  { rule: 'retry.maxAttempts: whole number', config: () => withA((c) => { c.retry.maxAttempts = 2.5; }), path: 'retry.maxAttempts', message: /whole number/ },
  { rule: 'retry.baseDelayMs: 0 to 60000', config: () => withA((c) => { c.retry.baseDelayMs = 60_001; }), path: 'retry.baseDelayMs', message: /between 0 and 60000/ },
  { rule: 'concurrency: 1 to 16', config: () => withA((c) => { c.concurrency = 0; }), path: 'concurrency', message: /between 1 and 16/ },
  // A value of the wrong type is not reported as missing.
  { rule: 'concurrency: a number, not a string', config: () => withA((c) => { c.concurrency = '4'; }), path: 'concurrency', message: /expected number/ },
  // Template rules
  { rule: 'template: unknown placeholder', config: () => withA((c) => { c.layout.keyTemplate = '{record.operator}/{image.id}'; }), path: 'layout.keyTemplate', message: /record\.operator/ },
  { rule: 'template: format only on record.inspectedAt', config: () => withA((c) => { c.layout.keyTemplate = '{session.name:yyyy}/{image.id}'; }), path: 'layout.keyTemplate', message: /session\.name/ },
  { rule: 'template: format tokens', config: () => withA((c) => { c.layout.keyTemplate = '{record.inspectedAt:yy.MM}/{image.id}'; }), path: 'layout.keyTemplate', message: /format/ },
  { rule: 'template: must contain {image.id}', config: () => withA((c) => { c.layout.keyTemplate = '{session.name}/{record.serialNumber}.jpg'; }), path: 'layout.keyTemplate', message: /image\.id/ },
  { rule: 'template: allowed literal characters', config: () => withA((c) => { c.layout.keyTemplate = '{session.name} {image.id}'; }), path: 'layout.keyTemplate', message: /.+/ },
  { rule: 'template: no ..', config: () => withA((c) => { c.layout.keyTemplate = '../{image.id}'; }), path: 'layout.keyTemplate', message: /\.\./ },
  { rule: 'template: no leading /', config: () => withA((c) => { c.layout.keyTemplate = '/{image.id}'; }), path: 'layout.keyTemplate', message: /\// },
  { rule: 'template: no //', config: () => withA((c) => { c.layout.keyTemplate = '{session.name}//{image.id}'; }), path: 'layout.keyTemplate', message: /\/\// },
  // Database rules
  { rule: 'workspace of this tenant', config: () => withA((c) => { c.source.workspaceIds = ['ws-plant-1', 'ws-nowhere']; }), path: 'source.workspaceIds.1', message: /ws-nowhere.*does not exist for this tenant/ },
  { rule: 'session of this tenant', config: () => withA((c) => { c.source.sessionIds = ['S-999']; }), path: 'source.sessionIds.0', message: /S-999.*does not exist for this tenant/ },
  { rule: 'connection of this tenant', config: () => withA((c) => { c.destination.connectionId = 'no-bucket'; }), path: 'destination.connectionId', message: /no-bucket.*does not exist for this tenant/ },
  { rule: 'connection with a registered type', config: () => withA((c) => { c.destination.connectionId = 'acme-ftp'; }), path: 'destination.connectionId', message: /"ftp", which is not supported/ },
  // Beyond appendix F: a session outside the listed workspaces could never match.
  { rule: 'session inside a listed workspace', config: () => withA((c) => { c.source.sessionIds = ['S-201']; }), path: 'source.sessionIds.0', message: /ws-plant-2.*not in source.workspaceIds/ },
];

describe('validateConfig: one rejection per rule', () => {
  it.each(RULES)('$rule', async ({ config, path: field, message }) => {
    const errors = await errorsFor(config());
    expect(errors).toHaveLength(1);
    expect(errors[0]!.path).toBe(field);
    expect(errors[0]!.message).toMatch(message);
  });
});

describe('validateConfig: every error at once', () => {
  it('a config with three mistakes returns three errors', async () => {
    const config = withA((c) => {
      c.source.workspaceIds = ['ws-nowhere'];   // database
      c.concurrency = 99;                         // shape
      c.destination.connectionId = 'no-bucket';   // database
    });
    const errors = await errorsFor(config);
    expect(errors.map((e) => e.path).sort()).toEqual(['concurrency', 'destination.connectionId', 'source.workspaceIds.0']);
  });

  it('the invalid sample reports each of its mistakes', async () => {
    const errors = await errorsFor(sample('invalid-example.json'));
    expect(errors.map((e) => e.path)).toEqual(expect.arrayContaining(['source.workspaceIds', 'layout.keyTemplate', 'schedule']));
  });

  it('a body that is not an object is rejected, not thrown', async () => {
    for (const input of [null, 'config', 42, []]) {
      const result = await validateConfig('acme', input);
      expect(result.ok).toBe(false);
    }
  });
});

describe('validateConfig: tenant fences (fix.md test 8)', () => {
  it('acme cannot name a workspace of globex', async () => {
    const errors = await errorsFor(withA((c) => { c.source.workspaceIds = ['ws-main']; }));
    expect(errors).toEqual([{ path: 'source.workspaceIds.0', message: 'workspace "ws-main" does not exist for this tenant' }]);
  });

  it('acme cannot name a session of globex', async () => {
    const errors = await errorsFor(withA((c) => { c.source.sessionIds = ['G-001']; }));
    expect(errors).toEqual([{ path: 'source.sessionIds.0', message: 'session "G-001" does not exist for this tenant' }]);
  });

  it('acme cannot name a connection of globex', async () => {
    const errors = await errorsFor(withA((c) => { c.destination.connectionId = 'globex-bucket'; }));
    expect(errors).toEqual([{ path: 'destination.connectionId', message: 'connection "globex-bucket" does not exist for this tenant' }]);
  });

  it('another tenant\'s resource gets the same message as one that does not exist', async () => {
    const [theirs] = await errorsFor(withA((c) => { c.destination.connectionId = 'globex-bucket'; }));
    const [nobody] = await errorsFor(withA((c) => { c.destination.connectionId = 'globex-bucket-x'; }));
    expect(theirs!.message.replace('globex-bucket', 'X')).toBe(nobody!.message.replace('globex-bucket-x', 'X'));
  });

  it('globex can use its own workspace and connection, and not acme\'s', async () => {
    const own = withA((c) => { c.source.workspaceIds = ['ws-main']; c.destination.connectionId = 'globex-bucket'; });
    expect((await validateConfig('globex', own)).ok).toBe(true);
    expect((await errorsFor(CONFIG_A(), 'globex')).map((e) => e.path)).toEqual(['source.workspaceIds.0', 'destination.connectionId']);
  });
});

describe('saveDefinition uses validateConfig', () => {
  it('throws ValidationError with every error, and saves nothing', async () => {
    const config = withA((c) => { c.name = 'rejected'; c.source.workspaceIds = ['ws-main']; c.concurrency = 0; });
    const error = await saveDefinition('acme', config).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).errors.map((e) => e.path).sort()).toEqual(['concurrency', 'source.workspaceIds.0']);
    expect(await ExportDefinitionModel.countDocuments({ name: 'rejected' })).toBe(0);
  });

  it('saves a valid config', async () => {
    const saved = await saveDefinition('acme', { ...CONFIG_B(), name: 'accepted' });
    expect(saved).toMatchObject({ tenantId: 'acme', name: 'accepted', version: 1 });
  });
});
