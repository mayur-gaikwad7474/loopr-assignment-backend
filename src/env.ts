import { existsSync } from 'node:fs';
import path from 'node:path';

export interface Env {
  mongodbUri: string;
  port: number;
  storageRoot: string;
  destRoot: string;
  corsOrigin: string;
}

/**
 * Reads settings from the environment. When reading process.env, a `.env` file
 * in the current folder is loaded first if it exists. Variables already set in
 * the environment win over the file.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  if (source === process.env && existsSync('.env')) process.loadEnvFile('.env');
  const port = Number(source.PORT ?? 3000);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`PORT must be a positive integer, got "${source.PORT}"`);
  }
  return {
    mongodbUri: source.MONGODB_URI ?? 'mongodb://localhost:27017/loopr_export',
    port,
    storageRoot: path.resolve(source.STORAGE_ROOT ?? './data/storage'),
    destRoot: path.resolve(source.DEST_ROOT ?? './data/destinations'),
    corsOrigin: source.CORS_ORIGIN ?? 'http://localhost:5173',
  };
}
