import { open } from 'node:fs/promises';
import { PassThrough, type Readable } from 'node:stream';
import type { OpenedImage } from '../../types/storage.types';
import { errorCode, ImageNotFoundError, ImageUnavailableError } from '../../utils/errors';

/** Error codes that mean "there is no file here". Anything else may pass on a retry. */
const NOT_FOUND_CODES = new Set(['ENOENT', 'ENOTDIR']);

/*
 * The messages below carry an error code but never the file system's own text
 * or the storage reference: they are stored on the ledger, returned by the API
 * and written into the customer's manifest. The original error travels along as
 * `cause`, for the server log.
 */

/**
 * Re-emits a stream's errors as ImageUnavailableError: once a file is open, a
 * failure while reading it is temporary, never "the image does not exist".
 */
export function mapStreamErrors(source: Readable): Readable {
  const out = new PassThrough();
  // An error can arrive before anyone reads (the destination may still be
  // creating a folder). Without a listener Node would treat it as uncaught and
  // stop the whole process. The stream keeps the error, so the reader still
  // receives it when it starts reading.
  out.on('error', () => undefined);
  // Not stream.pipeline: it would destroy `out` with the original error first.
  source.once('error', (error: unknown) => {
    out.destroy(new ImageUnavailableError(`reading the image failed (${errorCode(error)})`, { cause: error }));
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
export async function openLocalImage(file: string): Promise<OpenedImage> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && NOT_FOUND_CODES.has(code)) {
      throw new ImageNotFoundError('the image does not exist in storage', { cause: error });
    }
    throw new ImageUnavailableError(`opening the image failed (${errorCode(error)})`, { cause: error });
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new ImageUnavailableError('the image is not a regular file');
    }
    const stream = handle.createReadStream(); // closes the handle when done or destroyed
    return { stream: mapStreamErrors(stream), sizeBytes: stats.size };
  } catch (error) {
    await handle.close().catch(() => undefined);
    if (error instanceof ImageUnavailableError) throw error;
    throw new ImageUnavailableError(`opening the image failed (${errorCode(error)})`, { cause: error });
  }
}
