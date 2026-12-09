import type { Model } from "../../../llm/types.js";
import { observeAgentRunApprovalWait } from "../../agent-run-approval-wait.js";
import { prepareModelProviderLocalServiceHold } from "../../provider-local-service.js";

/**
 * Holds the attempt's local model for the whole reply, so a tool that runs between two model
 * requests is not idle time. While the run waits for an approval (the waits that also pause the
 * run's timeout) the model is released and its unload time runs, as after a reply; it is held
 * again once no approval is pending, with the same unload-time owner as the first hold.
 */
export function holdEmbeddedAttemptLocalModel(attempt: {
  model: Pick<Model, "provider" | "baseUrl" | "id">;
  runId: string;
  sessionId?: string;
}): () => void {
  const hold = prepareModelProviderLocalServiceHold(attempt.model);
  if (!hold) {
    return () => {};
  }
  let release: (() => void) | undefined = hold();
  const approvalWait = observeAgentRunApprovalWait(attempt);
  approvalWait.onChange = (pending) => {
    if (pending) {
      release?.();
      release = undefined;
    } else {
      release ??= hold();
    }
  };
  return () => {
    approvalWait.dispose();
    release?.();
    release = undefined;
  };
}
