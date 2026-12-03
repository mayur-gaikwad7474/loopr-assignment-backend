import { describe, expect, it } from 'vitest';
import {
  ALLOWED_PLACEHOLDERS, cleanValue, renderKey, validateTemplate, type KeyContext,
} from '../src/utils/keyTemplate';
import { TemplateError } from '../src/utils/errors';

const TEMPLATE_A = '{session.name}/{record.serialNumber}_{image.kind}_{image.id}.{image.ext}';
const TEMPLATE_B = '{session.name}/{record.result}/{record.inspectedAt:yyyyMMdd}_{image.id}.{image.ext}';

/** A context shaped like the seed data (appendix K) for an acme record. */
function acmeContext(seq: number, kind: 'raw' | 'annotated'): KeyContext {
  const n = String(seq).padStart(4, '0');
  const sessions = ['S-101', 'S-102', 'S-103', 'S-201', 'S-202'];
  const session = sessions[Math.floor((seq - 1) / 8)]!;
  const fail = seq % 4 === 0;
  return {
    workspace: { id: seq <= 24 ? 'ws-plant-1' : 'ws-plant-2' },
    session: { id: session, name: session },
    record: {
      id: `R-${n}`,
      serialNumber: `SN-${1000 + seq}`,
      result: fail ? 'fail' : 'pass',
      defectType: fail ? (seq % 8 === 0 ? 'scratch' : 'dent') : null,
      inspectedAt: new Date(Date.parse('2026-11-01T08:00:00Z') + seq * 3_600_000),
    },
    image: { id: `img-${n}-${kind === 'raw' ? 'raw' : 'ann'}`, kind, ext: 'jpg' },
  };
}

function withRecord(overrides: Partial<KeyContext['record']>): KeyContext {
  const ctx = acmeContext(4, 'annotated');
  return { ...ctx, record: { ...ctx.record, ...overrides } };
}

describe('ALLOWED_PLACEHOLDERS', () => {
  it('is exactly the list in appendix F', () => {
    expect([...ALLOWED_PLACEHOLDERS].sort()).toEqual([
      'image.ext', 'image.id', 'image.kind',
      'record.defectType', 'record.id', 'record.inspectedAt', 'record.result', 'record.serialNumber',
      'session.id', 'session.name', 'workspace.id',
    ]);
  });
});

describe('renderKey: the sample templates give the keys in appendix L', () => {
  it.each([
    [4, 'S-101/SN-1004_annotated_img-0004-ann.jpg'],
    [8, 'S-101/SN-1008_annotated_img-0008-ann.jpg'],
    [12, 'S-102/SN-1012_annotated_img-0012-ann.jpg'],
    [16, 'S-102/SN-1016_annotated_img-0016-ann.jpg'],
    [20, 'S-103/SN-1020_annotated_img-0020-ann.jpg'],
    [24, 'S-103/SN-1024_annotated_img-0024-ann.jpg'],
  ])('config A, seq %i -> %s', (seq, key) => {
    expect(renderKey(TEMPLATE_A, acmeContext(seq, 'annotated'))).toBe(key);
  });

  it.each([
    [1, 'S-101/pass/20261101_img-0001-raw.jpg'],
    [16, 'S-102/fail/20261102_img-0016-raw.jpg'],
  ])('config B, seq %i -> %s', (seq, key) => {
    expect(renderKey(TEMPLATE_B, acmeContext(seq, 'raw'))).toBe(key);
  });

  it('gives the two sample configs different keys for the same image', () => {
    const ctx = acmeContext(16, 'raw');
    expect(renderKey(TEMPLATE_A, ctx)).not.toBe(renderKey(TEMPLATE_B, ctx));
  });
});

describe('renderKey: values', () => {
  it('renders every placeholder', () => {
    const ctx = acmeContext(8, 'annotated');
    expect(
      renderKey(
        '{workspace.id}/{session.id}/{record.id}_{record.result}_{record.defectType}_{image.kind}_{image.id}.{image.ext}',
        ctx,
      ),
    ).toBe('ws-plant-1/S-101/R-0008_fail_scratch_annotated_img-0008-ann.jpg');
  });

  it('renders a null defect type as "none"', () => {
    expect(renderKey('{record.defectType}/{image.id}', acmeContext(1, 'raw'))).toBe('none/img-0001-raw');
  });

  it('formats dates in UTC, with yyyyMMdd as the default', () => {
    // 23:30 UTC is already the next day in many time zones; the key must not care.
    const ctx = withRecord({ inspectedAt: new Date('2026-11-01T23:30:00Z') });
    expect(renderKey('{record.inspectedAt}/{image.id}', ctx)).toBe('20261101/img-0004-ann');
    expect(renderKey('{record.inspectedAt:yyyy-MM-dd_HH}/{image.id}', ctx)).toBe('2026-11-01_23/img-0004-ann');
    expect(renderKey('{record.inspectedAt:yyyy}/{record.inspectedAt:MM}/{image.id}', ctx)).toBe('2026/11/img-0004-ann');
  });

  it.each([
    ['../../etc/passwd'],
    ['a/b/c'],
    ['..'],
    ['/abs'],
    ['C:\\Windows\\system32'],
  ])('a value of %j cannot change the folder', (serialNumber) => {
    const key = renderKey('{session.name}/{record.serialNumber}/{image.id}.{image.ext}', withRecord({ serialNumber }));
    const segments = key.split('/');
    expect(segments).toHaveLength(3);
    expect(segments[0]).toBe('S-101');
    expect(segments[2]).toBe('img-0004-ann.jpg');
    expect(segments).not.toContain('..');
    expect(segments).not.toContain('.');
    expect(key.startsWith('/')).toBe(false);
  });
});

describe('renderKey: refuses an invalid template', () => {
  it.each([
    ['{record.operator}/{image.id}'],
    ['../{image.id}'],
    ['{session.name}'],
  ])('throws TemplateError for %j', (template) => {
    expect(() => renderKey(template, acmeContext(4, 'annotated'))).toThrow(TemplateError);
  });
});

describe('cleanValue', () => {
  it.each([
    ['SN-1004', 'SN-1004'],
    ['img_01.v2', 'img_01.v2'],
    ['a/b', 'a_b'],
    ['../x', '.._x'],
    ['a b\tc', 'a_b_c'],
    ['ünïcode', '_n_code'],
    ['', 'unknown'],
    ['.', 'unknown'],
    ['..', 'unknown'],
    ['...', 'unknown'],
    ['.hidden', '.hidden'],
  ])('%j -> %j', (input, output) => {
    expect(cleanValue(input)).toBe(output);
  });
});

describe('validateTemplate', () => {
  it('accepts both sample templates', () => {
    expect(validateTemplate(TEMPLATE_A)).toEqual([]);
    expect(validateTemplate(TEMPLATE_B)).toEqual([]);
  });

  it.each([
    ['unknown placeholder', '{record.operator}/{image.id}', /unknown placeholder.*record\.operator/i],
    ['format on a non-date placeholder', '{session.name:yyyy}/{image.id}', /format.*only.*record\.inspectedAt/i],
    ['bad date format', '{record.inspectedAt:yyyy/MM}/{image.id}', /format/i],
    ['empty date format', '{record.inspectedAt:}/{image.id}', /format/i],
    ['..', '{session.name}/../{image.id}', /\.\./],
    ['leading /', '/{session.name}/{image.id}', /start with \//i],
    ['trailing /', '{image.id}/', /end with \//i],
    ['//', '{session.name}//{image.id}', /\/\//],
    ['missing image.id', '{session.name}/{record.id}.{image.ext}', /image\.id/],
    ['image.id with a format only', '{image.id:yyyy}', /image\.id/],
    ['bad literal character', '{session.name} {image.id}', /character/i],
    ['unclosed placeholder', '{session.name/{image.id}', /\{/],
    ['stray closing brace', 'x}{image.id}', /\}/],
    ['empty placeholder', '{}/{image.id}', /empty/i],
    ['empty template', '', /empty/i],
  ])('reports %s', (_label, template, pattern) => {
    const problems = validateTemplate(template);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join('\n')).toMatch(pattern);
  });

  it('reports every problem at once', () => {
    const problems = validateTemplate('/{record.operator}/{session.name:yyyy}/..');
    expect(problems.length).toBeGreaterThanOrEqual(4); // leading /, unknown, format, .., missing image.id
  });
});
