import path from 'node:path';
import { KeyOutsideRootError } from './errors';

/** True when `name` can be used as exactly one folder: not empty, not "." or "..", no separators or null bytes. */
export function isSafeFolderName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
}

function assertSafeSegment(segment: string, what: string): void {
  if (!isSafeFolderName(segment)) {
    throw new KeyOutsideRootError(`${what} ${JSON.stringify(segment)} is not a valid folder name`);
  }
}

/**
 * Returns the absolute path of `relative` inside `<root>/<tenantFolder>`, or throws
 * KeyOutsideRootError if the result would be outside that folder (through "..",
 * an absolute path, a null byte, or a bad tenant ID) or would be the folder itself.
 */
export function resolveInside(root: string, tenantFolder: string, relative: string): string {
  assertSafeSegment(tenantFolder, 'tenant ID');
  const base = path.resolve(root, tenantFolder);
  if (relative.includes('\0')) {
    throw new KeyOutsideRootError(`path ${JSON.stringify(relative)} contains a null byte`);
  }
  const full = path.resolve(base, relative);
  const inside = path.relative(base, full);
  if (inside === '' || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
    throw new KeyOutsideRootError(`path ${JSON.stringify(relative)} is outside the folder of ${tenantFolder}`);
  }
  return full;
}
