import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";
import { isContextOverflowErrorFromTables } from "./failover/context-overflow-tables.js";

export function resolveCompactionRecoveryLifecycleError(
  result: Pick<EmbeddedAgentRunResult, "meta">,
  lifecycleError: string | undefined,
): string | undefined {
  if (
    result.meta.error?.kind !== "compaction_failure" ||
    !lifecycleError ||
    !isContextOverflowErrorFromTables(lifecycleError)
  ) {
    return undefined;
  }
  return (
    result.meta.finalAssistantVisibleText?.trim() ||
    result.meta.error.message.trim() ||
    "Auto-compaction failed, so this conversation no longer fits. Use /reset (or /new) to start a fresh session."
  );
}
