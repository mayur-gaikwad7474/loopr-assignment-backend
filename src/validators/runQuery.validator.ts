import { z } from 'zod';
import type { ItemStatus } from '../types';

const ITEM_STATUSES = ['pending', 'delivered', 'skipped', 'failed'] as const satisfies readonly ItemStatus[];

const POSITIVE_WHOLE_NUMBER = 'must be a positive whole number';

/**
 * GET /runs/:runId/items?status=&limit=&after=. Every field is optional, and
 * unknown fields are ignored. A field given twice arrives as an array, so it
 * fails its string check.
 */
export const itemsQuerySchema = z.object({
  status: z.enum(ITEM_STATUSES, { error: `must be one of ${ITEM_STATUSES.join(', ')}` }).optional(),
  limit: z
    .string({ error: POSITIVE_WHOLE_NUMBER })
    .regex(/^[1-9]\d{0,5}$/, { error: POSITIVE_WHOLE_NUMBER })
    .transform(Number)
    .optional(),
  // An empty `after=` means "from the start".
  after: z
    .string({ error: 'must be given once' })
    .transform((value) => value || undefined)
    .optional(),
});
