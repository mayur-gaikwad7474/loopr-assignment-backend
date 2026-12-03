import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type { Connection } from '../../types';
import type { Destination } from '../../types/destination.types';
import type { ImageSource } from '../../types/storage.types';
import { noFaults, type FaultInjector } from '../../utils/faultInjector';
import { createDestination } from '../destinations/destinationRegistry.service';
import { createImageResolver } from '../storage/imageResolver.service';

/**
 * Everything the engine needs from the outside world, passed in rather than
 * imported. Tests swap in a fake clock, an instant sleep and scripted faults, so
 * a lease can expire or a retry delay pass without waiting.
 */
export interface EngineDeps {
  images: ImageSource;
  destinationFor(connection: Connection): Destination;
  faults: FaultInjector;
  now(): Date;
  sleep(ms: number): Promise<void>;
  random(): number;                 // 0 <= value < 1, used for jitter
  runnerId: string;                 // unique per runner
  leaseMs: number;                  // default 60000
  pageSize: number;                 // default 200
  log(event: string, fields: Record<string, unknown>): void;
}

export function defaultDeps(
  env: { storageRoot: string; destRoot: string },
  overrides: Partial<EngineDeps> = {},
): EngineDeps {
  return {
    images: createImageResolver({ storageRoot: env.storageRoot }),
    destinationFor: (connection) => createDestination(connection, { destRoot: env.destRoot }),
    faults: noFaults,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random: Math.random,
    runnerId: `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`,
    leaseMs: 60_000,
    pageSize: 200,
    log: (event, fields) => {
      console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
    },
    ...overrides,
  };
}
