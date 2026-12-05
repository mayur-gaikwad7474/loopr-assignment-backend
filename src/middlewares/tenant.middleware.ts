import type { NextFunction, Request, Response } from 'express';
import { TenantModel } from '../models/tenant.model';
import { NotFoundError } from '../utils/errors';

/**
 * Takes the tenant from the URL and refuses an unknown one with 404. This
 * stands in for authentication: real middleware would set the tenant from a
 * verified token instead, and every route below would stay the same. Controllers
 * read the tenant with requireTenantId only, never from a body or config.
 */
export async function tenantMiddleware(req: Request<{ tenantId: string }>, res: Response, next: NextFunction): Promise<void> {
  const { tenantId } = req.params;
  if (!(await TenantModel.exists({ _id: tenantId }))) throw new NotFoundError(`tenant ${tenantId} does not exist`);
  res.locals.tenantId = tenantId;
  next();
}
