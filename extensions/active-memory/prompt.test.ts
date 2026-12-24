import { describe, expect, it } from "vitest";
import { normalizeActiveSummary } from "./prompt.js";

describe("normalizeActiveSummary", () => {
  it.each([
    "The search returned unrelated notes. NONE",
    "I found only an old preference.\r\n  NONE.  ",
    'The only note says "prefers aisle seats."\n\nNONE',
    "搜索结果与问题无关。\nNONE",
    "The notes do not help. **NONE**",
    "The notes do not help.\n\n`NONE`",
    "The notes do not help.\n*NONE*.",
    "The notes do not help.\nNONE:",
  ])("respects a final standalone NONE response: %s", (summary) => {
    expect(normalizeActiveSummary(summary)).toBeNull();
  });

  it.each([
    "The user's preferred value is NONE.",
    "The user set the fallback to **NONE**",
    "Allowed values are `AUTO` and `NONE`.",
    "User's saved status text is `Retry disabled. NONE`.",
    "The banner reads **Offline. NONE**",
    "Fallback values: NONE",
    "The file is named profile.NONE",
    "Remaining allergies: none.",
    "The user is allergic to peanuts.\n\nKnown medication allergies:\nNONE",
    "User prefers window seats. Dietary restrictions? NONE.",
    "The user is allergic to peanuts.\n\n## Medication allergies\n\nNONE",
    "Medication allergies on file:\n1. NONE",
  ])("preserves a memory that mentions none: %s", (summary) => {
    expect(normalizeActiveSummary(summary)).toBe(summary.replace(/\s+/g, " "));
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
