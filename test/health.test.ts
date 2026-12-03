import { access } from 'node:fs/promises';
import mongoose from 'mongoose';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { setupTestEnv } from './helpers/testEnv';

describe('walking skeleton', () => {
  it('GET /health returns 200 and reports the database as connected', async () => {
    const env = await setupTestEnv();
    try {
      const res = await request(createApp()).get('/health');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok', db: 'connected' });
    } finally {
      await env.cleanup();
    }
  });

  it('gives each test environment its own database and folders, and removes them', async () => {
    const first = await setupTestEnv();
    const a = { dbName: first.dbName, storageRoot: first.storageRoot, destRoot: first.destRoot };
    expect(mongoose.connection.db?.databaseName).toBe(a.dbName);
    await first.cleanup();

    const second = await setupTestEnv();
    try {
      expect(second.dbName).not.toBe(a.dbName);
      expect(second.dbName).toMatch(/^loopr_test_/);
      expect(second.storageRoot).not.toBe(a.storageRoot);
      expect(second.destRoot).not.toBe(a.destRoot);
      expect(second.storageRoot).not.toBe(second.destRoot);
      await expect(access(a.storageRoot)).rejects.toThrow();
      await expect(access(second.storageRoot)).resolves.toBeUndefined();
    } finally {
      await second.cleanup();
    }
  });
});
