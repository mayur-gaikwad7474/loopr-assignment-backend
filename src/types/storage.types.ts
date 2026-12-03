import type { Readable } from 'node:stream';
import type { ImageRef } from './index';

/** An image opened for reading. The caller must consume or destroy the stream. */
export interface OpenedImage {
  stream: Readable;
  sizeBytes: number | null; // null when a store cannot know the size in advance
}

/** "Give me the bytes of this image." The engine sees only this; never how images are stored. */
export interface ImageSource {
  open(tenantId: string, ref: ImageRef): Promise<OpenedImage>;
}

/** One storage format, such as v1 (legacy paths) or v2 (content-addressed blobs). */
export interface ImageStore<S extends ImageRef['scheme'] = ImageRef['scheme']> {
  readonly scheme: S;
  open(tenantId: string, ref: Extract<ImageRef, { scheme: S }>): Promise<OpenedImage>;
}
