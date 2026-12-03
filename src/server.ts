import { createApp } from './app';
import { connectDb, disconnectDb } from './db';
import { loadEnv } from './env';

const env = loadEnv();
await connectDb(env.mongodbUri);

const server = createApp().listen(env.port, () => {
  console.log(JSON.stringify({ event: 'server.started', port: env.port }));
});

async function shutdown(signal: string): Promise<void> {
  console.log(JSON.stringify({ event: 'server.stopping', signal }));
  server.close();
  await disconnectDb();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
