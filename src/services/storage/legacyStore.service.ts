import path from 'node:path';
import type { ImageRef } from '../../types';
import type { ImageStore, OpenedImage } from '../../types/storage.types';
import { resolveInside } from '../../utils/safePath';
import { openLocalImage } from './localFile.service';

/**
 * Old images (v1): a plain path in the legacy folder, no checksum.
 * Layout: <storageRoot>/legacy/<tenantId>/<ref.path>
 */
export class LegacyStore implements ImageStore<'v1'> {
  readonly scheme = 'v1' as const;
  private readonly root: string;

  constructor(storageRoot: string) {
    this.root = path.join(storageRoot, 'legacy');
  }

  open(tenantId: string, ref: Extract<ImageRef, { scheme: 'v1' }>): Promise<OpenedImage> {
    const file = resolveInside(this.root, tenantId, ref.path);
    return openLocalImage(file, tenantId, `v1:${ref.path}`);
  }
}
