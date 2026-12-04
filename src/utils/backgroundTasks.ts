/**
 * Work that continues after an HTTP response was sent, such as an export run.
 * A failure is logged, never thrown: nobody is waiting for it, and an
 * unhandled rejection would bring the whole server down. Tests and shutdown
 * code can wait for the work in flight with `idle()`.
 */
export interface BackgroundTasks {
  run(task: () => Promise<unknown>, fields: Record<string, unknown>): void;
  /** Resolves once no task is in flight, including tasks started meanwhile. */
  idle(): Promise<void>;
  readonly size: number;
}

export function createBackgroundTasks(
  log: (event: string, fields: Record<string, unknown>) => void,
): BackgroundTasks {
  const inFlight = new Set<Promise<void>>();
  return {
    run(task, fields) {
      const promise: Promise<void> = Promise.resolve()
        .then(task)
        .then(
          () => undefined,
          (error: unknown) => {
            log('background.failed', {
              ...fields,
              error: error instanceof Error ? error.message : String(error),
              errorName: error instanceof Error ? error.name : typeof error,
            });
          },
        )
        .finally(() => inFlight.delete(promise));
      inFlight.add(promise);
    },
    async idle() {
      while (inFlight.size > 0) await Promise.all([...inFlight]);
    },
    get size() {
      return inFlight.size;
    },
  };
}
