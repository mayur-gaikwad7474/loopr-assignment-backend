import mongoose, { Schema } from 'mongoose';
import type { Tenant } from '../types';

const tenantSchema = new Schema<Tenant>(
  {
    _id: { type: String, required: true },
    name: { type: String, required: true },
  },
  { collection: 'tenants', versionKey: false },
);

export const TenantModel =
  (mongoose.models.Tenant as mongoose.Model<Tenant> | undefined) ??
  mongoose.model<Tenant>('Tenant', tenantSchema);
