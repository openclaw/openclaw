import type { ProgressContinuationDraft } from "../channels/progress-continuation.js";
import { onAgentEventForRun, type AgentEventPayload } from "../infra/agent-events.js";

type ProgressItem = Parameters<ProgressContinuationDraft["push"]>[0];

function projectToolActivity(event: AgentEventPayload, itemId: string): ProgressItem | undefined {
  const { data } = event;
  if (
    event.stream !== "item" ||
    data.kind !== "tool" ||
    data.hideFromChannelProgress === true ||
    data.suppressChannelProgress === true ||
    typeof data.name !== "string" ||
    !/^[\w.:-]{1,120}$/.test(data.name) ||
    typeof data.status !== "string" ||
    !["running", "completed", "failed", "blocked", "skipped"].includes(data.status)
  ) {
    return undefined;
  }
  const status = data.status;
  return {
    itemId,
    kind: "tool",
    name: data.name,
    phase: status === "running" ? "update" : "end",
    status,
  };
}

export function followRunToolActivity(
  draft: ProgressContinuationDraft,
  runId: string,
  itemId: string,
): () => void {
  return onAgentEventForRun(runId, (event) => {
    const item = projectToolActivity(event, itemId);
    if (item) {
      draft.push(item);
    }
  });
}
