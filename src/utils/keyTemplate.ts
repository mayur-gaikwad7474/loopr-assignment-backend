import type { ImageKind, Result } from '../types';
import { TemplateError } from './errors';

/**
 * Turns a naming template such as
 *   "{session.name}/{record.serialNumber}_{image.kind}_{image.id}.{image.ext}"
 * into a destination key such as
 *   "S-101/SN-1004_annotated_img-0004-ann.jpg".
 *
 * The template is customer data, not code: it can only use a fixed list of
 * placeholders, it cannot read or write anything, and it is checked before a run.
 */

export interface KeyContext {
  workspace: { id: string };
  session: { id: string; name: string };
  record: { id: string; serialNumber: string; result: Result; defectType: string | null; inspectedAt: Date };
  image: { id: string; kind: ImageKind; ext: string };
}

const VALUE_OF = {
  'workspace.id': (c: KeyContext) => c.workspace.id,
  'session.id': (c: KeyContext) => c.session.id,
  'session.name': (c: KeyContext) => c.session.name,
  'record.id': (c: KeyContext) => c.record.id,
  'record.serialNumber': (c: KeyContext) => c.record.serialNumber,
  'record.result': (c: KeyContext) => c.record.result,
  'record.defectType': (c: KeyContext) => c.record.defectType ?? 'none',
  'record.inspectedAt': (c: KeyContext, format?: string) => formatUtcDate(c.record.inspectedAt, format ?? DEFAULT_DATE_FORMAT),
  'image.id': (c: KeyContext) => c.image.id,
  'image.kind': (c: KeyContext) => c.image.kind,
  'image.ext': (c: KeyContext) => c.image.ext,
} as const satisfies Record<string, (c: KeyContext, format?: string) => string>;

type PlaceholderName = keyof typeof VALUE_OF;

export const ALLOWED_PLACEHOLDERS: readonly string[] = Object.freeze(Object.keys(VALUE_OF));

const DATE_PLACEHOLDER = 'record.inspectedAt';
const REQUIRED_PLACEHOLDER = 'image.id';
const DEFAULT_DATE_FORMAT = 'yyyyMMdd';
const DATE_TOKEN = /yyyy|MM|dd|HH|-|_/g;
const LITERAL_CHAR = /[A-Za-z0-9._\-/]/;
const UNSAFE_VALUE_CHAR = /[^A-Za-z0-9._-]/g;

type Part =
  | { type: 'text'; text: string }
  | { type: 'placeholder'; raw: string; name: string; format: string | undefined };

/** Splits a template into text and placeholders, collecting syntax problems. */
function tokenize(template: string): { parts: Part[]; problems: string[] } {
  const parts: Part[] = [];
  const problems: string[] = [];
  let text = '';
  let i = 0;

  while (i < template.length) {
    const ch = template[i]!;
    if (ch === '}') {
      problems.push(`"}" at position ${i} has no matching "{"`);
      i++;
      continue;
    }
    if (ch !== '{') {
      text += ch;
      i++;
      continue;
    }
    const close = template.indexOf('}', i + 1);
    const nextOpen = template.indexOf('{', i + 1);
    if (close === -1 || (nextOpen !== -1 && nextOpen < close)) {
      problems.push(`"{" at position ${i} is not closed`);
      i++;
      continue;
    }
    if (text) parts.push({ type: 'text', text });
    text = '';
    const body = template.slice(i + 1, close);
    const colon = body.indexOf(':');
    parts.push({
      type: 'placeholder',
      raw: `{${body}}`,
      name: colon === -1 ? body : body.slice(0, colon),
      format: colon === -1 ? undefined : body.slice(colon + 1),
    });
    i = close + 1;
  }
  if (text) parts.push({ type: 'text', text });
  return { parts, problems };
}

function isPlaceholderName(name: string): name is PlaceholderName {
  return Object.hasOwn(VALUE_OF, name);
}

/** Returns every problem with the template; an empty list means it is valid. */
export function validateTemplate(template: string): string[] {
  if (template.length === 0) return ['the template is empty'];

  const { parts, problems } = tokenize(template);
  let hasImageId = false;

  for (const part of parts) {
    if (part.type === 'text') {
      for (const ch of new Set(part.text)) {
        if (!LITERAL_CHAR.test(ch)) {
          problems.push(`character ${JSON.stringify(ch)} is not allowed outside placeholders; use A-Z a-z 0-9 . _ - /`);
        }
      }
      continue;
    }
    if (part.name === '') {
      problems.push(`${part.raw} is an empty placeholder`);
      continue;
    }
    if (!isPlaceholderName(part.name)) {
      problems.push(`${part.raw} is an unknown placeholder "${part.name}"; allowed: ${ALLOWED_PLACEHOLDERS.join(', ')}`);
      continue;
    }
    if (part.format !== undefined) {
      if (part.name !== DATE_PLACEHOLDER) {
        problems.push(`${part.raw}: a format is only allowed on ${DATE_PLACEHOLDER}`);
        continue;
      }
      if (part.format === '' || part.format.replace(DATE_TOKEN, '') !== '') {
        problems.push(`${part.raw}: the date format may only use yyyy, MM, dd, HH, - and _`);
        continue;
      }
    }
    if (part.name === REQUIRED_PLACEHOLDER) hasImageId = true;
  }

  if (template.includes('..')) problems.push('the template must not contain ".."');
  if (template.startsWith('/')) problems.push('the template must not start with /');
  if (template.endsWith('/')) problems.push('the template must not end with /');
  if (template.includes('//')) problems.push('the template must not contain "//"');
  // A folder named "." means "this folder", which no key may contain. A
  // placeholder never renders as ".", so only the literal text can produce one.
  const shape = parts.map((part) => (part.type === 'text' ? part.text : 'x')).join('');
  if (shape.split('/').includes('.')) problems.push('the template must not contain a folder named "."');
  if (!hasImageId) {
    problems.push(`the template must contain {${REQUIRED_PLACEHOLDER}}, so that two images never share a key`);
  }
  return problems;
}

/**
 * Makes a value safe to use inside one path segment: every character outside
 * A-Z a-z 0-9 . _ - becomes "_", so a value can never add a "/" and change the
 * folder. A value that is empty or only dots becomes "unknown", so it can never
 * be "." or "..".
 */
export function cleanValue(value: string): string {
  const cleaned = value.replace(UNSAFE_VALUE_CHAR, '_');
  return cleaned === '' || /^\.+$/.test(cleaned) ? 'unknown' : cleaned;
}

/** Formats a date in UTC using yyyy, MM, dd and HH. */
function formatUtcDate(date: Date, format: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return format.replace(DATE_TOKEN, (token) => {
    switch (token) {
      case 'yyyy': return String(date.getUTCFullYear()).padStart(4, '0');
      case 'MM': return pad(date.getUTCMonth() + 1);
      case 'dd': return pad(date.getUTCDate());
      case 'HH': return pad(date.getUTCHours());
      default: return token; // "-" or "_"
    }
  });
}

/**
 * Renders the key for one image, without the destination prefix.
 * Throws TemplateError if the template is invalid.
 */
export function renderKey(template: string, ctx: KeyContext): string {
  const problems = validateTemplate(template);
  if (problems.length > 0) {
    throw new TemplateError(`invalid key template ${JSON.stringify(template)}: ${problems.join('; ')}`);
  }

  let key = '';
  for (const part of tokenize(template).parts) {
    if (part.type === 'text') {
      key += part.text;
    } else if (isPlaceholderName(part.name)) {
      key += cleanValue(VALUE_OF[part.name](ctx, part.format));
    }
  }

  // Defence in depth: validation and cleaning should make this impossible.
  if (key.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new TemplateError(`key template ${JSON.stringify(template)} rendered an unsafe key ${JSON.stringify(key)}`);
  }
  return key;
}
