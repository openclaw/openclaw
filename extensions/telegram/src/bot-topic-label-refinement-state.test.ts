import { describe, expect, it } from "vitest";
import {
  advanceConversationLabelRefinement,
  buildConversationLabelRefinementSource,
  resolveConversationLabelTaskSource,
  type ConversationLabelRefinementState,
} from "./bot-topic-label-refinement-state.js";

const skillCommands = [{ name: "review", skillName: "review", description: "Review" }];
const task = (userMessage: string, messageId: string) => ({
  sessionId: "s1",
  lifecycleRevision: "v1",
  currentName: "Original",
  currentNameRevision: 2,
  messageId,
  userMessage,
  skillCommands,
});
const initial = (): ConversationLabelRefinementState => ({
  sessionId: "s1",
  lifecycleRevision: "v1",
  generatedName: "Original",
  generatedNameRevision: 2,
  remainingMessages: 6,
  seenMessageIds: ["opening"],
});

describe("Telegram topic label refinement", () => {
  it("counts six unique tasks once and ignores controls and unavailable skills", () => {
    let state = initial();
    expect(advanceConversationLabelRefinement({ ...task("/status", "c"), state })).toBeUndefined();
    expect(
      advanceConversationLabelRefinement({ ...task("/missing test", "c"), state }),
    ).toBeUndefined();
    expect(
      advanceConversationLabelRefinement({
        ...task("/review test", "c"),
        state,
        skillCommands: [],
      }),
    ).toBeUndefined();
    for (let i = 1; i <= 6; i++) {
      const next = advanceConversationLabelRefinement({ ...task(`Task ${i}`, `${i}`), state });
      expect(next?.remainingMessages).toBe(6 - i);
      state = next!;
      expect(
        advanceConversationLabelRefinement({ ...task("Duplicate", `${i}`), state }),
      ).toBeUndefined();
    }
    expect(advanceConversationLabelRefinement({ ...task("Extra", "7"), state })).toBeUndefined();
    expect(resolveConversationLabelTaskSource("/review /tmp/file", skillCommands)).toBe(
      "/tmp/file",
    );
    expect(resolveConversationLabelTaskSource("/tmp/file summarize", [])).toBe(
      "/tmp/file summarize",
    );
  });

  it("keeps task filtering and UTF-16 limits from the shared source selector", () => {
    expect(resolveConversationLabelTaskSource("/status", [])).toBeNull();
    expect(resolveConversationLabelTaskSource("/review audit", skillCommands)).toBe("audit");
    const source = resolveConversationLabelTaskSource("x".repeat(999) + "😀", []);
    expect(source).toBe("x".repeat(999));
    const prompt = buildConversationLabelRefinementSource(
      { ...initial(), approvedTasks: ["a".repeat(149) + "😀"] },
      "b".repeat(149) + "😀",
    );
    expect(prompt).toBe("a".repeat(149) + "😀\n" + "b".repeat(149));
  });

  it("does not count a changed name, same-name edit, reset or another session", () => {
    const params = { ...task("Task", "1"), state: initial() };
    expect(
      advanceConversationLabelRefinement({ ...params, currentName: "Manual" }),
    ).toBeUndefined();
    expect(
      advanceConversationLabelRefinement({ ...params, currentNameRevision: 3 }),
    ).toBeUndefined();
    expect(advanceConversationLabelRefinement({ ...params, sessionId: "s2" })).toBeUndefined();
    expect(
      advanceConversationLabelRefinement({ ...params, lifecycleRevision: "v2" }),
    ).toBeUndefined();
  });

  it("uses only bounded approved excerpts and drops them before inference", () => {
    let state = initial();
    for (let i = 1; i <= 5; i++) {
      state = advanceConversationLabelRefinement({ ...task(`Approved ${i}`, `${i}`), state })!;
    }
    const source = buildConversationLabelRefinementSource(state, "Approved 6");
    for (let i = 1; i <= 6; i++) {
      expect(source).toContain(`Approved ${i}`);
    }
    expect(source).not.toContain("Unapproved history");
    state = advanceConversationLabelRefinement({ ...task("Approved 6", "6"), state })!;
    expect(state.approvedTasks).toEqual([]);
  });
});
