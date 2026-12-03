import { randomUUID } from 'node:crypto';
import type { AnyBulkWriteOperation } from 'mongoose';
import { ExportItemModel } from '../../models/exportItem.model';
import { ExportRunModel } from '../../models/exportRun.model';
import { InspectionRecordModel } from '../../models/inspectionRecord.model';
import { SessionModel } from '../../models/session.model';
import type { ExportConfig, ExportItem, ExportRun, InspectionRecord, Session } from '../../types';
import { NotFoundError } from '../../utils/errors';
import { renderKey } from '../../utils/keyTemplate';
import { selectImages } from '../../utils/select';
import type { EngineDeps } from './engineDeps.service';
import { renewLease } from './lease.service';

const DUPLICATE_KEY = 11000;

/** The database filter for one page of records: tenant, frozen line, and the config's source. */
function pageFilter(run: ExportRun, afterSeq: number): Record<string, unknown> {
  const { source } = run.config;
  const filter: Record<string, unknown> = {
    tenantId: run.tenantId,
    seq: { $gt: afterSeq, $lte: run.boundary.maxSeq },
    workspaceId: { $in: source.workspaceIds },
  };
  if (source.sessionIds) filter.sessionId = { $in: source.sessionIds };
  if (source.inspectedFrom || source.inspectedTo) {
    // A half-open window [from, to): back-to-back windows never overlap or leave a gap.
    const range: Record<string, Date> = {};
    if (source.inspectedFrom) range.$gte = new Date(source.inspectedFrom);
    if (source.inspectedTo) range.$lt = new Date(source.inspectedTo);
    filter.inspectedAt = range;
  }
  return filter;
}

function destKeyFor(config: ExportConfig, record: InspectionRecord, session: Session, image: InspectionRecord['images'][number]): string {
  const key = renderKey(config.layout.keyTemplate, {
    workspace: { id: record.workspaceId },
    session: { id: session._id, name: session.name },
    record: {
      id: record._id, serialNumber: record.serialNumber, result: record.result,
      defectType: record.defectType, inspectedAt: record.inspectedAt,
    },
    image: { id: image.imageId, kind: image.kind, ext: image.ext },
  });
  return config.destination.prefix ? `${config.destination.prefix}/${key}` : key;
}

/** One upsert per image. $setOnInsert means a page planned twice changes nothing. */
function itemUpserts(run: ExportRun, records: InspectionRecord[], sessions: Map<string, Session>): AnyBulkWriteOperation<ExportItem>[] {
  const ops: AnyBulkWriteOperation<ExportItem>[] = [];
  for (const record of records) {
    const session = sessions.get(record.sessionId);
    if (!session) throw new Error(`record ${record._id} of tenant ${run.tenantId} names session ${record.sessionId}, which does not exist`);
    for (const image of selectImages(record, run.config.select)) {
      const item: ExportItem = {
        _id: randomUUID(),
        tenantId: run.tenantId,
        runId: run._id,
        recordId: record._id,
        sessionId: record.sessionId,
        imageId: image.imageId,
        ref: image.ref,
        destKey: destKeyFor(run.config, record, session, image),
        status: 'pending',
        attempts: 0,
        sha256: null,
        sizeBytes: null,
        reused: false,
        reason: null,
        lastError: null,
        deliveredAt: null,
      };
      const { tenantId, runId, imageId, ...rest } = item;
      ops.push({
        updateOne: {
          filter: { tenantId, runId, imageId },
          update: { $setOnInsert: rest },
          upsert: true,
        },
      });
    }
  }
  return ops;
}

interface WriteErrorLike { code?: number; index?: number; errmsg?: string }

/** If the bulk write failed only because a destKey was already taken, returns the op index. */
function duplicateDestKeyIndex(error: unknown): number | null {
  const writeErrors = (error as { writeErrors?: WriteErrorLike[] }).writeErrors;
  const first = writeErrors?.[0];
  if (!first || first.code !== DUPLICATE_KEY || typeof first.index !== 'number') return null;
  return first.errmsg?.includes('destKey') ? first.index : null;
}

async function failRun(run: ExportRun, lastError: string, deps: EngineDeps): Promise<void> {
  await ExportRunModel.updateOne(
    { tenantId: run.tenantId, _id: run._id, status: 'planning' },
    { $set: { status: 'failed', lastError, finishedAt: deps.now() } },
  );
  deps.log('run.failed', { tenantId: run.tenantId, runId: run._id, error: lastError });
}

/**
 * Builds the run's ledger: one pending item per selected image, with its key.
 *
 * Pages through the tenant's records in `seq` order, from the saved position up
 * to the frozen line. After each page the position is saved, so a crash loses at
 * most one page, and replaying that page is harmless. Memory is bounded by the
 * page size, whatever the size of the export.
 */
export async function plan(run: ExportRun, deps: EngineDeps): Promise<void> {
  // Work from the stored state, not the caller's copy, which may be stale.
  const current = await ExportRunModel.findOne({ tenantId: run.tenantId, _id: run._id }).lean<ExportRun>();
  if (!current) throw new NotFoundError(`run ${run._id} does not exist for tenant ${run.tenantId}`);
  if (current.status !== 'planning' || current.planCursor.done) return;

  let lastSeq = current.planCursor.lastSeq;
  for (let page = 1; ; page++) {
    const records = await InspectionRecordModel.find(pageFilter(current, lastSeq))
      .sort({ seq: 1 })
      .limit(deps.pageSize)
      .lean<InspectionRecord[]>();
    if (records.length === 0) break;

    const sessionIds = [...new Set(records.map((r) => r.sessionId))];
    const sessions = new Map(
      (await SessionModel.find({ tenantId: current.tenantId, _id: { $in: sessionIds } }).lean<Session[]>())
        .map((s) => [s._id, s] as const),
    );

    const ops = itemUpserts(current, records, sessions);
    if (ops.length > 0) {
      try {
        await ExportItemModel.bulkWrite(ops, { ordered: true });
      } catch (error) {
        const index = duplicateDestKeyIndex(error);
        if (index === null) throw error;
        const op = ops[index] as { updateOne: { filter: { imageId: string }; update: { $setOnInsert: { destKey: string } } } };
        const destKey = op.updateOne.update.$setOnInsert.destKey;
        const holder = await ExportItemModel.findOne({ tenantId: current.tenantId, runId: current._id, destKey })
          .select({ imageId: 1 })
          .lean<{ imageId: string }>();
        await failRun(
          current,
          `two images render to the same key "${destKey}": ${holder?.imageId ?? 'an earlier image'} and ${op.updateOne.filter.imageId}. ` +
            'Change the key template so every image gets its own key.',
          deps,
        );
        return;
      }
    }

    lastSeq = records[records.length - 1]!.seq;
    await ExportRunModel.updateOne(
      { tenantId: current.tenantId, _id: current._id, status: 'planning' },
      { $set: { 'planCursor.lastSeq': lastSeq } },
    );
    await renewLease(current.tenantId, current._id, deps);
    deps.log('plan.page', { tenantId: current.tenantId, runId: current._id, page, lastSeq, items: ops.length });
    await deps.faults.hit('plan.afterPage', { runId: current._id, page });
  }

  await ExportRunModel.updateOne(
    { tenantId: current.tenantId, _id: current._id, status: 'planning' },
    { $set: { 'planCursor.done': true, status: 'delivering' } },
  );
  deps.log('plan.done', { tenantId: current.tenantId, runId: current._id, lastSeq });
}
