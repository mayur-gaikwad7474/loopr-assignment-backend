import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDestination, isRegisteredDestinationType,
} from '../src/services/destinations/destinationRegistry.service';
import { LocalFolderDestination } from '../src/services/destinations/localFolder.service';
import type { Connection } from '../src/types';
import type { Destination } from '../src/types/destination.types';
import { DestinationUnavailableError, KeyOutsideRootError, KeyRejectedError } from '../src/utils/errors';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const body = (bytes: Buffer) => Readable.from([bytes]);

/** Every file under a folder, as paths relative to it (temporary files included). */
async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .sort();
}

/** A source that sends some bytes, then fails, like an image read that breaks halfway. */
function failingSource(error: Error): Readable {
  let sent = false;
  return new Readable({
    read() {
      if (!sent) {
        sent = true;
        this.push(Buffer.alloc(64 * 1024, 1));
        return;
      }
      this.destroy(error);
    },
  });
}

let destRoot: string;
let bucket: string;
let dest: Destination;

beforeEach(async () => {
  destRoot = await mkdtemp(path.join(os.tmpdir(), 'loopr-dest-'));
  bucket = path.join(destRoot, 'acme-bucket');
  dest = new LocalFolderDestination({ destRoot, root: 'acme-bucket' });
});

afterEach(async () => {
  await chmod(bucket, 0o755).catch(() => undefined);
  await rm(destRoot, { recursive: true, force: true });
});

describe('put and stat', () => {
  it('agree on checksum and size, and the bytes arrive intact', async () => {
    const bytes = Buffer.from('an inspection image '.repeat(100));
    const put = await dest.put('inspections/S-101/img-0004-ann.jpg', body(bytes));
    expect(put).toEqual({ sha256: sha256(bytes), sizeBytes: bytes.length });
    expect(await dest.stat('inspections/S-101/img-0004-ann.jpg')).toEqual(put);
    expect((await readFile(path.join(bucket, 'inspections/S-101/img-0004-ann.jpg'))).equals(bytes)).toBe(true);
  });

  it('stores an object at <destRoot>/<connection root>/<key> (appendix H)', async () => {
    await dest.put('a/b/c.jpg', body(Buffer.from('x')));
    expect(await listFiles(destRoot)).toEqual(['acme-bucket/a/b/c.jpg']);
  });

  it('streams a large body without problems', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 7);
    const chunks = Array.from({ length: 8 }, () => chunk); // 8 MB in 1 MB pieces
    const put = await dest.put('big.bin', Readable.from(chunks));
    expect(put).toEqual({ sha256: sha256(Buffer.concat(chunks)), sizeBytes: 8 * 1024 * 1024 });
  });

  it('stores an empty body as an empty object', async () => {
    const put = await dest.put('empty.jpg', Readable.from([]));
    expect(put).toEqual({ sha256: sha256(Buffer.alloc(0)), sizeBytes: 0 });
    expect(await dest.stat('empty.jpg')).toEqual(put);
  });

  it.each([
    ['a key that was never written', 'nope.jpg'],
    ['a key in a folder that does not exist', 'no/such/folder/x.jpg'],
  ])('stat of %s returns null', async (_label, key) => {
    expect(await dest.stat(key)).toBeNull();
  });

  it('stat returns null before the bucket folder exists', async () => {
    expect(await dest.stat('anything.jpg')).toBeNull();
  });

  it('stat of a key whose path runs through a file returns null', async () => {
    await dest.put('a.jpg', body(Buffer.from('x')));
    expect(await dest.stat('a.jpg/b.jpg')).toBeNull();
  });

  it('stat of a folder returns null: it is not an object', async () => {
    await dest.put('folder/x.jpg', body(Buffer.from('x')));
    expect(await dest.stat('folder')).toBeNull();
  });
});

describe('safe writes', () => {
  it('a source that fails halfway leaves no file under the key and no temporary file', async () => {
    const sourceError = new Error('image read broke halfway');
    const error = await dest.put('inspections/S-101/x.jpg', failingSource(sourceError)).catch((e: unknown) => e);
    expect(error).toBe(sourceError); // passed through unchanged
    expect(await dest.stat('inspections/S-101/x.jpg')).toBeNull();
    expect(await listFiles(destRoot)).toEqual([]);
  });

  it('while a write is in progress, nothing is visible under the final key', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    async function* slowSource() {
      yield Buffer.from('first half, ');
      await gate; // the write is now half done
      yield Buffer.from('second half');
    }
    const writing = dest.put('S-101/slow.jpg', Readable.from(slowSource()));

    // Wait until the first half has reached the disk under a temporary name. The
    // loop ends as soon as the file shows; the high limit only guards against
    // hanging, so a busy machine cannot make this test fail.
    for (let i = 0; i < 20_000 && (await listFiles(bucket)).length === 0; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const during = await listFiles(bucket);
    expect(during).toHaveLength(1);
    expect(during[0]).not.toBe('S-101/slow.jpg');
    expect(during[0]).toMatch(/^S-101\/\.tmp-[0-9a-f-]{36}$/);
    expect(await dest.stat('S-101/slow.jpg')).toBeNull();

    release();
    await writing;
    expect(await listFiles(bucket)).toEqual(['S-101/slow.jpg']);
    expect(await readFile(path.join(bucket, 'S-101/slow.jpg'), 'utf8')).toBe('first half, second half');
  });

  it('a failed rewrite keeps the old object untouched', async () => {
    const original = Buffer.from('the good copy');
    await dest.put('x.jpg', body(original));
    await expect(dest.put('x.jpg', failingSource(new Error('boom')))).rejects.toThrow('boom');
    expect((await readFile(path.join(bucket, 'x.jpg'))).equals(original)).toBe(true);
    expect(await listFiles(destRoot)).toEqual(['acme-bucket/x.jpg']);
  });

  it('writing the same key twice leaves one file, with the second content', async () => {
    await dest.put('S-101/x.jpg', body(Buffer.from('first')));
    const second = await dest.put('S-101/x.jpg', body(Buffer.from('second')));
    expect(await listFiles(destRoot)).toEqual(['acme-bucket/S-101/x.jpg']);
    expect(await readFile(path.join(bucket, 'S-101/x.jpg'), 'utf8')).toBe('second');
    expect(await dest.stat('S-101/x.jpg')).toEqual(second);
  });

  it('many writes of the same key at once leave one complete file', async () => {
    const bytes = Buffer.alloc(256 * 1024, 3);
    const results = await Promise.all(Array.from({ length: 10 }, () => dest.put('same.jpg', body(bytes))));
    expect(new Set(results.map((r) => r.sha256)).size).toBe(1);
    expect(await listFiles(destRoot)).toEqual(['acme-bucket/same.jpg']);
    expect(await dest.stat('same.jpg')).toEqual({ sha256: sha256(bytes), sizeBytes: bytes.length });
  });
});

describe('keys that try to leave the root raise KeyOutsideRootError', () => {
  it.each([
    ['../ into another bucket', '../globex-bucket/x.jpg'],
    ['../ in the middle', 'a/../../globex-bucket/x.jpg'],
    ['an absolute path', '/tmp/x.jpg'],
    ['an empty key (the bucket itself)', ''],
    ['a null byte', 'x.jpg\u0000.png'],
  ])('%s', async (_label, key) => {
    await expect(dest.put(key, body(Buffer.from('x')))).rejects.toBeInstanceOf(KeyOutsideRootError);
    await expect(dest.stat(key)).rejects.toBeInstanceOf(KeyOutsideRootError);
    expect(await listFiles(destRoot)).toEqual([]);
  });
});

describe('a key the destination cannot store raises KeyRejectedError, not DestinationUnavailableError', () => {
  it('a folder is in the way of the final key; the temporary file is removed', async () => {
    await mkdir(path.join(bucket, 'taken.jpg', 'inner'), { recursive: true });
    await writeFile(path.join(bucket, 'taken.jpg', 'inner', 'f'), 'x');
    await expect(dest.put('taken.jpg', body(Buffer.from('x')))).rejects.toBeInstanceOf(KeyRejectedError);
    expect(await listFiles(bucket)).toEqual(['taken.jpg/inner/f']);
  });

  it('a file is in the way of one of the key\'s folders', async () => {
    await dest.put('reports', body(Buffer.from('a file named reports')));
    await expect(dest.put('reports/2026/x.jpg', body(Buffer.from('x')))).rejects.toBeInstanceOf(KeyRejectedError);
    expect(await dest.stat('reports/2026/x.jpg')).toBeNull();
    expect(await listFiles(bucket)).toEqual(['reports']);
  });

  it('a folder name or a file name longer than the file system allows', async () => {
    const long = 'n'.repeat(300);
    await expect(dest.put(`${long}/x.jpg`, body(Buffer.from('x')))).rejects.toBeInstanceOf(KeyRejectedError);
    await expect(dest.put(`a/${long}.jpg`, body(Buffer.from('x')))).rejects.toBeInstanceOf(KeyRejectedError);
    await expect(dest.stat(`a/${long}.jpg`)).rejects.toBeInstanceOf(KeyRejectedError);
    expect(await listFiles(bucket)).toEqual([]);
  });

  it('the message names the key and a code, never a server path', async () => {
    const error = (await dest.put(`${'n'.repeat(300)}/x.jpg`, body(Buffer.from('x'))).then(() => null, (e: unknown) => e)) as Error;
    expect(error.message).toContain('ENAMETOOLONG');
    expect(error.message).not.toContain(destRoot);
  });

  it('a file name as long as the file system allows is stored: the temporary name does not add to it', async () => {
    const name = `${'n'.repeat(251)}.jpg`; // 255 bytes, the usual limit
    const stored = await dest.put(`S-101/${name}`, body(Buffer.from('fits')));
    expect(stored.sizeBytes).toBe(4);
    expect(await listFiles(bucket)).toEqual([`S-101/${name}`]);
  });

  it('the destination still works for other keys afterwards', async () => {
    await dest.put('blocker', body(Buffer.from('x')));
    await expect(dest.put('blocker/child.jpg', body(Buffer.from('x')))).rejects.toBeInstanceOf(KeyRejectedError);
    await expect(dest.put('fine/child.jpg', body(Buffer.from('ok')))).resolves.toMatchObject({ sizeBytes: 2 });
  });
});

describe('a destination that cannot be used raises DestinationUnavailableError', () => {
  it('the bucket root is a file', async () => {
    await writeFile(bucket, 'not a folder');
    await expect(dest.put('x.jpg', body(Buffer.from('x')))).rejects.toBeInstanceOf(DestinationUnavailableError);
    await expect(dest.stat('x.jpg')).rejects.toBeInstanceOf(DestinationUnavailableError);
  });

  it.each([['../escape'], [''], ['a/b'], ['..']])('the connection root %j is not one safe folder name', async (root) => {
    const bad = new LocalFolderDestination({ destRoot, root });
    await expect(bad.put('x.jpg', body(Buffer.from('x')))).rejects.toBeInstanceOf(DestinationUnavailableError);
    await expect(bad.stat('x.jpg')).rejects.toBeInstanceOf(DestinationUnavailableError);
  });

  it('an unusable destination names an error code, never a server path', async () => {
    await writeFile(bucket, 'not a folder');
    const error = (await dest.put('x.jpg', body(Buffer.from('x'))).then(() => null, (e: unknown) => e)) as Error;
    expect(error.message).not.toContain(destRoot);
    expect(error.message).toMatch(/\(E[A-Z]+\)/);
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(Error); // the full story, for the server log
  });

  // Root ignores file permissions, so this cannot be tested inside the Docker container.
  it.skipIf(process.getuid?.() === 0)('the bucket is read-only', async () => {
    await mkdir(bucket, { recursive: true });
    await chmod(bucket, 0o555);
    const source = body(Buffer.from('x'));
    await expect(dest.put('x.jpg', source)).rejects.toBeInstanceOf(DestinationUnavailableError);
    expect(source.destroyed).toBe(true); // the source is released, not left open
  });
});

describe('registry', () => {
  const connection: Connection = {
    _id: 'acme-bucket', tenantId: 'acme', type: 'local-folder',
    settings: { root: 'acme-bucket' }, secretRef: 'vault://acme/bucket',
  };

  it('maps a local-folder connection to a working destination', async () => {
    const d = createDestination(connection, { destRoot });
    const put = await d.put('k.jpg', body(Buffer.from('hello')));
    expect(await d.stat('k.jpg')).toEqual(put);
    expect(await listFiles(destRoot)).toEqual(['acme-bucket/k.jpg']);
  });

  it('knows which types are registered', () => {
    expect(isRegisteredDestinationType('local-folder')).toBe(true);
    expect(isRegisteredDestinationType('s3')).toBe(false);
    expect(isRegisteredDestinationType('toString')).toBe(false);
  });

  it('refuses an unknown type', () => {
    const s3 = { ...connection, type: 's3' } as unknown as Connection;
    expect(() => createDestination(s3, { destRoot })).toThrow(/unsupported destination type "s3"/);
  });
});
