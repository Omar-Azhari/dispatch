export interface BackoffPolicy {
  baseMs: number;
  factor: number;
  maxMs: number;
}

export const SYNC_BACKOFF: BackoffPolicy = { baseMs: 2_000, factor: 2, maxMs: 5 * 60_000 };
export const REALTIME_BACKOFF: BackoffPolicy = { baseMs: 1_000, factor: 2, maxMs: 30_000 };

// Exponential backoff with "equal jitter": the delay for attempt n (1-based) is drawn uniformly
// from [d/2, d] where d = min(max, base * factor^(n-1)). Half the window is guaranteed, so retries
// never collapse to zero, and the random half spreads reconnect storms. random() must return a
// number in [0, 1).
export function backoffDelay(attempt: number, policy: BackoffPolicy, random: () => number): number {
  const n = Math.max(1, Math.floor(attempt));
  const exp = policy.baseMs * Math.pow(policy.factor, n - 1);
  const d = Math.min(policy.maxMs, exp);
  const r = Math.min(Math.max(random(), 0), 0.999999);
  return Math.round(d / 2 + r * (d / 2));
}
