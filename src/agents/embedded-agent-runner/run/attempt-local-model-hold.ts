import type { Model } from "../../../llm/types.js";
import { observeAgentRunApprovalWait } from "../../agent-run-approval-wait.js";
import { holdModelProviderLocalService } from "../../provider-local-service.js";

/** Holds the attempt's local model for the whole reply, letting go while an approval is pending. */
export function holdEmbeddedAttemptLocalModel(attempt: {
  model: Pick<Model, "provider" | "baseUrl" | "id">;
  runId: string;
  sessionId?: string;
}): () => void {
  let release = holdModelProviderLocalService(attempt.model);
  if (!release) {
    return () => {};
  }
  const approvalWait = observeAgentRunApprovalWait(attempt);
  approvalWait.onChange = (pending) => {
    if (pending) {
      release?.();
      release = undefined;
    } else {
      release ??= holdModelProviderLocalService(attempt.model);
    }
  };
  return () => {
    approvalWait.dispose();
    release?.();
    release = undefined;
  };
}
