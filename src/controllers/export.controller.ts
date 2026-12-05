import type { Request, Response } from 'express';
import * as exportDefinitionService from '../services/engine/exportDefinition.service';
import { requireTenantId } from './requestContext';

/**
 * POST /exports
 * Validates and saves a config as the next version. 201, or 400 with every error.
 * The service validates the body: its checks need the database, and scripts save
 * definitions without going through this controller.
 */
export const createExport = async (req: Request, res: Response): Promise<void> => {
  const tenantId = requireTenantId(res);
  const definition = await exportDefinitionService.saveDefinition(tenantId, req.body);
  res.status(201).json({ name: definition.name, version: definition.version });
};

/**
 * GET /exports
 * The latest version of each saved export.
 */
export const listExports = async (_req: Request, res: Response): Promise<void> => {
  const tenantId = requireTenantId(res);
  const exports = await exportDefinitionService.listDefinitions(tenantId);
  res.json({ exports });
};
