import { afterEach, expect, it, vi } from "vitest";
import { buildSessionContext } from "../../packages/agent-core/src/harness/session/session.js";
import type { SessionTreeEntry } from "../../packages/agent-core/src/harness/types.js";
import { limitHistoryTurns } from "../agents/embedded-agent-runner/history.js";
import { annotateCrossSessionMessages } from "../agents/replay-provenance.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { sanitizeGoogleAssistantFirstOrdering } from "./google-turn-ordering.js";

afterEach(() => {
  vi.useRealTimers();
});

const timestamp = "2026-12-01T00:00:00.000Z";
const question = makeAgentAssistantMessage({
  content: [{ type: "text", text: "Save it as is?" }],
  timestamp: 1_000,
});
const chatAfterReset = (turns: number, carried = question): SessionTreeEntry[] => [
  { type: "message", id: "question", parentId: null, timestamp, message: carried },
  {
    type: "reset",
    id: "reset",
    parentId: "question",
    timestamp,
    reason: "daily",
    firstKeptEntryId: "question",
  },
  ...Array.from({ length: turns }, (_, index) => ({
    type: "message" as const,
    id: "turn-" + index,
    parentId: index ? "turn-" + (index - 1) : "reset",
    timestamp,
    message: { role: "user" as const, content: "turn " + index, timestamp: 2_000 + index },
  })),
];
const replay = (turns: number) =>
  sanitizeGoogleAssistantFirstOrdering(buildSessionContext(chatAfterReset(turns)).messages);

it("opens a carried-over reply the same way on every turn", () => {
  vi.useFakeTimers({ now: 10_000 });
  const first = replay(1);
  vi.setSystemTime(90_000);
  expect(replay(2).slice(0, first.length)).toEqual(first);
  expect(first[0]).toMatchObject({ role: "user", content: "(session bootstrap)" });
});

it("keeps a carried-over reply and its opener when history is limited", () => {
  expect(limitHistoryTurns(replay(3), 1)).toEqual([
    expect.objectContaining({ content: "(session bootstrap)" }),
    question,
    expect.objectContaining({ content: "turn 2" }),
  ]);
});

it("keeps a carried-over background result when history is limited", () => {
  const result = { ...question, provider: "openclaw", model: "automation-result" };
  const { messages } = buildSessionContext(chatAfterReset(3, result));
  const text = expect.stringContaining("Save it as is?");
  expect(limitHistoryTurns(annotateCrossSessionMessages(messages), 1)).toEqual([
    expect.objectContaining({ role: "user", content: [{ type: "text", text }] }),
    expect.objectContaining({ content: "turn 2" }),
  ]);
});
