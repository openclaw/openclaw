import { expect, it } from "vitest";
import { sanitizeApprovalAgentPurpose } from "./approval-purpose.js";

it("omits missing or oversized agent prose without requiring an explanation", () => {
  for (const value of [undefined, null, 12, " \n\t ", "x".repeat(32_769)]) {
    expect(sanitizeApprovalAgentPurpose(value)).toBeUndefined();
  }
});

it("keeps purpose single-line and makes spoofing controls visible", () => {
  expect(sanitizeApprovalAgentPurpose("  Check\nservice\tstate\u202E\u0000  ")).toBe(
    "Check service state\\u{202E}\\u{0}",
  );
});

it("redacts complete secrets before applying the display limit", () => {
  const secret = "ghp_" + "a".repeat(36);
  const purpose = sanitizeApprovalAgentPurpose("Check " + secret + " " + "x".repeat(300));
  expect(purpose).not.toContain(secret);
  expect(purpose).toMatch(/^Check /);
  expect(purpose).toHaveLength(240);
  expect(purpose).toMatch(/…$/u);
});

it("bounds astral text without splitting a surrogate pair", () => {
  const purpose = sanitizeApprovalAgentPurpose("x".repeat(238) + "😀".repeat(5));
  expect(purpose).toBe("x".repeat(238) + "…");
  expect(purpose?.isWellFormed()).toBe(true);
});
