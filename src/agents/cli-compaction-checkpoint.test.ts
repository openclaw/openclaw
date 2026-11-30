import { expect, it } from "vitest";
import { readClaudeCompactionResumeCheckpoint } from "./cli-compaction-checkpoint.js";

it.each([true, false])("captures only a verified post-boundary summary: %s", (withSummary) => {
  const boundary = { type: "system", subtype: "compact_boundary", uuid: "boundary-id" };
  const summary = {
    type: "user",
    isSynthetic: true,
    isReplay: false,
    session_id: "native-session",
    uuid: "summary-id",
  };
  const stdout = [
    boundary,
    { ...summary, parent_tool_use_id: "child", uuid: "child-summary" },
    ...(withSummary ? [summary] : []),
    { type: "result", subtype: "success" },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");
  expect(readClaudeCompactionResumeCheckpoint(stdout)).toEqual(
    withSummary ? { sessionId: "native-session", resumeCheckpointId: "summary-id" } : undefined,
  );
});
