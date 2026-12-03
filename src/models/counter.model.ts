import mongoose, { Schema } from 'mongoose';

interface Counter { _id: string; value: number }

const counterSchema = new Schema<Counter>(
  {
    _id: { type: String, required: true }, // seq:<tenantId>
    value: { type: Number, required: true },
  },
  { collection: 'counters', versionKey: false },
);

export const CounterModel =
  (mongoose.models.Counter as mongoose.Model<Counter> | undefined) ??
  mongoose.model<Counter>('Counter', counterSchema);

export function seqCounterId(tenantId: string): string {
  return `seq:${tenantId}`;
}

const DUPLICATE_KEY = 11000;

/**
 * Returns the tenant's next sequence number: 1, 2, 3, ... with no repeats, even
 * when called many times at once. One atomic `$inc` on one document does the work.
 *
 * Weakness (by design, documented): the number is taken before the record is
 * inserted, so a record with a lower number can become visible slightly after one
 * with a higher number.
 */
export async function nextSeq(tenantId: string): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    try {
      const doc = await CounterModel.findOneAndUpdate(
        { _id: seqCounterId(tenantId) },
        { $inc: { value: 1 } },
        { upsert: true, returnDocument: 'after', lean: true },
      );
      if (!doc) throw new Error(`nextSeq: counter for tenant ${tenantId} was not returned`);
      return doc.value;
    } catch (err) {
      // Two first-ever calls can race to create the counter; the loser retries the $inc.
      const code = (err as { code?: unknown }).code;
      if (code === DUPLICATE_KEY && attempt < 3) continue;
      throw err;
    }
  }
}

/**
 * Raises the tenant's counter to at least `value`. Used by the seed, which writes
 * fixed sequence numbers, so that later `nextSeq` calls continue after them.
 */
export async function raiseSeqTo(tenantId: string, value: number): Promise<void> {
  await CounterModel.updateOne(
    { _id: seqCounterId(tenantId) },
    { $max: { value } },
    { upsert: true },
  );
}
