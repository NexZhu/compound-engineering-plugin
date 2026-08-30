import type { RetryPolicy } from "../config/retry-policy"

export function scheduleRetry(policy: RetryPolicy, attempt: number): number {
  return Date.now() + Math.min(policy.maxDelayMs, 2 ** attempt * 1000)
}
