import mongoose, { Schema } from 'mongoose';
import type { ImageEntry, ImageRef, InspectionRecord } from '../types';

function isImageRef(value: unknown): value is ImageRef {
  if (typeof value !== 'object' || value === null) return false;
  const ref = value as Record<string, unknown>;
  if (ref.scheme === 'v1') return typeof ref.path === 'string' && ref.path.length > 0;
  if (ref.scheme === 'v2') {
    return (
      typeof ref.key === 'string' && ref.key.length > 0 &&
      typeof ref.sha256 === 'string' && /^[0-9a-f]{64}$/.test(ref.sha256) &&
      typeof ref.sizeBytes === 'number' && Number.isInteger(ref.sizeBytes) && ref.sizeBytes >= 0
    );
  }
  return false;
}

const imageEntrySchema = new Schema<ImageEntry>(
  {
    imageId: { type: String, required: true },
    kind: { type: String, required: true, enum: ['raw', 'annotated'] },
    ext: { type: String, required: true },
    // Two formats live side by side: v1 (legacy path) and v2 (content-addressed).
    ref: {
      type: Schema.Types.Mixed,
      required: true,
      validate: { validator: isImageRef, message: 'ref must be a valid v1 or v2 image reference' },
    },
  },
  { _id: false },
);

const inspectionRecordSchema = new Schema<InspectionRecord>(
  {
    _id: { type: String, required: true },
    tenantId: { type: String, required: true },
    workspaceId: { type: String, required: true },
    sessionId: { type: String, required: true },
    // Strictly increasing within a tenant. The engine's reading position and frozen line.
    seq: { type: Number, required: true },
    inspectedAt: { type: Date, required: true },
    result: { type: String, required: true, enum: ['pass', 'fail'] },
    defectType: { type: String, default: null },
    serialNumber: { type: String, required: true },
    metadata: { type: Schema.Types.Mixed, default: () => ({}) },
    images: { type: [imageEntrySchema], default: [] },
  },
  { collection: 'inspectionRecords', versionKey: false, minimize: false },
);
inspectionRecordSchema.index({ tenantId: 1, seq: 1 }, { unique: true });

export const InspectionRecordModel =
  (mongoose.models.InspectionRecord as mongoose.Model<InspectionRecord> | undefined) ??
  mongoose.model<InspectionRecord>('InspectionRecord', inspectionRecordSchema);
