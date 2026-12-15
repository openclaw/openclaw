import { expect, it } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { normalizeCronRunErrorText } from "./execution-errors.js";

it.each(["openai", "fixture-proxy"])(
  "keeps the local cause and route in a %s cron failure",
  (provider) => {
    const message = "fixture does not support Ultrafast. Choose a supported speed.";
    const text = normalizeCronRunErrorText(
      new FailoverError(`LLM request rejected: ${message}`, {
        provider,
        model: "fixture",
        reason: "format",
        status: 400,
        code: "openclaw_unsupported_service_tier",
        rawError: message,
      }),
    );
    expect(text).toContain(`${provider}/fixture`);
    expect(text).toContain(message);
    expect(text.split(message)).toHaveLength(2);
    expect(text).not.toContain("\\");
    expect(text).not.toContain("HTTP 400");
  },
);

it("keeps a cron provider's reason while redacting account data", () => {
  const text = normalizeCronRunErrorText(
    new FailoverError("Provider rate limit", {
      provider: "fixture-proxy",
      model: "fixture",
      reason: "rate_limit",
      status: 429,
      rawError: "429 tokens per minute exceeded for org-fixture and person@example.test",
    }),
  );
  expect(text).toContain("fixture-proxy/fixture");
  expect(text).toContain("HTTP 429");
  expect(text).toContain("tokens per minute exceeded");
  expect(text).not.toMatch(/org-fixture|person@example\.test/u);
});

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
