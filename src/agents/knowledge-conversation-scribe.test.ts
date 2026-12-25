import { expect, it } from "vitest";
import { ConversationScribeWork } from "./knowledge-conversation-scribe.js";

it("accounts for held sources as incomplete without spending a learning slot", () => {
  const work = ConversationScribeWork.fromPrompt(
    "agent:main:scribe",
    [
      "- Conversations: active only, from any time.",
      "- Each run: learn up to 1 pending conversations.",
      "knowledge_plan_conversations",
    ].join("\n"),
  )!;
  const held = "agent:main:held";
  const fresh = "agent:main:fresh";
  const updatedAt = 1_800_000_000_000;
  const observe = (name: string, details: object) => work.observe(name, { details }, false);
  observe("sessions_list", { sessions: [held, fresh].map((key) => ({ key, updatedAt })) });
  expect(work.inventory()).toMatchObject({ batchLimit: 1, offset: 0 });
  observe("knowledge_plan_conversations", {
    held: [{ sessionKey: held, updatedAt, reason: "reset" }],
    pending: [fresh],
    covered: [],
    coveredCount: 0,
    remaining: 0,
  });
  expect(work.inventory()).toMatchObject({ batchLimit: 0, offset: 1 });
  for (const key of [held, fresh]) {
    const history = {
      sessionKey: key,
      offset: 0,
      hasMore: false,
      messages: [{ timestamp: updatedAt }],
    };
    work.historyAfter(key, history);
    observe("sessions_history", history);
  }
  expect(() => work.publicationWindow(held, updatedAt)).toThrow("No complete read");
  expect(work.publicationWindow(fresh, updatedAt)).toBe(updatedAt);
  observe("knowledge_finish_conversation", {
    sessionKey: fresh,
    through: updatedAt,
    state: "published",
    items: [{ key: "checkpoint" }],
  });
  expect(work.check()).toContain("held history gaps as incomplete");
  const report = "Scribe status: needs attention — 1 learned, 0 skipped, 1 incomplete, 0 remaining";
  expect(work.formatReport("Scribe status: on")).toBe(report);
  expect(work.checkReply(report)).toBeUndefined();
});
