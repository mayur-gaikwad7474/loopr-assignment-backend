import { open } from 'node:fs/promises';
import { PassThrough, type Readable } from 'node:stream';
import type { OpenedImage } from '../../types/storage.types';
import { ImageNotFoundError, ImageUnavailableError } from '../../utils/errors';

/** Error codes that mean "there is no file here". Anything else may pass on a retry. */
const NOT_FOUND_CODES = new Set(['ENOENT', 'ENOTDIR']);

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Re-emits a stream's errors as ImageUnavailableError: once a file is open, a
 * failure while reading it is temporary, never "the image does not exist".
 */
export function mapStreamErrors(source: Readable, tenantId: string, where: string): Readable {
  const out = new PassThrough();
  // Not stream.pipeline: it would destroy `out` with the original error first.
  source.once('error', (error: unknown) => {
    out.destroy(new ImageUnavailableError(`reading image ${where} of tenant ${tenantId} failed: ${describe(error)}`));
  });
  // If the reader gives up early, release the file.
  out.once('close', () => {
    if (!source.destroyed) source.destroy();
  });
  source.pipe(out);
  return out;
}

/**
 * Opens a local file as an image. A missing file raises ImageNotFoundError; any
 * other problem (a folder in its place, no permission, too many open files, an
 * I/O error) raises ImageUnavailableError.
 */
export async function openLocalImage(file: string, tenantId: string, where: string): Promise<OpenedImage> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && NOT_FOUND_CODES.has(code)) {
      throw new ImageNotFoundError(`image ${where} of tenant ${tenantId} does not exist`);
    }
    throw new ImageUnavailableError(`opening image ${where} of tenant ${tenantId} failed: ${describe(error)}`);
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new ImageUnavailableError(`image ${where} of tenant ${tenantId} is not a regular file`);
    }
    const stream = handle.createReadStream(); // closes the handle when done or destroyed
    return { stream: mapStreamErrors(stream, tenantId, where), sizeBytes: stats.size };
  } catch (error) {
    await handle.close().catch(() => undefined);
    if (error instanceof ImageUnavailableError) throw error;
    throw new ImageUnavailableError(`opening image ${where} of tenant ${tenantId} failed: ${describe(error)}`);
  }
}
