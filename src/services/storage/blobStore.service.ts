import path from 'node:path';
import type { ImageRef } from '../../types';
import type { ImageStore, OpenedImage } from '../../types/storage.types';
import { resolveInside } from '../../utils/safePath';
import { openLocalImage } from './localFile.service';

/**
 * New images (v2): content-addressed, with the checksum and size in the reference.
 * Layout: <storageRoot>/blobs/<tenantId>/<ref.key>
 */
export class BlobStore implements ImageStore<'v2'> {
  readonly scheme = 'v2' as const;
  private readonly root: string;

  constructor(storageRoot: string) {
    this.root = path.join(storageRoot, 'blobs');
  }

  open(tenantId: string, ref: Extract<ImageRef, { scheme: 'v2' }>): Promise<OpenedImage> {
    const file = resolveInside(this.root, tenantId, ref.key);
    return openLocalImage(file, tenantId, `v2:${ref.key}`);
  }
}
