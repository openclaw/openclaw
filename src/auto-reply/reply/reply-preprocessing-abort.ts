import { isAgentRunResetAbortReason } from "../../agents/run-termination.js";
import { createAbortError } from "../../infra/abort-signal.js";

export function assertReplyPreprocessingActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    if (isAgentRunResetAbortReason(signal.reason)) {
      throw signal.reason;
    }
    throw createAbortError("Reply canceled during preprocessing", { cause: signal.reason });
  }
}
