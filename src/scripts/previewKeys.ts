/**
 * Manual check for chunk 2: validates a config file, then prints the key every
 * selected image of a tenant would get. Reads only; writes nothing.
 *
 *   npm run preview -- sample/configs/failed-annotated-by-session.json
 *   npm run preview -- sample/configs/all-raw-by-result.json acme
 *   npm run preview -- sample/configs/invalid-example.json
 */
import { readFileSync } from 'node:fs';
import { connectDb, disconnectDb } from '../db';
import { loadEnv } from '../env';
import { InspectionRecordModel } from '../models/inspectionRecord.model';
import { SessionModel } from '../models/session.model';
import type { InspectionRecord, Session } from '../types';
import { renderKey } from '../utils/keyTemplate';
import { selectImages } from '../utils/select';
import { parseConfig } from '../validators/exportConfig.validator';

const [file, tenantId = 'acme'] = process.argv.slice(2);
if (!file) {
  console.error('usage: npm run preview -- <config.json> [tenantId]');
  process.exit(1);
}

const result = parseConfig(JSON.parse(readFileSync(file, 'utf8')));
if (!result.ok) {
  console.log(`INVALID: ${result.errors.length} error(s)`);
  for (const e of result.errors) console.log(`  ${e.path || '(config)'}: ${e.message}`);
  process.exit(1);
}

const config = result.config;
console.log('Parsed config, with defaults filled in:');
console.log(JSON.stringify(config, null, 2));

await connectDb(loadEnv().mongodbUri);
try {
  const sessions = new Map<string, Session>();
  for (const s of await SessionModel.find({ tenantId }).lean<Session[]>()) sessions.set(s._id, s);

  const cursor = InspectionRecordModel.find({ tenantId, workspaceId: { $in: config.source.workspaceIds } })
    .sort({ seq: 1 })
    .lean<InspectionRecord[]>()
    .cursor();

  let records = 0;
  let images = 0;
  console.log(`\nKeys for tenant ${tenantId}:`);
  for await (const record of cursor as AsyncIterable<InspectionRecord>) {
    records++;
    const session = sessions.get(record.sessionId);
    if (!session) continue;
    for (const image of selectImages(record, config.select)) {
      const key = renderKey(config.layout.keyTemplate, {
        workspace: { id: record.workspaceId },
        session: { id: session._id, name: session.name },
        record: {
          id: record._id, serialNumber: record.serialNumber, result: record.result,
          defectType: record.defectType, inspectedAt: record.inspectedAt,
        },
        image: { id: image.imageId, kind: image.kind, ext: image.ext },
      });
      images++;
      console.log(`  ${image.imageId.padEnd(14)} ${config.destination.prefix ? `${config.destination.prefix}/${key}` : key}`);
    }
  }
  console.log(`\n${records} records read, ${images} images selected.`);
} finally {
  await disconnectDb();
}
