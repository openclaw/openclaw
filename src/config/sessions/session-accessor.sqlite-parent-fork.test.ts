import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { buildSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import {
  buildForkedChildTranscriptEvents,
  estimateParentForkPromptTokens,
  planParentForkDecision,
  resolveParentForkSourceTranscript,
} from "./session-accessor.sqlite-parent-fork.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { selectManualCompactTranscriptLines } from "./session-manual-compact-selection.js";
import { buildSessionResetBoundaryEvent } from "./session-reset-boundary-event.js";
import { createSessionTranscriptHeader } from "./transcript-header.js";
import {
  createExactAssistantMessage,
  timedMessageEvent,
} from "./transcript-message.test-support.js";

function createHistory() {
  const events: Record<string, unknown>[] = [
    createSessionTranscriptHeader({ sessionId: "parent", cwd: "/workspace" }),
  ];
  return {
    events,
    turn(label: string, active = false) {
      const userId = `${label}-user`;
      const timestamp = "2026-10-07T00:00:00.000Z";
      events.push(
        timedMessageEvent(userId, events.length > 1 ? events.at(-1)?.id : null, timestamp, {
          role: "user",
          content: `${label} question`,
          timestamp: 0,
        }),
        timedMessageEvent(`${label}-assistant`, userId, timestamp, {
          role: "assistant",
          content: active
            ? [{ type: "toolCall", id: `${label}-call`, name: "lookup", arguments: {} }]
            : [{ type: "text", text: `${label} answer` }],
          stopReason: active ? "toolUse" : "stop",
          timestamp: 0,
        }),
      );
    },
    reset(context: "clear" | "preserve-tail") {
      events.push(
        buildSessionResetBoundaryEvent({
          events,
          context,
          reason: "reset",
          boundaryId: `reset-${events.length}`,
        }),
      );
    },
  };
}

function expectForkContext(events: Record<string, unknown>[], expectedTurns: string[]) {
  const original = structuredClone(events);
  const source = resolveParentForkSourceTranscript(events, "last-completed");
  expect(source).not.toBeNull();
  if (!source) {
    throw new Error("expected a parent transcript");
  }
  const child = buildForkedChildTranscriptEvents({
    parentSessionFile: "parent-transcript",
    source,
    targetSessionId: "child",
  });
  expect(buildSessionContext(child.filter(isIndexedSessionEntry)).messages).toEqual(
    expectedTurns.flatMap((label) => [
      expect.objectContaining({ role: "user", content: `${label} question` }),
      expect.objectContaining({
        role: "assistant",
        content: [{ type: "text", text: `${label} answer` }],
      }),
    ]),
  );
  expect(events).toEqual(original);
  return source;
}

it("copies the first user message when the parent forks before its first reply", () => {
  const { events } = createHistory();
  const first = timedMessageEvent("first-user", null, "2026-10-07T00:00:00.000Z", {
    role: "user",
    content: "parent-only marker",
    timestamp: 0,
  });
  events.push(first);
  const source = resolveParentForkSourceTranscript(events);
  assert(source);
  const child = buildForkedChildTranscriptEvents({
    parentSessionFile: "parent",
    source,
    targetSessionId: "child",
  });
  expect(child.slice(1)).toEqual([first]);
  expectForkContext(events, []);
});

it("forks only placed background results and keeps their payload through a manual trim", () => {
  const history = createHistory();
  history.turn("completed");
  const pending = timedMessageEvent("pending", "completed-assistant", "2026-10-07T00:00:01.000Z", {
    ...createExactAssistantMessage({
      text: "background ".repeat(100),
      provider: "openclaw",
      model: "automation-result",
    }),
    excludeFromContext: true,
    openclawModelPlacement: "pending",
  });
  history.events.push(pending);
  expectForkContext(history.events, ["completed"]);
  const unplacedTokens = estimateParentForkPromptTokens(
    resolveParentForkSourceTranscript(history.events),
  )!;
  history.events.push({
    type: "custom",
    id: "placement",
    parentId: pending.id,
    timestamp: pending.timestamp,
    customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
    data: { afterEntryId: pending.id, resultEntryIds: [pending.id] },
  });
  const source = resolveParentForkSourceTranscript(history.events, "last-completed")!;
  const child = buildForkedChildTranscriptEvents({
    source,
    targetSessionId: "child",
    parentSessionFile: "parent",
  });
  const messages = buildSessionContext(child.filter(isIndexedSessionEntry)).messages;
  expect(messages).toHaveLength(3);
  const result = messages.at(-1);
  assert(result?.role === "assistant");
  expect(result.content).toEqual(pending.message.content);
  expect(estimateParentForkPromptTokens(source)).toBeGreaterThan(unplacedTokens);

  const trimmed = selectManualCompactTranscriptLines(
    (visit) => child.forEach((entry) => visit(JSON.stringify(entry))),
    2,
  );
  const entries = trimmed.lines.map((line) => JSON.parse(line)).filter(isIndexedSessionEntry);
  expect(entries.map((entry) => entry.id)).toEqual([pending.id, "placement"]);
  expect(buildSessionContext(entries).messages).toEqual([messages.at(-1)]);
});

it.each<[string, string[], string[]]>([
  [
    "retaining reset",
    ["discarded", "kept-1", "kept-2", "kept-3", "preserve-tail", "active"],
    ["kept-1", "kept-2", "kept-3"],
  ],
  ["clear after retaining reset", ["discarded", "preserve-tail", "clear", "active"], []],
  ["completed after reset", ["discarded", "clear", "completed", "active"], ["completed"]],
  ["empty completed prefix", ["clear", "active"], []],
])("forks %s", (_name, steps, expected) => {
  const history = createHistory();
  for (const step of steps) {
    if (step === "clear" || step === "preserve-tail") {
      history.reset(step);
    } else {
      history.turn(step, step === "active");
    }
  }
  expectForkContext(history.events, expected);
});

it.each(["command", "delivery-mirror"])(
  "does not treat an out-of-band %s as completion of the active model turn",
  (model) => {
    const history = createHistory();
    history.turn("completed");
    history.turn("active", true);
    history.events.push(
      timedMessageEvent("notice", "active-assistant", "2026-10-07T00:00:01.000Z", {
        ...createExactAssistantMessage({
          text: "Local fork effect committed",
          provider: "openclaw",
          model,
        }),
      }),
    );
    expectForkContext(history.events, ["completed"]);
  },
);

it("keeps the completed compaction but not a compaction inside an active tool turn", () => {
  const history = createHistory();
  history.turn("retired");
  history.turn("kept");
  history.events.push(
    {
      type: "thinking_level_change",
      id: "level",
      parentId: "kept-assistant",
      thinkingLevel: "high",
    },
    { type: "custom", id: "snapshot", parentId: "level", customType: "model-snapshot" },
  );
  const boundary = {
    type: "compaction",
    id: "cut",
    parentId: "snapshot",
    timestamp: "2026-10-07T00:00:01.000Z",
    firstKeptEntryId: "kept-user",
    summary: "Earlier conversation",
    tokensBefore: 100,
  };
  history.events.push(boundary);
  history.turn("active", true);
  history.events.push({ ...boundary, id: "busy-cut", parentId: "active-assistant" });
  const source = resolveParentForkSourceTranscript(history.events, "last-completed")!;
  expect(source.appendParentId).toBe("cut");
  const child = buildForkedChildTranscriptEvents({
    parentSessionFile: "parent-transcript",
    source,
    targetSessionId: "child",
  });
  expect(buildSessionContext(child.filter(isIndexedSessionEntry)).messages).toMatchObject([
    { role: "compactionSummary", summary: boundary.summary },
    { role: "user", content: "kept question" },
    { role: "assistant", content: [{ type: "text", text: "kept answer" }] },
  ]);
});

it("does not count retained unanswered input against an empty fork", () => {
  const history = createHistory();
  history.events.push(
    timedMessageEvent("unanswered-user", null, "2026-10-07T00:00:00.000Z", {
      role: "user",
      content: "long unanswered prompt ".repeat(25_000),
      timestamp: 0,
    }),
  );
  history.reset("preserve-tail");
  expect(history.events.at(-1)).toHaveProperty("firstKeptEntryId", "unanswered-user");
  history.turn("active", true);

  const source = expectForkContext(history.events, []);
  const estimate = estimateParentForkPromptTokens(source);
  expect(estimate).toBeUndefined();
  expect(
    planParentForkDecision({ sessionId: "parent", updatedAt: 0 }, estimate, {
      preferTranscriptEstimate: true,
    }),
  ).toMatchObject({ status: "fork" });
});

it("uses the selected leaf rather than a later completed turn", () => {
  const history = createHistory();
  history.turn("discarded");
  history.reset("clear");
  history.turn("active", true);
  history.turn("sibling");
  history.events.push({
    type: "leaf",
    id: "selected-branch",
    parentId: "sibling-assistant",
    targetId: "active-assistant",
    appendParentId: "active-assistant",
    timestamp: "2026-10-07T00:00:00.000Z",
  });

  expectForkContext(history.events, []);
});

it("does not charge a parent fork for a running tool's private receipt", () => {
  const history = createHistory();
  history.turn("exec", true);
  function estimate(details?: { status: string }) {
    const receipt = timedMessageEvent("receipt", "exec-assistant", "2026-10-07T00:00:01.000Z", {
      role: "toolResult",
      toolCallId: "exec-call",
      toolName: "lookup",
      content: [{ type: "text", text: "Still running" }],
      isError: false,
      timestamp: 0,
      ...(details ? { details } : {}),
    });
    return estimateParentForkPromptTokens(
      resolveParentForkSourceTranscript([...history.events, receipt]),
    );
  }
  const maxTokens = estimate();
  assert(maxTokens);
  expect(estimate({ status: "running" })).toBe(maxTokens);
});
