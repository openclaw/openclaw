import { expect, it } from "vitest";
import { NoUsableProviderAuthSourceError } from "../agents/auth-profiles/selection-error.js";
import { FailoverError } from "../agents/failover/error.js";
import { throwFallbackFailureSummary } from "../agents/model-fallback-attempt.js";
import {
  MODEL_FALLBACK_SKIPPED_CODE,
  type FallbackAttempt,
  type ModelFallbackCandidate,
} from "../agents/model-fallback.types.js";
import { resolveCronAuthRecovery } from "./run-auth-recovery.js";

const requested = {
  provider: "fixture-primary",
  model: "first-model",
  routeOrigin: "requested",
  routeResolution: "resolved",
} satisfies ModelFallbackCandidate;
const fallback = {
  provider: "fixture-backup",
  model: "last-model",
  routeOrigin: "configured-fallback",
  routeResolution: "resolved",
} satisfies ModelFallbackCandidate;
const missing = 'No API key found for provider "fixture-backup".';

it.each([
  { scenario: "confirmed final failure", expected: "no-usable-account" },
  { scenario: "cooldown deferral", code: MODEL_FALLBACK_SKIPPED_CODE, expected: "none" },
  { scenario: "other provider", provider: requested.provider, expected: "none" },
  { scenario: "other model", model: requested.model, expected: "none" },
  { scenario: "diagnostic text only", untyped: true, expected: "none" },
] as const)("uses account evidence only from the actual terminal route: $scenario", (row) => {
  const lastError = new FailoverError(missing, {
    reason: "auth",
    provider: "provider" in row ? row.provider : fallback.provider,
    model: "model" in row ? row.model : fallback.model,
    cause: "untyped" in row ? new Error(missing) : new NoUsableProviderAuthSourceError(missing),
  });
  const attempts: FallbackAttempt[] = [
    { provider: requested.provider, model: requested.model, reason: "rate_limit", error: "busy" },
    {
      provider: fallback.provider,
      model: fallback.model,
      reason: "auth",
      error: missing,
      ...("code" in row ? { code: row.code } : {}),
    },
  ];
  let summary: unknown;
  try {
    throwFallbackFailureSummary({
      attempts,
      candidates: [requested, fallback],
      lastError,
      label: "models",
      formatAttempt: ({ error }) => error,
    });
  } catch (error) {
    summary = error;
  }
  expect(summary).toBeInstanceOf(FailoverError);
  if (!(summary instanceof FailoverError)) {
    throw new Error("Expected production fallback summary");
  }
  expect(resolveCronAuthRecovery(summary)).toEqual({ kind: row.expected });
});
