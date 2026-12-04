import mongoose from 'mongoose';

/**
 * Connects, then makes sure every registered model's indexes exist. Unique
 * indexes are part of the engine's correctness (they stop duplicate ledger rows
 * and duplicate keys), so they must exist before the first write, not "soon".
 * createIndexes is a no-op for indexes that already exist.
 */
export async function connectDb(uri: string, dbName?: string): Promise<typeof mongoose> {
  const connection = await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 5_000 });
  await ensureIndexes();
  return connection;
}

export async function ensureIndexes(): Promise<void> {
  await Promise.all(Object.values(mongoose.models).map((model) => model.createIndexes()));
  await dropObsoleteIndexes();
}

/**
 * Indexes an earlier version created and this one must not keep. createIndexes
 * only adds; a unique index that is no longer in a schema would go on refusing
 * writes. Each entry is `[collection, index name]`.
 */
const OBSOLETE_INDEXES: ReadonlyArray<readonly [string, string]> = [
  // The ledger was unique per (run, image ID); it is now per (run, record, image ID).
  ['exportItems', 'runId_1_imageId_1'],
];

async function dropObsoleteIndexes(): Promise<void> {
  const NOT_THERE = new Set([26, 27]); // NamespaceNotFound, IndexNotFound
  for (const [collection, index] of OBSOLETE_INDEXES) {
    try {
      await mongoose.connection.collection(collection).dropIndex(index);
    } catch (error) {
      if (!NOT_THERE.has((error as { code?: number }).code ?? -1)) throw error;
    }
  }
}

export async function disconnectDb(): Promise<void> {
  await mongoose.disconnect();
}

export function isDbConnected(): boolean {
  return mongoose.connection.readyState === mongoose.ConnectionStates.connected;
}
