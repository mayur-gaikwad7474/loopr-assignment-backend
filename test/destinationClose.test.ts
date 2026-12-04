import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalFolderDestination } from '../src/services/destinations/localFolder.service';
import { DestinationUnavailableError } from '../src/utils/errors';

/**
 * Finding 9: closing the temporary file can report a write error that was
 * deferred until then (EIO, or a full disk on a network file system). That is a
 * destination problem and must be reported as one.
 *
 * The file system is wrapped so that the next file opened for writing fails on
 * close. This lives in its own test file because the wrapper replaces
 * node:fs/promises for every import in the file.
 */
const failNextClose = vi.hoisted(() => ({ armed: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    if (failNextClose.armed && args[1] === 'wx') {
      failNextClose.armed = false;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
      };
    }
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

let destRoot: string;

beforeEach(async () => {
  destRoot = await mkdtemp(path.join(os.tmpdir(), 'loopr-close-'));
});

afterEach(async () => {
  await rm(destRoot, { recursive: true, force: true });
});

describe('finding 9: an error while closing the temporary file', () => {
  it('is a destination problem, and leaves nothing behind', async () => {
    const dest = new LocalFolderDestination({ destRoot, root: 'bucket' });
    failNextClose.armed = true;
    await expect(dest.put('a/photo.jpg', Readable.from([Buffer.from('bytes')]))).rejects.toBeInstanceOf(DestinationUnavailableError);
    expect(failNextClose.armed).toBe(false); // the wrapped close really ran
    expect(await readdir(path.join(destRoot, 'bucket', 'a'))).toEqual([]);

    // The next write is unaffected.
    await expect(dest.put('a/photo.jpg', Readable.from([Buffer.from('bytes')]))).resolves.toMatchObject({ sizeBytes: 5 });
  });
});
