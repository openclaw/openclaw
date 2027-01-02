import { expect, it } from "vitest";
import { projectTranscriptRows } from "./chat-transcript-message-index.ts";

it("joins a tool row to the compaction right after it", () => {
  const activity = { kind: "activity-run" as const, key: "tool", groups: [] };
  const compaction = {
    kind: "group" as const,
    key: "compact",
    role: "tool",
    messages: [],
    visibleContent: "none" as const,
    timestamp: 2,
    isStreaming: false,
    compaction: {
      kind: "compaction" as const,
      key: "compact",
      phase: "complete" as const,
      timestamp: 2,
      label: "Compacted context",
    },
  };
  const tool = { kind: "item" as const, key: activity.key, item: activity };
  const standalone = { kind: "item" as const, key: compaction.key, item: compaction };
  const neighbors = [tool, standalone];
  const inserted = { kind: "content" as const, key: "barrier", after: tool.key, content: null };
  expect(projectTranscriptRows(neighbors, [inserted], true)).toEqual([tool, inserted, standalone]);
  const compacted = projectTranscriptRows(neighbors, [], true);
  expect(compacted[0]).toMatchObject({ key: tool.key, compactActivity: true });
  expect(compacted[1]).toBe(standalone);
  expect(projectTranscriptRows(neighbors, [], true)).toBe(compacted);
});
