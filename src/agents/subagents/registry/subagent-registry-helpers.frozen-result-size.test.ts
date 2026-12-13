import { expect, it } from "vitest";
import { capFrozenResultText } from "./subagent-registry-helpers.js";

it("reports the exact size of a truncated frozen result", () => {
  const result = capFrozenResultText("x".repeat(100 * 1024 + 1));

  expect(result).toContain("[truncated: frozen completion output exceeded 100KB (102401 bytes)]");
  expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(100 * 1024);
});
