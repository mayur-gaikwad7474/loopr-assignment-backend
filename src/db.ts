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
}

export async function disconnectDb(): Promise<void> {
  await mongoose.disconnect();
}

export function isDbConnected(): boolean {
  return mongoose.connection.readyState === mongoose.ConnectionStates.connected;
}
