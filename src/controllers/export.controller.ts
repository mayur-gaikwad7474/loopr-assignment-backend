import type { Request, Response } from 'express';
import { tenantOf } from '../middlewares/tenant.middleware';
import { listDefinitions, saveDefinition } from '../services/engine/exportDefinition.service';

/** POST /exports: validates and saves a config as the next version. 201, or 400 with every error. */
export async function createExport(req: Request, res: Response): Promise<void> {
  const definition = await saveDefinition(tenantOf(res), req.body);
  res.status(201).json({ name: definition.name, version: definition.version });
}

/** GET /exports: the latest version of each saved export. */
export async function listExports(_req: Request, res: Response): Promise<void> {
  res.json({ exports: await listDefinitions(tenantOf(res)) });
}
