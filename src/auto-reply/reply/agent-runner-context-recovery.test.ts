import { expect, it } from "vitest";
import { buildContextOverflowRecoveryText } from "./agent-runner-context-recovery.js";

it("preserves the session with the built-in context overflow recovery hint", () => {
  const text = buildContextOverflowRecoveryText();
  expect(text).toContain("Switch to a model that can handle more chat history");
  expect(text).not.toMatch(/\/(?:compact|new)|try again/i);
  expect(text).not.toContain("reserveTokensFloor");
  expect(text).toContain("The chat is still in the same session.");
  expect(text).not.toContain("reset our conversation");
});
