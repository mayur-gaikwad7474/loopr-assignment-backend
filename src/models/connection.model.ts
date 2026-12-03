import mongoose, { Schema } from 'mongoose';
import type { Connection } from '../types';

const connectionSchema = new Schema<Connection>(
  {
    _id: { type: String, required: true },
    tenantId: { type: String, required: true },
    type: { type: String, required: true, enum: ['local-folder'] },
    settings: {
      root: { type: String, required: true },
    },
    // A reference to a secret store entry, never the secret itself.
    secretRef: { type: String, required: true },
  },
  { collection: 'connections', versionKey: false },
);
connectionSchema.index({ tenantId: 1 });

export const ConnectionModel =
  (mongoose.models.Connection as mongoose.Model<Connection> | undefined) ??
  mongoose.model<Connection>('Connection', connectionSchema);
