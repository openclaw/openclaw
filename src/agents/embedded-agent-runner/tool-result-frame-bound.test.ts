import { expect, it } from "vitest";
import { wrapExternalContent } from "../../security/external-content.js";
import type { AgentMessage } from "../runtime/index.js";
import { estimateToolResultTextChars } from "./tool-result-text-budget.js";
import { truncateToolResultMessage } from "./tool-result-truncation.js";

it("keeps wrapped bodies inside closed frames at the embedded result cap", () => {
  const first = wrapExternalContent("PAGE-A", { source: "api" });
  const second = wrapExternalContent("HEAD" + "b".repeat(20_000) + "TAIL", { source: "api" });
  const end = second.slice(second.lastIndexOf("<<<END_"));
  const message: Extract<AgentMessage, { role: "toolResult" }> = {
    role: "toolResult",
    toolCallId: "fixture",
    toolName: "fixture",
    isError: false,
    timestamp: 0,
    content: [
      { type: "text", text: first },
      { type: "text", text: second },
    ],
  };
  const output = truncateToolResultMessage(message, 4_000, { minimumRawWeight: 2 });
  const text = output.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
  expect(text[0]).toBe(first);
  expect(text[1]).toContain("HEAD");
  expect(text[1]).toContain("TAIL");
  expect(text[1]).toContain(end + "\n\n[... ");
  expect(
    text.reduce(
      (sum, block) => sum + estimateToolResultTextChars(block, { minimumRawWeight: 2 }),
      0,
    ),
  ).toBeLessThanOrEqual(4_000);
});
