import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import { chatItemGroups, type AgentRunFrameRenderItem } from "./chat-agent-run-grouping.ts";
import { readHandoffDisplay } from "./chat-sessions-yield.ts";
import { rawMessageTimestamp } from "./chat-thread-items.ts";
import {
  readProjectedContinuation,
  type ProjectedContinuationSource,
} from "./chat-turn-boundary.ts";

export type PartResume = {
  elapsed: number;
  source: ProjectedContinuationSource;
  receipt?: { key: string; elapsed: number };
};

const resumesByFrame = new WeakMap<AgentRunFrameRenderItem, ReadonlyMap<string, PartResume>>();

export function agentRunFrameResumes(
  source: AgentRunFrameRenderItem,
): ReadonlyMap<string, PartResume> {
  const known = resumesByFrame.get(source);
  if (known) {
    return known;
  }
  const resumes = new Map<string, PartResume>();
  let stopped: unknown;
  for (const framePart of source.parts) {
    const part = framePart.kind === "stream-run" ? framePart.parts[0] : framePart;
    if (!part) {
      continue;
    }
    const partGroups = chatItemGroups(framePart);
    const firstItem = partGroups[0]?.messages[0];
    const first = firstItem?.message;
    const wake = source.wakes?.get(framePart);
    const wokenBy = readProjectedContinuation(first) ?? wake?.source;
    const resumedAt = rawMessageTimestamp(first) ?? wake?.timestamp;
    const yieldedAt = rawMessageTimestamp(stopped);
    if (
      wokenBy &&
      resumedAt &&
      yieldedAt &&
      yieldedAt < resumedAt &&
      !readHandoffDisplay(stopped)
    ) {
      const elapsed = resumedAt - yieldedAt;
      const receipt =
        firstItem && wokenBy === "subagent" && messageSubagentCompletions(first).length > 0
          ? { key: firstItem.key, elapsed }
          : undefined;
      resumes.set(`${part.kind}:${part.key}`, { elapsed, source: wokenBy, receipt });
    }
    stopped = partGroups.at(-1)?.messages.at(-1)?.message ?? stopped;
  }
  resumesByFrame.set(source, resumes);
  return resumes;
}
