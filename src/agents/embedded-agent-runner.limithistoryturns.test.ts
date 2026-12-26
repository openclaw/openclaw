import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { describe, expect, it } from "vitest";
import { limitHistoryTurns } from "./embedded-agent-runner/history.js";
import {
  castAgentMessage,
  makeAgentAssistantMessage,
} from "./test-helpers/agent-message-fixtures.js";

const makeTurns = (count: number): AgentMessage[] =>
  Array.from({ length: count }, (_, i) => [
    { role: "user" as const, content: `user ${i}`, timestamp: i },
    makeAgentAssistantMessage({
      content: [{ type: "text", text: `assistant ${i}` }],
      timestamp: i,
    }),
  ]).flat();

describe("limitHistoryTurns", () => {
  it("returns empty history", () => {
    expect(limitHistoryTurns([], 5)).toEqual([]);
  });

  it("evicts batches at the hysteresis boundary while preserving intermediate prefixes", () => {
    const messages = makeTurns(13);
    const atThreshold = messages.slice(0, 12);
    expect(limitHistoryTurns(atThreshold, 4)).toBe(atThreshold);
    for (const [offset, start] of [3, 3, 3, 6, 6, 6, 9].entries()) {
      const current = messages.slice(0, (offset + 7) * 2);
      const expected = structuredClone(current.slice(start * 2));
      expect(limitHistoryTurns(current, 4)).toEqual(expected);
    }
  });

  it("keeps a quoted scheduler notice with the user turn it precedes", () => {
    const prior = makeTurns(1);
    const notice = castAgentMessage({
      role: "user",
      synthetic: true,
      content: [{ type: "text", text: "Scheduler notice shown to the user" }],
      timestamp: 2,
    });
    const reply = { role: "user" as const, content: "Fix it", timestamp: 3 };
    const answer = makeAgentAssistantMessage({
      content: [{ type: "text", text: "Resumed." }],
      timestamp: 4,
    });
    const messages = [...prior, notice, reply, answer];
    expect(limitHistoryTurns(messages, 1)).toBe(messages);
    const followUp = { role: "user" as const, content: "And the other one?", timestamp: 5 };
    expect(limitHistoryTurns([...messages, followUp], 1)).toEqual([followUp]);
    expect(limitHistoryTurns([...makeTurns(1), ...messages, followUp], 2)).toEqual([
      ...messages.slice(2),
      followUp,
    ]);
  });

  it("counts messages sent into a running turn as part of that turn", () => {
    const steered = ["first", "second", "third"].map((content) => ({
      role: "user" as const,
      content,
      timestamp: 3,
      __openclaw: { steerTargetRunId: "run-1" },
    }));
    const messages = [...makeTurns(2), ...steered];
    expect(limitHistoryTurns(messages, 1)).toBe(messages);
    expect(limitHistoryTurns([...makeTurns(1), ...messages], 1)).toEqual(messages.slice(2));
    const unanswered = steered.flatMap((message) => makeTurns(1).concat(message));
    const options = { groupConsecutiveUserTurns: true };
    expect(limitHistoryTurns(unanswered, 1, options)).toEqual(unanswered.slice(6));
  });

  it("keeps summary-only history", () => {
    const messages = [
      castAgentMessage({
        role: "compactionSummary",
        summary: "Summary",
        tokensBefore: 1000,
        timestamp: 0,
      }),
    ];
    expect(limitHistoryTurns(messages, 2)).toBe(messages);
  });

  it("counts pending consecutive inputs as one turn only on merging routes", () => {
    const completed = makeTurns(3);
    const orphan = { role: "user" as const, content: "orphan", timestamp: 4 };
    const current = { role: "user" as const, content: "current", timestamp: 5 };
    const messages = [...completed, orphan, current];
    const options = { groupConsecutiveUserTurns: true };
    expect(limitHistoryTurns(messages, 3, options)).toBe(messages);
    expect(limitHistoryTurns(messages, 1, options)).toEqual([
      ...completed.slice(-2),
      orphan,
      current,
    ]);
    expect(limitHistoryTurns(messages, 1)).toEqual([current]);
  });
});
