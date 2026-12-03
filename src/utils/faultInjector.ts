/**
 * Lets tests and the demo make the engine fail at exact moments: "crash right
 * after the third upload", "image X is unavailable twice". Only the engine calls
 * `hit`; the stores and destinations know nothing about faults.
 */
export type FaultPoint =
  'plan.afterPage' | 'destination.stat' | 'source.open' | 'destination.put' | 'deliver.afterUpload';

export interface FaultInfo { runId?: string; imageId?: string; key?: string; page?: number }
export interface FaultInjector { hit(point: FaultPoint, info: FaultInfo): Promise<void> }
export interface FaultRule {
  point: FaultPoint;
  match?: (info: FaultInfo) => boolean;   // default: every hit
  times?: number;                         // default 1; Infinity is allowed
  error: () => Error;
}

/** Production: never throws. */
export const noFaults: FaultInjector = { hit: async () => undefined };

/** A rule throws on its first `times` matching hits, then lets later hits pass. */
export function scriptedFaults(rules: FaultRule[]): FaultInjector {
  const state = rules.map((rule) => ({ rule, left: rule.times ?? 1 }));
  return {
    async hit(point, info) {
      for (const entry of state) {
        if (entry.rule.point !== point || entry.left <= 0) continue;
        if (entry.rule.match && !entry.rule.match(info)) continue;
        entry.left -= 1;
        throw entry.rule.error();
      }
    },
  };
}
