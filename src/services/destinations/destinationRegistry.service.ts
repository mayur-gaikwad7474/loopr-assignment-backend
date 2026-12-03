import type { Connection } from '../../types';
import type { Destination } from '../../types/destination.types';
import { LocalFolderDestination } from './localFolder.service';

type DestinationFactory = (connection: Connection, opts: { destRoot: string }) => Destination;

/**
 * Connection type -> implementation. Adding S3, Azure Blob or SFTP means writing
 * one class with `stat` and `put` and adding one line here. The engine does not change.
 */
const FACTORIES: Readonly<Record<string, DestinationFactory>> = Object.freeze({
  'local-folder': (connection, opts) =>
    new LocalFolderDestination({ destRoot: opts.destRoot, root: connection.settings.root }),
});

export function isRegisteredDestinationType(type: string): boolean {
  return Object.hasOwn(FACTORIES, type);
}

export function createDestination(connection: Connection, opts: { destRoot: string }): Destination {
  const type: string = connection.type;
  if (!isRegisteredDestinationType(type)) {
    throw new Error(`unsupported destination type ${JSON.stringify(type)} for connection ${connection._id}`);
  }
  return FACTORIES[type]!(connection, opts);
}
