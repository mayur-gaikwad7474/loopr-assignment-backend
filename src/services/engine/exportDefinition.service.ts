import { randomUUID } from 'node:crypto';
import { ExportDefinitionModel } from '../../models/exportDefinition.model';
import type { ExportDefinition } from '../../types';
import { NotFoundError, ValidationError } from '../../utils/errors';
import { validateConfig } from '../configValidation.service';

const DUPLICATE_KEY = 11000;
const MAX_SAVE_ATTEMPTS = 20;

/**
 * Validates a config and saves it as the next version of its name, for this
 * tenant. A saved version is a promise that downstream systems rely on, so it
 * is never changed: every save, even an identical one, creates a new version,
 * and runs already started keep their own copy. Throws ValidationError with
 * every problem, shape and database checks together; nothing is saved then.
 */
export async function saveDefinition(tenantId: string, input: unknown): Promise<ExportDefinition> {
  const parsed = await validateConfig(tenantId, input);
  if (!parsed.ok) throw new ValidationError(parsed.errors);
  const { config } = parsed;

  for (let attempt = 1; ; attempt++) {
    const latest = await ExportDefinitionModel.findOne({ tenantId, name: config.name })
      .sort({ version: -1 })
      .select({ version: 1 })
      .lean<{ version: number }>();
    const definition: ExportDefinition = {
      _id: randomUUID(),
      tenantId,
      name: config.name,
      version: (latest?.version ?? 0) + 1,
      config,
      createdAt: new Date(),
    };
    try {
      await ExportDefinitionModel.create(definition);
      return definition;
    } catch (error) {
      // Two saves picked the same version number; the unique index let one win. Try the next number.
      if ((error as { code?: unknown }).code === DUPLICATE_KEY && attempt < MAX_SAVE_ATTEMPTS) continue;
      throw error;
    }
  }
}

/** The newest version of each of the tenant's exports, sorted by name. */
export async function listDefinitions(tenantId: string): Promise<Array<{ name: string; version: number; createdAt: Date }>> {
  return ExportDefinitionModel.aggregate<{ name: string; version: number; createdAt: Date }>([
    { $match: { tenantId } },
    { $sort: { name: 1, version: -1 } },
    { $group: { _id: '$name', version: { $first: '$version' }, createdAt: { $first: '$createdAt' } } },
    { $sort: { _id: 1 } },
    { $project: { _id: 0, name: '$_id', version: '$version', createdAt: '$createdAt' } },
  ]);
}

/** The newest version of an export, for this tenant only. */
export async function getLatestDefinition(tenantId: string, name: string): Promise<ExportDefinition> {
  const definition = await ExportDefinitionModel.findOne({ tenantId, name })
    .sort({ version: -1 })
    .lean<ExportDefinition>();
  if (!definition) throw new NotFoundError(`export "${name}" does not exist for tenant ${tenantId}`);
  return definition;
}
