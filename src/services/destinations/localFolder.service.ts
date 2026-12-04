import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { Destination, ObjectInfo } from '../../types/destination.types';
import { DestinationUnavailableError, errorCode, KeyRejectedError } from '../../utils/errors';
import { isSafeFolderName, resolveInside } from '../../utils/safePath';

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/**
 * File system errors that are about one key, not about the bucket: a name that
 * is too long, or a file or folder already in the key's way. Retrying them, or
 * pausing the run for them, would never help.
 */
const KEY_ERROR_CODES = new Set(['ENAMETOOLONG', 'EEXIST', 'ENOTDIR', 'EISDIR', 'ENOTEMPTY']);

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
 *
 * Error messages name the key and an error code, never the file system's own
 * text: that holds this server's absolute paths, and these messages reach the
 * API. The original error is kept as `cause` for the server log.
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
      if (!bucket.isDirectory()) throw this.unavailable('it is not a folder');
    } catch (error) {
      if (error instanceof DestinationUnavailableError) throw error;
      if (codeOf(error) === 'ENOENT') return null;
      throw this.unavailable(`it cannot be read (${errorCode(error)})`, error);
    }

    try {
      const info = await stat(file);
      if (!info.isFile()) return null;
    } catch (error) {
      const code = codeOf(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      if (code === 'ENAMETOOLONG') throw this.rejected(key, error);
      throw this.unavailable(`looking up ${JSON.stringify(key)} failed (${errorCode(error)})`, error);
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
      throw this.unavailable(`reading ${JSON.stringify(key)} failed (${errorCode(error)})`, error);
    }
  }

  async put(key: string, body: Readable): Promise<ObjectInfo> {
    let file: string;
    try {
      file = this.fileFor(key);
      await this.ensureFolder(key, path.dirname(file));
    } catch (error) {
      body.destroy();
      throw error;
    }

    // A short fixed-length name: the key's own file name may use the full length the file system allows.
    const temp = path.join(path.dirname(file), `.tmp-${randomUUID()}`);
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
      // close() can report a write error that was held back until now.
      const closing = handle;
      handle = undefined;
      await closing.close().catch((error: unknown) => {
        throw new DestinationWriteFailure(error);
      });
      await rename(temp, file).catch((error: unknown) => {
        throw new DestinationWriteFailure(error);
      });
      return { sha256: hash.digest('hex'), sizeBytes };
    } catch (error) {
      body.destroy();
      await handle?.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
      if (error instanceof DestinationWriteFailure) {
        if (KEY_ERROR_CODES.has(codeOf(error.cause) ?? '')) throw this.rejected(key, error.cause);
        throw this.unavailable(`writing ${JSON.stringify(key)} failed (${errorCode(error.cause)})`, error.cause);
      }
      throw error; // from the source stream: passed through unchanged
    }
  }

  /** The absolute path for a key, or KeyOutsideRootError; DestinationUnavailableError for a bad root. */
  private fileFor(key: string): string {
    if (!isSafeFolderName(this.root)) {
      throw this.unavailable(`its root ${JSON.stringify(this.root)} is not one valid folder name`);
    }
    return resolveInside(this.destRoot, this.root, key);
  }

  /**
   * Creates the key's folders, and with them the bucket on first use (a
   * simplification). One call when all is well. When it fails because a name is
   * too long or a file sits where a folder is needed, that is the key's problem
   * if the bucket itself is usable, and a destination problem if it is not.
   */
  private async ensureFolder(key: string, folder: string): Promise<void> {
    try {
      await mkdir(folder, { recursive: true });
    } catch (error) {
      if (KEY_ERROR_CODES.has(codeOf(error) ?? '') && (await this.bucketIsUsable())) throw this.rejected(key, error);
      throw this.unavailable(`creating the folder for ${JSON.stringify(key)} failed (${errorCode(error)})`, error);
    }
  }

  /** True when the bucket folder exists or can be created. Only asked after a failure. */
  private async bucketIsUsable(): Promise<boolean> {
    try {
      await mkdir(this.bucket, { recursive: true });
      return (await stat(this.bucket)).isDirectory();
    } catch {
      return false;
    }
  }

  private unavailable(reason: string, cause?: unknown): DestinationUnavailableError {
    return new DestinationUnavailableError(`destination ${JSON.stringify(this.root)} is unavailable: ${reason}`, { cause });
  }

  private rejected(key: string, cause: unknown): KeyRejectedError {
    const why = codeOf(cause) === 'ENAMETOOLONG' ? 'a name in it is too long' : 'a file or folder is in its way';
    return new KeyRejectedError(`the destination cannot store the key ${JSON.stringify(key)}: ${why} (${errorCode(cause)})`, { cause });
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
