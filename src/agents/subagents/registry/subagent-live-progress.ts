import type { ProgressContinuationDraft } from "../../../channels/progress-continuation.js";
import { followRunToolActivity } from "../../run-tool-activity.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

type Member = {
  childSessionKey: string;
  childAgentId?: string;
  row: SubagentRunRecord;
  stopEvents: () => void;
};

export type LiveDraft = {
  draft: ProgressContinuationDraft;
  members: Map<string, Member>;
  stopChanges: () => void;
};

export const liveByTask = new Map<string, LiveDraft>();
export const liveByWake = new Map<string, LiveDraft>();

/** The turn that reads these helpers' results adds its own steps to their progress message. */
export function joinSubagentProgressDraft(
  helperRunIds: readonly string[],
  wakeRunId: string,
): (() => void) | undefined {
  const live = [...liveByTask.values()].find((candidate) =>
    [...candidate.members.values()].some(({ row }) => helperRunIds.includes(row.runId)),
  );
  if (!live) {
    return undefined;
  }
  liveByWake.set(wakeRunId, live);
  const stopEvents = followRunToolActivity(live.draft, wakeRunId, "requester:tool");
  return () => {
    stopEvents();
    liveByWake.delete(wakeRunId);
  };
}
