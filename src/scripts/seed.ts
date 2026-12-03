import { connectDb, disconnectDb } from '../db';
import { loadEnv } from '../env';
import { seed } from '../services/seed.service';

const env = loadEnv();
await connectDb(env.mongodbUri);
try {
  const info = await seed({ storageRoot: env.storageRoot });
  console.log(JSON.stringify({ event: 'seed.done', storageRoot: env.storageRoot, ...info }, null, 2));
} finally {
  await disconnectDb();
}
