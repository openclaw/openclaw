import { describe, expect, it } from "vitest";
import { normalizeActiveSummary } from "./prompt.js";

describe("normalizeActiveSummary", () => {
  it.each(["The notes do not help.\r\n\r\n[[NONE]]", "The notes do not help.\n**[[NONE]]**."])(
    "respects an explained decline: %s",
    (reply) => {
      expect(normalizeActiveSummary(reply)).toBeNull();
    },
  );

  it.each([
    "The user is allergic to peanuts.\n\n## Medication allergies.\n\nNONE",
    "The user is allergic to peanuts.\n\nKnown medication allergies:\nNONE",
    "User prefers window seats. Dietary restrictions? NONE.",
    "User's saved placeholder is [[NONE]]",
  ])("preserves a recalled value of NONE: %s", (reply) => {
    expect(normalizeActiveSummary(reply)).toBe(reply.replace(/\s+/g, " "));
  });

  it.each([
    "Hello! How can I help you today?",
    "It seems like your message got cut off. Could you provide more details?",
    "Please let me know if you need help.",
    "您好！请问有什么可以帮助您的吗？",
    "当前模型是 example/model。如果您需要帮助，请告诉我。",
  ])("rejects anchored assistant chitchat: %s", (summary) => {
    expect(normalizeActiveSummary(summary)).toBeNull();
  });

  it.each([
    "User's favorite food is ramen.",
    "Hello Kitty is the user's favorite character.",
    "User prefers vendors that provide more details about their supply chain.",
    "用户偏好能提供更多详细信息的供应商。",
  ])("keeps grounded summary text that shares chitchat words: %s", (summary) => {
    expect(normalizeActiveSummary(summary)).toBe(summary);
  });
});
