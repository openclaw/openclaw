import { describe, expect, it } from "vitest";
import { validateSessionsNewChatShownParams } from "../index.js";

describe("sessions.newChat.shown schema", () => {
  it("takes an optional shown flag with the page's agent", () => {
    expect(validateSessionsNewChatShownParams({ agentId: "main" })).toBe(true);
    expect(validateSessionsNewChatShownParams({ agentId: "main", shown: false })).toBe(true);
    expect(
      validateSessionsNewChatShownParams({ agentId: "main", model: "local/qwen", shown: true }),
    ).toBe(true);
    for (const shown of ["false", 0, null]) {
      expect(validateSessionsNewChatShownParams({ agentId: "main", shown })).toBe(false);
    }
    expect(validateSessionsNewChatShownParams({ shown: false })).toBe(false);
    expect(validateSessionsNewChatShownParams({ agentId: "main", hidden: true })).toBe(false);
  });
});
