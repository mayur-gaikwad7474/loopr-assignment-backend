import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/validators/exportConfig.validator';
import type { ConfigError } from '../src/types';

const SAMPLES = path.resolve(import.meta.dirname, '../sample/configs');
const load = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path.join(SAMPLES, file), 'utf8')) as Record<string, unknown>;

const sampleA = () => load('failed-annotated-by-session.json');
const sampleB = () => load('all-raw-by-result.json');

/** Parses, expects failure, and returns the errors. */
function errorsOf(input: unknown): ConfigError[] {
  const result = parseConfig(input);
  if (result.ok) throw new Error(`expected the config to be rejected: ${JSON.stringify(input)}`);
  return result.errors;
}

/** Sample A with one change applied by `mutate`. */
function aWith(mutate: (c: Record<string, any>) => void): Record<string, unknown> {
  const c = sampleA();
  mutate(c);
  return c;
}

describe('parseConfig: the sample configs', () => {
  it('parses sample A and fills in the default concurrency', () => {
    const result = parseConfig(sampleA());
    expect(result).toEqual({
      ok: true,
      config: {
        name: 'failed-annotated-by-session',
        source: { workspaceIds: ['ws-plant-1'] },
        select: { results: ['fail'], imageKinds: ['annotated'] },
        layout: { keyTemplate: '{session.name}/{record.serialNumber}_{image.kind}_{image.id}.{image.ext}' },
        destination: { connectionId: 'acme-bucket', prefix: 'inspections' },
        onMissingImage: 'skip',
        retry: { maxAttempts: 3, baseDelayMs: 200 },
        concurrency: 4,
      },
    });
  });

  it('parses sample B and fills in retry and concurrency', () => {
    const result = parseConfig(sampleB());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.retry).toEqual({ maxAttempts: 3, baseDelayMs: 200 });
    expect(result.config.concurrency).toBe(4);
    expect(result.config.onMissingImage).toBe('fail');
    expect(result.config.select).toEqual({ imageKinds: ['raw'] });
  });

  it('fills in every default on a minimal config', () => {
    const result = parseConfig({
      name: 'minimal',
      source: { workspaceIds: ['ws-plant-1'] },
      select: {},
      layout: { keyTemplate: '{image.id}' },
      destination: { connectionId: 'acme-bucket' },
    });
    expect(result.ok && result.config).toMatchObject({
      destination: { connectionId: 'acme-bucket', prefix: '' },
      onMissingImage: 'skip',
      retry: { maxAttempts: 3, baseDelayMs: 200 },
      concurrency: 4,
    });
  });

  it('rejects the invalid example with a list of at least three errors', () => {
    const errors = errorsOf(load('invalid-example.json'));
    expect(errors.length).toBeGreaterThanOrEqual(3);
    const paths = errors.map((e) => e.path);
    expect(paths).toContain('source.workspaceIds');
    expect(paths).toContain('layout.keyTemplate');
    expect(paths).toContain('schedule');
    expect(errors.find((e) => e.path === 'layout.keyTemplate')?.message).toMatch(/record\.operator/);
    for (const e of errors) {
      expect(typeof e.message).toBe('string');
      expect(e.message.length).toBeGreaterThan(0);
    }
  });

  it('does not change the input object', () => {
    const input = sampleB();
    const copy = structuredClone(input);
    parseConfig(input);
    expect(input).toEqual(copy);
  });
});

describe('parseConfig: unknown fields', () => {
  it.each([
    ['top level', (c: Record<string, any>) => { c.tenantId = 'globex'; }, 'tenantId'],
    ['source', (c: Record<string, any>) => { c.source.tenantId = 'globex'; }, 'source.tenantId'],
    ['select', (c: Record<string, any>) => { c.select.shift = 'night'; }, 'select.shift'],
    ['layout', (c: Record<string, any>) => { c.layout.script = 'rm -rf /'; }, 'layout.script'],
    ['destination', (c: Record<string, any>) => { c.destination.password = 'x'; }, 'destination.password'],
    ['retry', (c: Record<string, any>) => { c.retry.forever = true; }, 'retry.forever'],
  ])('rejects an unknown field in %s, naming it', (_label, mutate, expectedPath) => {
    const errors = errorsOf(aWith(mutate));
    expect(errors).toEqual([{ path: expectedPath, message: expect.stringMatching(/unknown field/i) }]);
  });
});

describe('parseConfig: shape rules (appendix F)', () => {
  it.each<[string, (c: Record<string, any>) => void, string]>([
    ['name missing', (c) => { delete c.name; }, 'name'],
    ['name with upper case', (c) => { c.name = 'Failed'; }, 'name'],
    ['name with a space', (c) => { c.name = 'my export'; }, 'name'],
    ['name too long', (c) => { c.name = 'a'.repeat(65); }, 'name'],
    ['name empty', (c) => { c.name = ''; }, 'name'],
    ['workspaceIds empty', (c) => { c.source.workspaceIds = []; }, 'source.workspaceIds'],
    ['workspaceIds missing', (c) => { delete c.source.workspaceIds; }, 'source.workspaceIds'],
    ['workspace ID not a string', (c) => { c.source.workspaceIds = [42]; }, 'source.workspaceIds.0'],
    ['workspace ID empty', (c) => { c.source.workspaceIds = ['']; }, 'source.workspaceIds.0'],
    ['sessionIds empty', (c) => { c.source.sessionIds = []; }, 'source.sessionIds'],
    ['inspectedFrom not a date', (c) => { c.source.inspectedFrom = 'yesterday'; }, 'source.inspectedFrom'],
    ['inspectedTo without time', (c) => { c.source.inspectedTo = '2026-11-01'; }, 'source.inspectedTo'],
    ['from after to', (c) => {
      c.source.inspectedFrom = '2026-11-02T00:00:00Z'; c.source.inspectedTo = '2026-11-01T00:00:00Z';
    }, 'source.inspectedTo'],
    ['from equal to to', (c) => {
      c.source.inspectedFrom = '2026-11-01T00:00:00Z'; c.source.inspectedTo = '2026-11-01T00:00:00Z';
    }, 'source.inspectedTo'],
    ['unknown result', (c) => { c.select.results = ['maybe']; }, 'select.results.0'],
    ['empty results', (c) => { c.select.results = []; }, 'select.results'],
    ['unknown image kind', (c) => { c.select.imageKinds = ['thumbnail']; }, 'select.imageKinds.0'],
    ['empty defect type', (c) => { c.select.defectTypes = ['']; }, 'select.defectTypes.0'],
    ['select missing', (c) => { delete c.select; }, 'select'],
    ['template missing', (c) => { delete c.layout.keyTemplate; }, 'layout.keyTemplate'],
    ['template too long', (c) => { c.layout.keyTemplate = `${'a'.repeat(250)}{image.id}`; }, 'layout.keyTemplate'],
    ['template with an unknown placeholder', (c) => { c.layout.keyTemplate = '{record.operator}/{image.id}'; }, 'layout.keyTemplate'],
    ['template without image.id', (c) => { c.layout.keyTemplate = '{session.name}/{record.id}'; }, 'layout.keyTemplate'],
    ['connectionId missing', (c) => { delete c.destination.connectionId; }, 'destination.connectionId'],
    ['prefix with a leading /', (c) => { c.destination.prefix = '/inspections'; }, 'destination.prefix'],
    ['prefix with a trailing /', (c) => { c.destination.prefix = 'inspections/'; }, 'destination.prefix'],
    ['prefix with ..', (c) => { c.destination.prefix = 'a/../b'; }, 'destination.prefix'],
    ['prefix with //', (c) => { c.destination.prefix = 'a//b'; }, 'destination.prefix'],
    ['prefix with a space', (c) => { c.destination.prefix = 'my exports'; }, 'destination.prefix'],
    ['onMissingImage unknown', (c) => { c.onMissingImage = 'ignore'; }, 'onMissingImage'],
    ['maxAttempts 0', (c) => { c.retry.maxAttempts = 0; }, 'retry.maxAttempts'],
    ['maxAttempts 11', (c) => { c.retry.maxAttempts = 11; }, 'retry.maxAttempts'],
    ['maxAttempts not an integer', (c) => { c.retry.maxAttempts = 1.5; }, 'retry.maxAttempts'],
    ['baseDelayMs negative', (c) => { c.retry.baseDelayMs = -1; }, 'retry.baseDelayMs'],
    ['baseDelayMs too large', (c) => { c.retry.baseDelayMs = 60_001; }, 'retry.baseDelayMs'],
    ['concurrency 0', (c) => { c.concurrency = 0; }, 'concurrency'],
    ['concurrency 17', (c) => { c.concurrency = 17; }, 'concurrency'],
    ['concurrency as a string', (c) => { c.concurrency = '4'; }, 'concurrency'],
  ])('rejects %s', (_label, mutate, expectedPath) => {
    const errors = errorsOf(aWith(mutate));
    expect(errors.map((e) => e.path)).toContain(expectedPath);
  });

  it.each([
    ['from before to', { inspectedFrom: '2026-11-01T00:00:00Z', inspectedTo: '2026-11-02T00:00:00Z' }],
    ['only from', { inspectedFrom: '2026-11-01T00:00:00Z' }],
    ['an offset', { inspectedFrom: '2026-11-01T00:00:00+05:30' }],
    ['milliseconds', { inspectedTo: '2026-11-01T00:00:00.000Z' }],
  ])('accepts a date range with %s', (_label, range) => {
    expect(parseConfig(aWith((c) => { Object.assign(c.source, range); })).ok).toBe(true);
  });

  it.each([
    ['a nested prefix', (c: Record<string, any>) => { c.destination.prefix = 'exports/acme_v2.1'; }],
    ['an empty prefix', (c: Record<string, any>) => { c.destination.prefix = ''; }],
    ['limits at the top of each range', (c: Record<string, any>) => {
      c.retry = { maxAttempts: 10, baseDelayMs: 60_000 }; c.concurrency = 16; c.name = 'a'.repeat(64);
    }],
    ['limits at the bottom of each range', (c: Record<string, any>) => {
      c.retry = { maxAttempts: 1, baseDelayMs: 0 }; c.concurrency = 1; c.name = 'a';
    }],
    ['session and defect filters', (c: Record<string, any>) => {
      c.source.sessionIds = ['S-101']; c.select.defectTypes = ['scratch'];
    }],
  ])('accepts %s', (_label, mutate) => {
    expect(parseConfig(aWith(mutate)).ok).toBe(true);
  });

  it.each([['null', null], ['a string', 'config'], ['an array', []], ['a number', 7]])(
    'rejects %s as a whole config',
    (_label, input) => {
      expect(errorsOf(input).length).toBeGreaterThan(0);
    },
  );

  it('returns every mistake at once', () => {
    const errors = errorsOf(aWith((c) => {
      c.name = 'Bad Name';
      c.source.workspaceIds = [];
      c.concurrency = 99;
      c.extra = true;
    }));
    expect(errors.map((e) => e.path).sort()).toEqual(['concurrency', 'extra', 'name', 'source.workspaceIds']);
  });
});
