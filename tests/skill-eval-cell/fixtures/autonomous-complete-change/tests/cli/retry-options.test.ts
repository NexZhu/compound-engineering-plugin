import { retryPolicyFromEnv } from "../../src/cli/retry-options"

const policy = retryPolicyFromEnv({ RETRY_MAX_DELAY_SECONDS: "45" })
if (policy.maxDelayMs !== 45) throw new Error("expected parsed option")
