import { defaultRetryPolicy } from "../config/retry-policy"

export function retryPolicyFromEnv(env: Record<string, string | undefined>) {
  const maxDelaySeconds = Number(env.RETRY_MAX_DELAY_SECONDS ?? 30)
  return {
    ...defaultRetryPolicy,
    maxDelayMs: maxDelaySeconds,
  }
}
