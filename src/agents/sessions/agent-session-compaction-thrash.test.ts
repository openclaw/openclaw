import { expect, it } from "vitest";
import { fitCompactionSummary } from "../../../packages/agent-core/src/harness/compaction/compaction-summary-budget.js";

it("uses the whole budget when the required summary parts cannot fit in half", () => {
  const required = "Required request context. ".repeat(20);
  const fitted = fitCompactionSummary(200, (maxChars) =>
    maxChars < required.length
      ? undefined
      : { summary: `${required}${"detail ".repeat(200)}`.slice(0, maxChars) },
  );
  expect(fitted.ok && fitted.value.summary.startsWith(required)).toBe(true);
});
