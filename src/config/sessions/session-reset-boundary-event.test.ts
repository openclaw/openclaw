import { describe, expect, it } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { buildSessionResetBoundaryEvent } from "./session-reset-boundary-event.js";
import {
  createExactAssistantMessage,
  timedMessageEvent,
} from "./transcript-message.test-support.js";

function message(
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  content: string,
  second: number,
) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: `2026-07-22T00:00:${String(second).padStart(2, "0")}.000Z`,
    message: { role, content },
  };
}

describe("reset boundary planning", () => {
  it("counts a placed background result once across daily resets", () => {
    const pending = timedMessageEvent("pending", null, "2026-07-22T00:00:00.000Z", {
      ...createExactAssistantMessage({
        text: "background",
        provider: "openclaw",
        model: "automation-result",
      }),
      excludeFromContext: true,
      openclawModelPlacement: "pending",
    });
    const events: unknown[] = [pending];
    for (let turn = 1; turn <= 3; turn++) {
      events.push(
        message(
          `user-${turn}`,
          turn === 1 ? pending.id : `assistant-${turn - 1}`,
          "user",
          "question",
          turn * 2,
        ),
        message(`assistant-${turn}`, `user-${turn}`, "assistant", "answer", turn * 2 + 1),
      );
    }
    events.push({
      type: "custom",
      id: "placement",
      parentId: "assistant-3",
      timestamp: pending.timestamp,
      customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
      data: { afterEntryId: "assistant-3", resultEntryIds: [pending.id] },
    });
    for (let reset = 0; reset < 2; reset++) {
      const boundary = buildSessionResetBoundaryEvent({
        events,
        context: "preserve-tail",
        reason: "daily",
      });
      expect(boundary.firstKeptEntryId).toBe(reset === 0 ? "user-2" : undefined);
      events.push(boundary);
    }
  });

  it("cuts prior conversation context for explicit reset boundaries", () => {
    const reason = "reset";
    const user = message("prior-user", null, "user", "discarded", 1);
    const assistant = message("prior-assistant", user.id, "assistant", "discarded answer", 2);

    const event = buildSessionResetBoundaryEvent({
      context: "clear",
      events: [user, assistant],
      reason,
    });

    expect(event).toMatchObject({ parentId: assistant.id, reason });
    expect(event).not.toHaveProperty("firstKeptEntryId");
  });

  it("retains repeated reset tails for automatic recovery", () => {
    const oldUser = message("old-user", null, "user", "discarded", 1);
    const oldAssistant = message("old-assistant", oldUser.id, "assistant", "discarded answer", 2);
    const keptUser = message("kept-user", oldAssistant.id, "user", "kept", 3);
    const keptAssistant = message("kept-assistant", keptUser.id, "assistant", "kept answer", 4);
    const firstReset = {
      type: "reset",
      id: "first-reset",
      parentId: keptAssistant.id,
      timestamp: "2026-07-22T00:00:05.000Z",
      reason: "new",
      firstKeptEntryId: keptUser.id,
    };

    expect(
      buildSessionResetBoundaryEvent({
        context: "preserve-tail",
        events: [oldUser, oldAssistant, keptUser, keptAssistant, firstReset],
        reason: "reset",
      }),
    ).toMatchObject({
      parentId: firstReset.id,
      firstKeptEntryId: keptUser.id,
      reason: "reset",
    });
  });

  it("keeps a compaction retained tail when planning the next reset", () => {
    const discarded = message("discarded-user", null, "user", "discarded", 1);
    const keptUser = message("compaction-kept-user", discarded.id, "user", "kept", 2);
    const keptAssistant = message(
      "compaction-kept-assistant",
      keptUser.id,
      "assistant",
      "kept answer",
      3,
    );
    const compaction = {
      type: "compaction",
      id: "compaction-boundary",
      parentId: keptAssistant.id,
      timestamp: "2026-07-22T00:00:04.000Z",
      summary: "summary",
      firstKeptEntryId: keptUser.id,
      tokensBefore: 100,
    };

    expect(
      buildSessionResetBoundaryEvent({
        context: "preserve-tail",
        events: [discarded, keptUser, keptAssistant, compaction],
        reason: "daily",
      }),
    ).toMatchObject({
      parentId: compaction.id,
      firstKeptEntryId: keptUser.id,
      reason: "daily",
    });
  });

  const call = (callId: string) => ({
    role: "assistant",
    content: [{ type: "toolCall", id: callId, name: "exec", arguments: {} }],
  });
  const result = (callId: string) => ({ role: "toolResult", toolCallId: callId, content: "ok" });
  function chain(rows: Array<Record<string, unknown>>) {
    return rows.map((row, index) => ({
      ...row,
      parentId: index === 0 ? null : rows[index - 1]!.id,
      timestamp: `2026-07-22T00:00:${String(index).padStart(2, "0")}.000Z`,
    }));
  }
  const text = (id: string, role: "user" | "assistant") => ({
    type: "message",
    id,
    message: { role, content: id },
  });
  const history = [
    text("u1", "user"),
    text("a1", "assistant"),
    text("u2", "user"),
    { type: "message", id: "call", message: call("c1") },
    { type: "message", id: "tool", message: result("c1") },
    { type: "custom", id: "state", customType: "test.state", data: {} },
    { type: "custom_message", id: "note", customType: "test.note", content: "n", display: true },
    text("a2", "assistant"),
    text("u3", "user"),
    text("a3", "assistant"),
  ];
  const tail = [text("u4", "user"), text("a4", "assistant")];
  it.each([
    [
      "compaction",
      { type: "compaction", summary: "s", tokensBefore: 1, firstKeptEntryId: "u2" },
      "u3",
    ],
    ["reset", { type: "reset", reason: "idle", firstKeptEntryId: "u2" }, "u4"],
    ["no", undefined, "u3"],
    [
      "compaction without firstKeptEntryId",
      { type: "compaction", summary: "s", tokensBefore: 1 },
      "u4",
    ],
    [
      "reset with an unknown firstKeptEntryId",
      { type: "reset", reason: "idle", firstKeptEntryId: "gone" },
      "u4",
    ],
  ])("keeps the tail after a %s boundary without a placement marker", (_, boundary, firstKept) => {
    const events = chain([
      ...history,
      ...(boundary ? [{ ...boundary, id: "boundary" }] : []),
      ...tail,
    ]);
    expect(
      buildSessionResetBoundaryEvent({ events, context: "preserve-tail", reason: "idle" }),
    ).toMatchObject({ firstKeptEntryId: firstKept });
  });

  it.each([
    ["older replies over the size limit", 20_000, 5_000, "last"],
    ["a last reply that is over it alone", 10, 24_001, undefined],
  ])("does not carry over %s", (_name, olderSize, lastSize, firstKept) => {
    const events = [
      message("ask", null, "user", "ask", 0),
      ...Array.from({ length: 6 }, (_, index) =>
        message(
          "old-" + index,
          index ? "old-" + (index - 1) : "ask",
          "assistant",
          "x".repeat(olderSize),
          index + 1,
        ),
      ),
      message("last", "old-5", "assistant", "y".repeat(lastSize), 7),
    ];
    const boundary = buildSessionResetBoundaryEvent({
      events,
      context: "preserve-tail",
      reason: "daily",
    });
    expect(boundary.firstKeptEntryId).toBe(firstKept);
  });

  it.each([
    [
      "keeps a short question after long reasoning",
      { type: "thinking", thinking: "", thinkingSignature: "s".repeat(30_000) },
      "last",
    ],
    [
      "drops a short question that shares its reply with a long note",
      { type: "text", text: "n".repeat(24_001), textSignature: '{"v":1,"phase":"commentary"}' },
      undefined,
    ],
  ])("%s", (_name, before, firstKept) => {
    const steps = Array.from({ length: 6 }, (_, index) =>
      message(
        "step-" + index,
        index ? "step-" + (index - 1) : "ask",
        "assistant",
        "NO_REPLY",
        index + 1,
      ),
    );
    const last = message("last", "step-5", "assistant", "", 7);
    const answer = {
      type: "text",
      text: "Save it as is?",
      textSignature: '{"v":1,"phase":"final_answer"}',
    };
    const boundary = buildSessionResetBoundaryEvent({
      events: [
        message("ask", null, "user", "ask", 0),
        ...steps,
        { ...last, message: { role: "assistant", content: [before, answer] } },
      ],
      context: "preserve-tail",
      reason: "daily",
    });
    expect(boundary.firstKeptEntryId).toBe(firstKept);
  });
});
