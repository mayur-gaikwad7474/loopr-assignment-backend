import { describe, expect, it } from 'vitest';
import { withRetry } from '../src/utils/retry';

class Temporary extends Error {}
class Permanent extends Error {}

/** A function that throws the given errors in order, then returns 'ok'. */
function failing(errors: Error[]) {
  const calls: number[] = [];
  return {
    calls,
    fn: async (attempt: number) => {
      calls.push(attempt);
      const error = errors[calls.length - 1];
      if (error) throw error;
      return 'ok';
    },
  };
}

function options(overrides: Partial<Parameters<typeof withRetry>[1]> = {}) {
  const sleeps: number[] = [];
  return {
    sleeps,
    opts: {
      maxAttempts: 3,
      baseDelayMs: 200,
      isRetryable: (e: unknown) => e instanceof Temporary,
      sleep: async (ms: number) => { sleeps.push(ms); },
      random: () => 0.5,
      ...overrides,
    },
  };
}

describe('withRetry', () => {
  it('returns at once when the first try succeeds, without sleeping', async () => {
    const { fn, calls } = failing([]);
    const { opts, sleeps } = options();
    await expect(withRetry(fn, opts)).resolves.toBe('ok');
    expect(calls).toEqual([1]);
    expect(sleeps).toEqual([]);
  });

  it('retries a retryable error with growing delays, passing the attempt number', async () => {
    const { fn, calls } = failing([new Temporary('1'), new Temporary('2')]);
    const { opts, sleeps } = options();
    await expect(withRetry(fn, opts)).resolves.toBe('ok');
    expect(calls).toEqual([1, 2, 3]);
    // 200 * 2^(n-1) * (0.5 + 0.5 / 2)
    expect(sleeps).toEqual([150, 300]);
  });

  it('rethrows the last error when attempts run out, without a final sleep', async () => {
    const last = new Temporary('third');
    const { fn, calls } = failing([new Temporary('first'), new Temporary('second'), last]);
    const { opts, sleeps } = options();
    await expect(withRetry(fn, opts)).rejects.toBe(last);
    expect(calls).toEqual([1, 2, 3]);
    expect(sleeps).toHaveLength(2);
  });

  it('rethrows an error that is not retryable at once', async () => {
    const permanent = new Permanent('gone');
    const { fn, calls } = failing([new Temporary('t'), permanent]);
    const { opts, sleeps } = options();
    await expect(withRetry(fn, opts)).rejects.toBe(permanent);
    expect(calls).toEqual([1, 2]);
    expect(sleeps).toEqual([150]);
  });

  it('with maxAttempts 1 makes a single try', async () => {
    const error = new Temporary('once');
    const { fn, calls } = failing([error]);
    const { opts, sleeps } = options({ maxAttempts: 1 });
    await expect(withRetry(fn, opts)).rejects.toBe(error);
    expect(calls).toEqual([1]);
    expect(sleeps).toEqual([]);
  });

  it('jitter keeps each delay between half and all of the exponential delay', async () => {
    for (const [random, expected] of [[0, [50, 100, 200, 400]], [0.999, [99.95, 199.9, 399.8, 799.6]]] as const) {
      const { fn } = failing([new Temporary('a'), new Temporary('b'), new Temporary('c'), new Temporary('d')]);
      const { opts, sleeps } = options({ maxAttempts: 5, baseDelayMs: 100, random: () => random });
      await withRetry(fn, opts);
      sleeps.forEach((ms, i) => expect(ms).toBeCloseTo(expected[i]!, 6));
    }
  });

  it('a base delay of 0 retries without waiting', async () => {
    const { fn } = failing([new Temporary('a')]);
    const { opts, sleeps } = options({ baseDelayMs: 0 });
    await withRetry(fn, opts);
    expect(sleeps).toEqual([0]);
  });
});
