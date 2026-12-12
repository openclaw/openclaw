import type { AgentRunTerminalOutcome } from "../../channels/turn/agent-run-terminal-outcome.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { defaultRuntime } from "../../runtime.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";

export async function settleQueuedFollowupPresentation(
  onQueuedFollowupSettled: GetReplyOptions["onQueuedFollowupSettled"],
  outcome: AgentRunTerminalOutcome,
): Promise<void> {
  try {
    await onQueuedFollowupSettled?.(outcome);
  } catch (error) {
    defaultRuntime.error?.(
      `followup queue: queued presentation cleanup failed: ${formatErrorMessage(error)}`,
    );
  }
}
