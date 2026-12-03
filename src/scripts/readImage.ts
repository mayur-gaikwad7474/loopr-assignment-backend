/**
 * Manual check for chunk 3: finds an image by ID in a tenant's records and opens
 * it through the resolver, as the engine will. Reads only; writes nothing.
 *
 *   npm run image -- acme img-0001-raw      old format (v1)
 *   npm run image -- acme img-0017-raw      new format (v2)
 *   npm run image -- acme img-0008-ann      missing image
 */
import { createHash } from 'node:crypto';
import { connectDb, disconnectDb } from '../db';
import { loadEnv } from '../env';
import { InspectionRecordModel } from '../models/inspectionRecord.model';
import { createImageResolver } from '../services/storage/imageResolver.service';
import type { InspectionRecord } from '../types';

const [tenantId, imageId] = process.argv.slice(2);
if (!tenantId || !imageId) {
  console.error('usage: npm run image -- <tenantId> <imageId>');
  process.exit(1);
}

const env = loadEnv();
await connectDb(env.mongodbUri);
try {
  const record = await InspectionRecordModel.findOne({ tenantId, 'images.imageId': imageId }).lean<InspectionRecord>();
  const image = record?.images.find((i) => i.imageId === imageId);
  if (!record || !image) {
    console.log(`No image ${imageId} in the records of tenant ${tenantId}.`);
    process.exitCode = 1;
  } else {
    console.log(`record ${record._id}, reference:`, image.ref);
    try {
      const opened = await createImageResolver({ storageRoot: env.storageRoot }).open(tenantId, image.ref);
      const hash = createHash('sha256');
      let bytes = 0;
      for await (const chunk of opened.stream) {
        hash.update(chunk as Buffer);
        bytes += (chunk as Buffer).length;
      }
      const sha256 = hash.digest('hex');
      console.log(`OK: read ${bytes} bytes (size reported ${opened.sizeBytes}), sha256 ${sha256}`);
      if (image.ref.scheme === 'v2') {
        console.log(`checksum matches the reference: ${sha256 === image.ref.sha256}`);
      }
    } catch (error) {
      console.log(`${(error as Error).name}: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
} finally {
  await disconnectDb();
}
