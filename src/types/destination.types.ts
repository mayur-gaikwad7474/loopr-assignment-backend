import type { Readable } from 'node:stream';

/** What a destination knows about a stored object. */
export interface ObjectInfo {
  sha256: string;
  sizeBytes: number;
}

/**
 * A customer's storage, seen by the engine. Two operations are enough:
 * "is this key already there?" and "store these bytes under this key".
 *
 * Errors: KeyOutsideRootError for a key that tries to leave the destination;
 * DestinationUnavailableError when the destination itself cannot be used; an
 * error from the `body` stream is passed through unchanged.
 */
export interface Destination {
  /** The object stored under `key`, or null if there is none. */
  stat(key: string): Promise<ObjectInfo | null>;
  /** Stores `body` under `key`, replacing any object there. Readers never see a partial object. */
  put(key: string, body: Readable): Promise<ObjectInfo>;
}
