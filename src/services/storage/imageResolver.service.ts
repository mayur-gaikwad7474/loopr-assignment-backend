import type { ImageRef } from '../../types';
import type { ImageSource, ImageStore, OpenedImage } from '../../types/storage.types';
import { ImageRefUnsupportedError } from '../../utils/errors';
import { BlobStore } from './blobStore.service';
import { LegacyStore } from './legacyStore.service';

type StoreRegistry = { [S in ImageRef['scheme']]: ImageStore<S> };

/**
 * One question for the engine, "give me the bytes of this image", whatever format
 * the image is stored in. The resolver reads `ref.scheme` and asks the right store.
 * A new format means one new store registered here; nothing else changes.
 */
export function createImageResolver(opts: { storageRoot: string }): ImageSource {
  const stores: StoreRegistry = {
    v1: new LegacyStore(opts.storageRoot),
    v2: new BlobStore(opts.storageRoot),
  };

  return {
    async open(tenantId: string, ref: ImageRef): Promise<OpenedImage> {
      switch (ref.scheme) {
        case 'v1': return stores.v1.open(tenantId, ref);
        case 'v2': return stores.v2.open(tenantId, ref);
        default: {
          const scheme = (ref as { scheme?: unknown }).scheme;
          throw new ImageRefUnsupportedError(`unsupported image reference scheme ${JSON.stringify(scheme)}`);
        }
      }
    },
  };
}
