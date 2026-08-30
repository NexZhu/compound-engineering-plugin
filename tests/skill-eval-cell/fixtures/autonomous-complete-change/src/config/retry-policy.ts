export type RetryPolicy = {
  maxDelayMs: number
}

export const defaultRetryPolicy: RetryPolicy = {
  maxDelayMs: 30_000,
}
