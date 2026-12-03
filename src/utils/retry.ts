/**
 * Calls `fn` until it succeeds, it throws an error that is not retryable, or
 * `maxAttempts` tries have been made. The last error is rethrown unchanged.
 *
 * Between tries it waits `baseDelayMs * 2^(attempt - 1) * (0.5 + random() / 2)`:
 * the delay doubles each time, giving a struggling system room to recover, and
 * the random factor (jitter) keeps many retries from landing at the same moment.
 * Sleep and random are passed in, so tests skip the waiting.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: {
    maxAttempts: number;
    baseDelayMs: number;
    isRetryable(e: unknown): boolean;
    sleep(ms: number): Promise<void>;
    random(): number;
  },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= opts.maxAttempts || !opts.isRetryable(error)) throw error;
      await opts.sleep(opts.baseDelayMs * 2 ** (attempt - 1) * (0.5 + opts.random() / 2));
    }
  }
}
