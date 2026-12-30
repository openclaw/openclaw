import { afterEach, expect, it, vi } from "vitest";
import { buildSessionContext } from "../../packages/agent-core/src/harness/session/session.js";
import type { SessionTreeEntry } from "../../packages/agent-core/src/harness/types.js";
import { validateGeminiTurns } from "../agents/embedded-agent-helpers/turns.js";
import { limitHistoryTurns } from "../agents/embedded-agent-runner/history.js";
import { annotateCrossSessionMessages } from "../agents/replay-provenance.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { sanitizeGoogleAssistantFirstOrdering } from "./google-turn-ordering.js";

afterEach(() => {
  vi.useRealTimers();
});

const timestamp = "2026-12-01T00:00:00.000Z";
const reply = (text: string) =>
  makeAgentAssistantMessage({ content: [{ type: "text", text }], timestamp: 1_000 });
const question = reply("Save it as is?");

function messagesAfterReset(turns: number, carried = [question]) {
  const messages = [
    ...carried,
    ...Array.from({ length: turns }, (_, index) => ({
      role: "user" as const,
      content: "turn " + index,
      timestamp: 2_000 + index,
    })),
  ];
  const entries = messages.map((message, index): SessionTreeEntry => ({
    type: "message",
    id: "entry-" + index,
    parentId: index === carried.length ? "reset" : index ? "entry-" + (index - 1) : null,
    timestamp,
    message,
  }));
  entries.splice(carried.length, 0, {
    type: "reset",
    id: "reset",
    parentId: "entry-" + (carried.length - 1),
    timestamp,
    reason: "daily",
    firstKeptEntryId: "entry-0",
  });
  return buildSessionContext(entries).messages;
}

it("opens a carried-over reply the same way on every turn", () => {
  vi.useFakeTimers({ now: 10_000 });
  const first = sanitizeGoogleAssistantFirstOrdering(messagesAfterReset(1));
  vi.setSystemTime(90_000);
  const second = sanitizeGoogleAssistantFirstOrdering(messagesAfterReset(2));
  expect(second.slice(0, first.length)).toEqual(first);
  expect(first[0]).toMatchObject({ role: "user", content: "(session bootstrap)" });
});

it("keeps carried-over replies and their opener when history is limited", () => {
  const messages = messagesAfterReset(3, [reply("Stock checked."), question]);
  const replay = validateGeminiTurns(sanitizeGoogleAssistantFirstOrdering(messages));
  expect(limitHistoryTurns(replay, 1)).toEqual([
    expect.objectContaining({ content: "(session bootstrap)" }),
    expect.objectContaining({
      content: [
        { type: "text", text: "Stock checked." },
        { type: "text", text: "Save it as is?" },
      ],
    }),
    expect.objectContaining({ content: "turn 2" }),
  ]);
});

it("keeps a carried-over background result when history is limited", () => {
  const result = { ...question, provider: "openclaw", model: "automation-result" };
  const text = expect.stringContaining("Save it as is?");
  const replay = annotateCrossSessionMessages(messagesAfterReset(3, [result]));
  expect(limitHistoryTurns(replay, 1)).toEqual([
    expect.objectContaining({ role: "user", content: [{ type: "text", text }] }),
    expect.objectContaining({ content: "turn 2" }),
  ]);
});
