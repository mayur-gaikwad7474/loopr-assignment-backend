import { z } from 'zod';
import type { ConfigError, ExportConfig } from '../types';
import { validateTemplate } from '../utils/keyTemplate';

/**
 * The shape of an export config (story.md, appendix F). This checks shape and
 * fills in defaults only. Checks that need the database (does this workspace or
 * connection belong to the tenant?) come later, in validateConfig.
 *
 * Every object is strict: an unknown field is an error, so a typo such as
 * "imageKind" is reported instead of silently meaning "no filter".
 */

const DEFAULT_RETRY = { maxAttempts: 3, baseDelayMs: 200 } as const;
const DEFAULT_CONCURRENCY = 4;

const nonEmptyString = z.string().min(1, { error: 'must not be empty' });
const isoDateTime = z.iso.datetime({ offset: true, error: 'must be an ISO date-time such as 2026-11-01T08:00:00Z' });
/** An optional filter list: omitted means "no filter"; empty is refused because it would match nothing. */
const filterList = <T extends z.ZodType>(item: T) =>
  z.array(item).min(1, { error: 'must not be empty; omit the field to mean "no filter"' }).optional();

const keyTemplate = z
  .string()
  .max(256, { error: 'must be at most 256 characters' })
  .superRefine((template, ctx) => {
    for (const problem of validateTemplate(template)) ctx.addIssue({ code: 'custom', message: problem });
  });

const prefix = z
  .string()
  .superRefine((value, ctx) => {
    const problem = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (!/^[A-Za-z0-9._\-/]*$/.test(value)) problem('may only use A-Z a-z 0-9 . _ - /');
    if (value.includes('..')) problem('must not contain ".."');
    if (value.startsWith('/') || value.endsWith('/')) problem('must not start or end with /');
    if (value.includes('//')) problem('must not contain "//"');
    if (value.split('/').includes('.')) problem('must not contain a folder named "."');
  })
  .default('');

const intInRange = (min: number, max: number) =>
  z.number().int({ error: 'must be a whole number' })
    .min(min, { error: `must be between ${min} and ${max}` })
    .max(max, { error: `must be between ${min} and ${max}` });

export const exportConfigSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9-]{1,64}$/, { error: 'must be 1 to 64 characters from a-z, 0-9 and -' }),
  source: z.strictObject({
    workspaceIds: z.array(nonEmptyString).min(1, { error: 'must name at least one workspace' }),
    sessionIds: filterList(nonEmptyString),
    inspectedFrom: isoDateTime.optional(),
    inspectedTo: isoDateTime.optional(),
  }),
  select: z.strictObject({
    results: filterList(z.enum(['pass', 'fail'])),
    imageKinds: filterList(z.enum(['raw', 'annotated'])),
    defectTypes: filterList(nonEmptyString),
  }),
  layout: z.strictObject({ keyTemplate }),
  destination: z.strictObject({ connectionId: nonEmptyString, prefix }),
  onMissingImage: z.enum(['skip', 'fail']).default('skip'),
  retry: z
    .strictObject({
      maxAttempts: intInRange(1, 10).default(DEFAULT_RETRY.maxAttempts),
      baseDelayMs: intInRange(0, 60_000).default(DEFAULT_RETRY.baseDelayMs),
    })
    .default({ ...DEFAULT_RETRY }),
  concurrency: intInRange(1, 16).default(DEFAULT_CONCURRENCY),
});

export type ConfigResult = { ok: true; config: ExportConfig } | { ok: false; errors: ConfigError[] };

function joinPath(path: readonly PropertyKey[]): string {
  return path.map(String).join('.');
}

/** The raw input's value at a path, or undefined if any step is missing. */
function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let value = input;
  for (const key of path) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<PropertyKey, unknown>)[key];
  }
  return value;
}

/**
 * Turns Zod issues into ConfigErrors; an unknown field gets one error naming
 * that field. A missing field is told apart from a wrong value by looking at
 * the raw input: Zod 4 does not put the input on its issues by default.
 */
function toConfigErrors(issues: readonly z.core.$ZodIssue[], input: unknown): ConfigError[] {
  const errors: ConfigError[] = [];
  for (const issue of issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        errors.push({ path: joinPath([...issue.path, key]), message: 'unknown field' });
      }
    } else if (issue.code === 'invalid_type' && valueAt(input, issue.path) === undefined) {
      errors.push({ path: joinPath(issue.path), message: 'is required' });
    } else {
      errors.push({ path: joinPath(issue.path), message: issue.message });
    }
  }
  return errors;
}

/** Cross-field rule, checked on the raw input so it is reported together with every other mistake. */
function dateRangeErrors(input: unknown): ConfigError[] {
  const source = (input as { source?: { inspectedFrom?: unknown; inspectedTo?: unknown } } | null)?.source;
  const from = source?.inspectedFrom;
  const to = source?.inspectedTo;
  if (typeof from !== 'string' || typeof to !== 'string') return [];
  if (!isoDateTime.safeParse(from).success || !isoDateTime.safeParse(to).success) return [];
  return Date.parse(from) < Date.parse(to)
    ? []
    : [{ path: 'source.inspectedTo', message: 'must be after source.inspectedFrom' }];
}

/**
 * Checks the shape of an export config and fills in defaults. Returns every
 * problem at once, so a customer can fix them all in one go. Never throws.
 */
export function parseConfig(input: unknown): ConfigResult {
  const parsed = exportConfigSchema.safeParse(input);
  const errors = [...(parsed.success ? [] : toConfigErrors(parsed.error.issues, input)), ...dateRangeErrors(input)];
  if (!parsed.success || errors.length > 0) return { ok: false, errors };
  const config: ExportConfig = parsed.data;
  return { ok: true, config };
}
