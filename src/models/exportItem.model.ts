import mongoose, { Schema } from 'mongoose';
import type { ExportItem } from '../types';

/** The ledger: one document per image in a run, with its destination key and outcome. */
const exportItemSchema = new Schema<ExportItem>(
  {
    _id: { type: String, required: true },
    tenantId: { type: String, required: true },
    runId: { type: String, required: true },
    recordId: { type: String, required: true },
    sessionId: { type: String, required: true },
    imageId: { type: String, required: true },
    ref: { type: Schema.Types.Mixed, required: true },
    destKey: { type: String, required: true },
    status: { type: String, required: true, enum: ['pending', 'delivered', 'skipped', 'failed'] },
    attempts: { type: Number, required: true },
    sha256: { type: String, default: null },
    sizeBytes: { type: Number, default: null },
    reused: { type: Boolean, required: true },
    reason: { type: String, default: null },
    lastError: { type: String, default: null },
    deliveredAt: { type: Date, default: null },
  },
  { collection: 'exportItems', versionKey: false },
);
// Planning a page twice cannot create a second row for the same image. An image
// is identified by its record and its image ID: image IDs alone may repeat.
exportItemSchema.index({ runId: 1, recordId: 1, imageId: 1 }, { unique: true });
// ...and two images can never be planned under the same key.
exportItemSchema.index({ runId: 1, destKey: 1 }, { unique: true });
// The deliverer pages through pending items in _id order.
exportItemSchema.index({ runId: 1, status: 1, _id: 1 });
// Paging through all of a run's items in _id order (GET /runs/:id/items).
exportItemSchema.index({ runId: 1, _id: 1 });
// Counting a run's items per status reads this index only, never the items.
exportItemSchema.index({ tenantId: 1, runId: 1, status: 1, reused: 1 });

export const ExportItemModel =
  (mongoose.models.ExportItem as mongoose.Model<ExportItem> | undefined) ??
  mongoose.model<ExportItem>('ExportItem', exportItemSchema);
