import mongoose, { Schema } from 'mongoose';
import type { Workspace } from '../types';

const workspaceSchema = new Schema<Workspace>(
  {
    _id: { type: String, required: true },
    tenantId: { type: String, required: true },
    name: { type: String, required: true },
  },
  { collection: 'workspaces', versionKey: false },
);
workspaceSchema.index({ tenantId: 1 });

export const WorkspaceModel =
  (mongoose.models.Workspace as mongoose.Model<Workspace> | undefined) ??
  mongoose.model<Workspace>('Workspace', workspaceSchema);
