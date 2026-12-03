import { randomUUID } from 'node:crypto';
import { ExportRunModel } from '../../models/exportRun.model';
import { InspectionRecordModel } from '../../models/inspectionRecord.model';
import type { ExportRun } from '../../types';
import type { EngineDeps } from './engineDeps.service';
import { getLatestDefinition } from './exportDefinition.service';

/** The tenant's highest sequence number right now, or 0 if it has no records. */
async function highestSeq(tenantId: string): Promise<number> {
  const top = await InspectionRecordModel.findOne({ tenantId })
    .sort({ seq: -1 })
    .select({ seq: 1 })
    .lean<{ seq: number }>();
  return top?.seq ?? 0;
}

/**
 * Creates a run of the latest version of an export. The run keeps its own copy
 * of the config and notes the frozen line: the tenant's highest `seq` now. Only
 * records up to that line belong to this run; later records belong to the next.
 */
export async function startRun(tenantId: string, definitionName: string, deps: EngineDeps): Promise<ExportRun> {
  const definition = await getLatestDefinition(tenantId, definitionName);
  const maxSeq = await highestSeq(tenantId);

  const run: ExportRun = {
    _id: randomUUID(),
    tenantId,
    definitionName: definition.name,
    definitionVersion: definition.version,
    config: definition.config,
    status: 'planning',
    boundary: { maxSeq },
    planCursor: { lastSeq: 0, done: false },
    lease: null,
    pauseReason: null,
    lastError: null,
    createdAt: deps.now(),
    finishedAt: null,
  };
  await ExportRunModel.create(run);
  deps.log('run.started', {
    tenantId, runId: run._id, export: definition.name, version: definition.version, maxSeq,
  });

  const stored = await ExportRunModel.findOne({ tenantId, _id: run._id }).lean<ExportRun>();
  if (!stored) throw new Error(`run ${run._id} vanished right after it was created`);
  return stored;
}
