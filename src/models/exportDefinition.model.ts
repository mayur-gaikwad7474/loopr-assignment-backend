import mongoose, { Schema } from 'mongoose';
import type { ExportDefinition } from '../types';

/** One document per saved config version. Never updated: an edit is a new version. */
const exportDefinitionSchema = new Schema<ExportDefinition>(
  {
    _id: { type: String, required: true },
    tenantId: { type: String, required: true },
    name: { type: String, required: true },
    version: { type: Number, required: true },
    config: { type: Schema.Types.Mixed, required: true },
    createdAt: { type: Date, required: true },
  },
  // minimize: false keeps empty objects such as `select: {}` ("no filter").
  { collection: 'exportDefinitions', versionKey: false, minimize: false },
);
exportDefinitionSchema.index({ tenantId: 1, name: 1, version: 1 }, { unique: true });

export const ExportDefinitionModel =
  (mongoose.models.ExportDefinition as mongoose.Model<ExportDefinition> | undefined) ??
  mongoose.model<ExportDefinition>('ExportDefinition', exportDefinitionSchema);
