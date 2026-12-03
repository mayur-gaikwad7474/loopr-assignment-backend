/**
 * Manual check for chunks 3 and 4: copies one image from Loopr's storage into the
 * tenant's simulated bucket, the way the engine will, and shows what was there before.
 *
 *   npm run copy -- acme img-0017-raw test/first.jpg
 *   npm run copy -- acme img-0017-raw test/first.jpg      (again: "already there")
 *   npm run copy -- acme img-0001-raw ../escape.jpg       (KeyOutsideRootError)
 */
import { connectDb, disconnectDb } from '../db';
import { loadEnv } from '../env';
import { ConnectionModel } from '../models/connection.model';
import { InspectionRecordModel } from '../models/inspectionRecord.model';
import { createDestination } from '../services/destinations/destinationRegistry.service';
import { createImageResolver } from '../services/storage/imageResolver.service';
import type { Connection, InspectionRecord } from '../types';

const [tenantId, imageId, key, connectionId] = process.argv.slice(2);
if (!tenantId || !imageId || key === undefined) {
  console.error('usage: npm run copy -- <tenantId> <imageId> <key> [connectionId]');
  process.exit(1);
}

const env = loadEnv();
await connectDb(env.mongodbUri);
try {
  const record = await InspectionRecordModel.findOne({ tenantId, 'images.imageId': imageId }).lean<InspectionRecord>();
  const image = record?.images.find((i) => i.imageId === imageId);
  const connection = await ConnectionModel.findOne(
    connectionId ? { tenantId, _id: connectionId } : { tenantId },
  ).lean<Connection>();
  if (!image || !connection) {
    console.log(!image ? `No image ${imageId} for tenant ${tenantId}.` : `No connection for tenant ${tenantId}.`);
    process.exitCode = 1;
  } else {
    const destination = createDestination(connection, { destRoot: env.destRoot });
    console.log(`destination: ${env.destRoot}/${connection.settings.root}`);
    try {
      const before = await destination.stat(key);
      console.log('before:', before ?? 'nothing under this key');
      if (before && image.ref.scheme === 'v2' && before.sha256 === image.ref.sha256) {
        console.log('already there with the same checksum: nothing to upload');
      } else {
        const opened = await createImageResolver({ storageRoot: env.storageRoot }).open(tenantId, image.ref);
        const after = await destination.put(key, opened.stream);
        console.log('uploaded:', after);
        if (image.ref.scheme === 'v2') console.log(`checksum matches the source: ${after.sha256 === image.ref.sha256}`);
      }
    } catch (error) {
      console.log(`${(error as Error).name}: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await disconnectDb();
}
