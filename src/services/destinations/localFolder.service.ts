import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { Destination, ObjectInfo } from '../../types/destination.types';
import { DestinationUnavailableError } from '../../utils/errors';
import { isSafeFolderName, resolveInside } from '../../utils/safePath';

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Marks an error as coming from the destination side, as opposed to the source stream. */
class DestinationWriteFailure {
  constructor(readonly cause: unknown) {}
}

/**
 * A simulated customer bucket: a folder on the local disk.
 * An object lives at <destRoot>/<root>/<key> (appendix H).
 *
 * Writes go to a temporary file in the same folder, are flushed to disk, and are
 * then renamed to the final key. A rename within one folder is atomic, so a reader
 * sees either the old object or the complete new one, never a partial file, and a
 * crash mid-write leaves nothing under the real key.
 */
export class LocalFolderDestination implements Destination {
  private readonly destRoot: string;
  private readonly root: string;
  private readonly bucket: string;

  constructor(opts: { destRoot: string; root: string }) {
    this.destRoot = opts.destRoot;
    this.root = opts.root;
    this.bucket = path.join(opts.destRoot, opts.root);
  }

  async stat(key: string): Promise<ObjectInfo | null> {
    const file = this.fileFor(key);

    // The bucket itself: missing means "nothing stored yet"; anything odd means unusable.
    try {
      const bucket = await stat(this.bucket);
      if (!bucket.isDirectory()) throw this.unavailable('is not a folder');
    } catch (error) {
      if (error instanceof DestinationUnavailableError) throw error;
      if (codeOf(error) === 'ENOENT') return null;
      throw this.unavailable(describe(error));
    }

    try {
      const info = await stat(file);
      if (!info.isFile()) return null;
    } catch (error) {
      const code = codeOf(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw this.unavailable(describe(error));
    }

    // A folder has no stored checksum, so read the object once to compute it.
    // A real object store would return a checksum from its metadata instead.
    try {
      const hash = createHash('sha256');
      let sizeBytes = 0;
      for await (const chunk of createReadStream(file)) {
        hash.update(chunk as Buffer);
        sizeBytes += (chunk as Buffer).length;
      }
      return { sha256: hash.digest('hex'), sizeBytes };
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return null; // replaced or removed while reading
      throw this.unavailable(describe(error));
    }
  }

  async put(key: string, body: Readable): Promise<ObjectInfo> {
    let file: string;
    try {
      file = this.fileFor(key);
      await this.ensureFolder(path.dirname(file));
    } catch (error) {
      body.destroy();
      throw error;
    }

    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    let handle: FileHandle | undefined;
    try {
      handle = await open(temp, 'wx').catch((error: unknown) => {
        throw new DestinationWriteFailure(error);
      });

      const hash = createHash('sha256');
      let sizeBytes = 0;
      // Reading `body` throws source errors; writing throws DestinationWriteFailure.
      for await (const chunk of body) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        hash.update(buffer);
        sizeBytes += buffer.length;
        await writeAll(handle, buffer);
      }

      await handle.sync().catch((error: unknown) => {
        throw new DestinationWriteFailure(error);
      });
      await handle.close();
      handle = undefined;
      await rename(temp, file).catch((error: unknown) => {
        throw new DestinationWriteFailure(error);
      });
      return { sha256: hash.digest('hex'), sizeBytes };
    } catch (error) {
      body.destroy();
      await handle?.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
      if (error instanceof DestinationWriteFailure) {
        throw this.unavailable(`writing ${JSON.stringify(key)} failed: ${describe(error.cause)}`);
      }
      throw error; // from the source stream: passed through unchanged
    }
  }

  /** The absolute path for a key, or KeyOutsideRootError; DestinationUnavailableError for a bad root. */
  private fileFor(key: string): string {
    if (!isSafeFolderName(this.root)) {
      throw this.unavailable(`connection root ${JSON.stringify(this.root)} is not one valid folder name`);
    }
    return resolveInside(this.destRoot, this.root, key);
  }

  /** Creates the bucket and the key's folders. The bucket is created on first use (a simplification). */
  private async ensureFolder(folder: string): Promise<void> {
    try {
      await mkdir(folder, { recursive: true });
    } catch (error) {
      throw this.unavailable(`cannot create folder for the object: ${describe(error)}`);
    }
  }

  private unavailable(reason: string): DestinationUnavailableError {
    return new DestinationUnavailableError(`destination ${JSON.stringify(this.root)} is unavailable: ${reason}`);
  }
}

async function writeAll(handle: FileHandle, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    try {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
      offset += bytesWritten;
    } catch (error) {
      throw new DestinationWriteFailure(error);
    }
  }
}
