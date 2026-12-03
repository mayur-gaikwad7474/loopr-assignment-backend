import mongoose, { Schema } from 'mongoose';
import type { ExportRun } from '../types';

const leaseSchema = new Schema(
  { owner: { type: String, required: true }, expiresAt: { type: Date, required: true } },
  { _id: false },
);

/** One document per run: its pinned config, status, frozen line, planning position and lease. */
const exportRunSchema = new Schema<ExportRun>(
  {
    _id: { type: String, required: true },
    tenantId: { type: String, required: true },
    definitionName: { type: String, required: true },
    definitionVersion: { type: Number, required: true },
    // A copy of the config, so later versions never change a run that already started.
    config: { type: Schema.Types.Mixed, required: true },
    status: {
      type: String,
      required: true,
      enum: ['planning', 'delivering', 'paused', 'succeeded', 'completed_with_errors', 'failed'],
    },
    boundary: { maxSeq: { type: Number, required: true } },
    planCursor: {
      lastSeq: { type: Number, required: true },
      done: { type: Boolean, required: true },
    },
    lease: { type: leaseSchema, default: null },
    pauseReason: { type: String, default: null },
    lastError: { type: String, default: null },
    createdAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
  },
  { collection: 'exportRuns', versionKey: false, minimize: false },
);
exportRunSchema.index({ tenantId: 1, createdAt: -1 });

export const ExportRunModel =
  (mongoose.models.ExportRun as mongoose.Model<ExportRun> | undefined) ??
  mongoose.model<ExportRun>('ExportRun', exportRunSchema);
