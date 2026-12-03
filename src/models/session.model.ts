import mongoose, { Schema } from 'mongoose';
import type { Session } from '../types';

const sessionSchema = new Schema<Session>(
  {
    _id: { type: String, required: true },
    tenantId: { type: String, required: true },
    workspaceId: { type: String, required: true },
    name: { type: String, required: true },
    startedAt: { type: Date, required: true },
  },
  { collection: 'sessions', versionKey: false },
);
sessionSchema.index({ tenantId: 1 });

export const SessionModel =
  (mongoose.models.Session as mongoose.Model<Session> | undefined) ??
  mongoose.model<Session>('Session', sessionSchema);
