import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InspectionRecordModel } from '../src/models/inspectionRecord.model';
import { mapStreamErrors } from '../src/services/storage/localFile.service';
import { createImageResolver } from '../src/services/storage/imageResolver.service';
import { imageBytes } from '../src/services/seed.service';
import type { ImageRef, InspectionRecord } from '../src/types';
import type { ImageSource } from '../src/types/storage.types';
import {
  ImageNotFoundError, ImageUnavailableError, KeyOutsideRootError,
} from '../src/utils/errors';
import { setupTestEnv, type TestEnv } from './helpers/testEnv';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Writes a file under the storage root, creating folders. */
async function put(root: string, relative: string, bytes: Buffer): Promise<void> {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
}

async function read(images: ImageSource, tenantId: string, ref: ImageRef) {
  const opened = await images.open(tenantId, ref);
  return { bytes: await buffer(opened.stream), sizeBytes: opened.sizeBytes };
}

describe('image resolver on hand-made storage', () => {
  let root: string;
  let images: ImageSource;
  const oldBytes = Buffer.from('legacy image bytes '.repeat(50));
  const newBytes = Buffer.from('content-addressed image bytes '.repeat(50));
  const newHash = sha256(newBytes);
  const v1: ImageRef = { scheme: 'v1', path: '2026/img-old.jpg' };
  const v2: ImageRef = { scheme: 'v2', key: `sha256/${newHash.slice(0, 2)}/${newHash}`, sha256: newHash, sizeBytes: newBytes.length };

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'loopr-resolver-'));
    images = createImageResolver({ storageRoot: root });
    // Layout from appendix H: legacy/<tenant>/<path> and blobs/<tenant>/<key>.
    await put(root, 'legacy/acme/2026/img-old.jpg', oldBytes);
    await put(root, `blobs/acme/${v2.scheme === 'v2' ? v2.key : ''}`, newBytes);
    await put(root, 'legacy/globex/2026/secret.jpg', Buffer.from('globex only'));
    await put(root, 'legacy/acme/2026/a-file', Buffer.from('not a folder'));
    await mkdir(path.join(root, 'legacy/acme/2026/is-a-folder.jpg'), { recursive: true });
    await mkdir(path.join(root, 'blobs/acme/sha256/ff/is-a-folder'), { recursive: true });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe('both reference formats return the right bytes (fix.md test 10)', () => {
    it('v1 reads legacy/<tenant>/<path>', async () => {
      const { bytes, sizeBytes } = await read(images, 'acme', v1);
      expect(bytes.equals(oldBytes)).toBe(true);
      expect(sizeBytes).toBe(oldBytes.length);
    });

    it('v2 reads blobs/<tenant>/<key>', async () => {
      const { bytes, sizeBytes } = await read(images, 'acme', v2);
      expect(bytes.equals(newBytes)).toBe(true);
      expect(sha256(bytes)).toBe(newHash);
      expect(sizeBytes).toBe(newBytes.length);
    });

    it('the same reference under another tenant is a different file', async () => {
      await expect(images.open('globex', v1)).rejects.toBeInstanceOf(ImageNotFoundError);
    });
  });

  describe('a reference to nothing raises ImageNotFoundError', () => {
    it.each<[string, string, ImageRef]>([
      ['v1 file missing', 'acme', { scheme: 'v1', path: '2026/nope.jpg' }],
      ['v1 folder missing', 'acme', { scheme: 'v1', path: '1999/nope.jpg' }],
      ['v1 unknown tenant', 'initech', v1],
      ['v1 path through a file', 'acme', { scheme: 'v1', path: '2026/a-file/x.jpg' }],
      ['v2 blob missing', 'acme', { scheme: 'v2', key: 'sha256/00/00ff', sha256: '0'.repeat(64), sizeBytes: 1 }],
    ])('%s', async (_label, tenantId, ref) => {
      const error = await images.open(tenantId, ref).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ImageNotFoundError);
      // The message reaches the ledger and the API, so it names no tenant folder, path or reference.
      expect((error as Error).message).toBe('the image does not exist in storage');
    });
  });

  describe('any other read error raises ImageUnavailableError', () => {
    it.each<[string, ImageRef]>([
      ['v1: a folder where the file should be', { scheme: 'v1', path: '2026/is-a-folder.jpg' }],
      ['v2: a folder where the file should be', { scheme: 'v2', key: 'sha256/ff/is-a-folder', sha256: 'f'.repeat(64), sizeBytes: 1 }],
    ])('%s', async (_label, ref) => {
      await expect(images.open('acme', ref)).rejects.toBeInstanceOf(ImageUnavailableError);
    });

    // Root ignores file permissions, so this cannot be tested inside the Docker container.
    it.skipIf(process.getuid?.() === 0)('a file that cannot be read', async () => {
      await put(root, 'legacy/acme/2026/locked.jpg', Buffer.from('locked'));
      await chmod(path.join(root, 'legacy/acme/2026/locked.jpg'), 0o000);
      try {
        await expect(images.open('acme', { scheme: 'v1', path: '2026/locked.jpg' }))
          .rejects.toBeInstanceOf(ImageUnavailableError);
      } finally {
        await chmod(path.join(root, 'legacy/acme/2026/locked.jpg'), 0o644);
      }
    });

    it('an error while streaming becomes ImageUnavailableError', async () => {
      const failing = new Readable({
        read() {
          this.push(Buffer.from('first part'));
          this.destroy(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }));
        },
      });
      const mapped = mapStreamErrors(failing);
      const error = await buffer(mapped).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ImageUnavailableError);
      expect((error as Error).message).toMatch(/EIO/);
    });
  });

  describe('a reference that tries to leave the tenant folder raises KeyOutsideRootError', () => {
    it.each<[string, string, ImageRef]>([
      ['v1 ../ into another tenant', 'acme', { scheme: 'v1', path: '../globex/2026/secret.jpg' }],
      ['v1 ../ in the middle', 'acme', { scheme: 'v1', path: '2026/../../globex/2026/secret.jpg' }],
      ['v1 absolute path', 'acme', { scheme: 'v1', path: '/etc/passwd' }],
      ['v1 empty path (the folder itself)', 'acme', { scheme: 'v1', path: '' }],
      ['v1 null byte', 'acme', { scheme: 'v1', path: '2026/img-old.jpg\u0000.png' }],
      ['v2 ../ into legacy storage', 'acme', { scheme: 'v2', key: '../../legacy/acme/2026/img-old.jpg', sha256: 'a'.repeat(64), sizeBytes: 1 }],
      ['tenant ID with ../', '../legacy/globex', { scheme: 'v1', path: '2026/secret.jpg' }],
      ['tenant ID with a slash', 'acme/../globex', { scheme: 'v1', path: '2026/secret.jpg' }],
      ['empty tenant ID', '', { scheme: 'v1', path: 'globex/2026/secret.jpg' }],
    ])('%s', async (_label, tenantId, ref) => {
      await expect(images.open(tenantId, ref)).rejects.toBeInstanceOf(KeyOutsideRootError);
    });

    it('a ../ that stays inside the tenant folder is allowed', async () => {
      const { bytes } = await read(images, 'acme', { scheme: 'v1', path: '1999/../2026/img-old.jpg' });
      expect(bytes.equals(oldBytes)).toBe(true);
    });
  });

  it('refuses an unknown reference scheme', async () => {
    const ref = { scheme: 'v3', url: 'https://example.com/x.jpg' } as unknown as ImageRef;
    await expect(images.open('acme', ref)).rejects.toThrow(/unsupported image reference scheme "v3"/);
  });
});

describe('image resolver on the seeded data', () => {
  let env: TestEnv;
  let images: ImageSource;

  beforeAll(async () => {
    env = await setupTestEnv();
    await env.seed();
    images = createImageResolver({ storageRoot: env.storageRoot });
  });

  afterAll(async () => {
    await env.cleanup();
  });

  it('opens every seeded image with the right bytes, except the two missing ones', async () => {
    const opened: Record<'v1' | 'v2', number> = { v1: 0, v2: 0 };
    const notFound: string[] = [];
    for (const tenantId of ['acme', 'globex']) {
      const records = await InspectionRecordModel.find({ tenantId }).sort({ seq: 1 }).lean<InspectionRecord[]>();
      for (const record of records) {
        for (const image of record.images) {
          try {
            const { bytes } = await read(images, tenantId, image.ref);
            expect(bytes.equals(imageBytes(tenantId, image.imageId))).toBe(true);
            if (image.ref.scheme === 'v2') expect(sha256(bytes)).toBe(image.ref.sha256);
            opened[image.ref.scheme]++;
          } catch (error) {
            expect(error).toBeInstanceOf(ImageNotFoundError);
            notFound.push(image.imageId);
          }
        }
      }
    }
    expect(notFound.sort()).toEqual(['img-0008-ann', 'img-0028-ann']);
    expect(opened).toEqual({ v1: 31, v2: 87 });
  });
});
