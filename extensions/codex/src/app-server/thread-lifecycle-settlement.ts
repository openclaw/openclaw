import { sessionBindingIdentity } from "./session-binding.js";
import { withCodexThreadLifecycleBinding } from "./thread-lifecycle-adoption.js";
import type { CodexStartOrResumeThreadParams } from "./thread-lifecycle-types.js";
export function settleThreadPreparation(
  input: CodexStartOrResumeThreadParams,
  prepare: Parameters<typeof withCodexThreadLifecycleBinding>[1],
  readCleanup: () => (() => Promise<void>) | undefined,
) {
  if (input.ephemeral) {
    // Not the session's thread: no binding read, lease or write.
    if (!input.authority) {
      throw new Error("An ephemeral Codex thread needs the caller's admitted authority");
    }
    return prepare(
      sessionBindingIdentity({
        sessionId: input.params.sessionId,
        sessionKey: input.params.sessionKey,
        agentId: input.agentId ?? input.params.agentId,
        config: input.params.config,
      }),
      undefined,
      input.authority,
    );
  }
  return withCodexThreadLifecycleBinding(input, prepare, async (error) => {
    // Warm reuse transfers its claim before publication and lease settlement.
    // Until this function returns, a rejected preparation still owns cleanup.
    const cleanupWarmBinding = readCleanup();
    if (cleanupWarmBinding) {
      try {
        await cleanupWarmBinding();
      } catch (releaseError) {
        throw new AggregateError(
          [error, releaseError],
          "Codex warm thread preparation and subscription cleanup failed",
          { cause: releaseError },
        );
      }
    }
    throw error;
  });
}
