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
  it("counts a placed background result at its logical slot across repeated resets", () => {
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
      expect(boundary.firstKeptEntryId).toBe("user-2");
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

  it.each([
    [undefined, "user-2"],
    [2, "user-4"],
    [10, "user-1"],
    [0, undefined],
  ])("keeps a configured tail of %s messages", (tailMessages, firstKeptEntryId) => {
    const events = [1, 2, 3, 4].flatMap((turn) => [
      message(`user-${turn}`, turn === 1 ? null : `assistant-${turn - 1}`, "user", "q", turn * 2),
      message(`assistant-${turn}`, `user-${turn}`, "assistant", "a", turn * 2 + 1),
    ]);

    const boundary = buildSessionResetBoundaryEvent({
      events,
      context: "preserve-tail",
      reason: "idle",
      tailMessages,
    });

    expect(boundary.firstKeptEntryId).toBe(firstKeptEntryId);
  });

  // Sessions without a placement marker keep the same tail as before reset planning read facts.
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
    ["reset", { type: "reset", reason: "idle", firstKeptEntryId: "u2" }, "u3"],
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
});
