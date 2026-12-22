import { expect, it } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { normalizeCronRunErrorText } from "./execution-errors.js";

it.each([false, true])(
  "renders uncertain cron writes with the shared recovery guidance (sibling: %s)",
  (sibling) => {
    const unknown = new SqliteWorkerError("PRIVATE_DATABASE_DETAIL", "outcome-unknown");
    const primary = sibling ? new Error("PRIVATE_PUBLICATION_DETAIL") : unknown;
    const error = new AggregateError(
      [primary, sibling ? unknown : new Error("PRIVATE_CLEANUP_DETAIL")],
      "PRIVATE_AGGREGATE",
      {
        cause: primary,
      },
    );
    const text = normalizeCronRunErrorText(error);
    expect(text).toMatch(/confirm|saved/i);
    expect(text).toMatch(/check|reopen|retry/i);
    expect(text).not.toContain("PRIVATE_");
  },
);

it("keeps the provider's reason in cron run errors", () => {
  const error = new FailoverError(
    "The AI service is temporarily overloaded. Please try again in a moment.",
    {
      reason: "overloaded",
      rawError: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    },
  );
  expect(normalizeCronRunErrorText(error)).toBe(
    "The AI service is temporarily overloaded. Please try again in a moment.\n\nError details: Overloaded",
  );
});

it("keeps the provider's reason in cron rate-limit errors", () => {
  const error = new FailoverError(
    "⚠️ The AI service needs a short break. Please try again in a few minutes.",
    {
      reason: "rate_limit",
      rawError:
        '429 {"error":{"type":"rate_limit_error","message":"Rate limit reached for requests"}}',
    },
  );
  expect(normalizeCronRunErrorText(error)).toBe(
    "⚠️ The AI service needs a short break. Please try again in a few minutes.\n\nError details: Rate limit reached for requests",
  );
});
