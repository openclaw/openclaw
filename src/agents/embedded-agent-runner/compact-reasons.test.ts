import { expect, it } from "vitest";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import {
  coerceToFailoverError,
  FailoverError,
  resolveFailoverReasonFromError,
} from "../failover-error.js";
import { CheckpointSummaryError } from "../sessions/compaction/checkpoint.js";
import {
  classifyCompactionReason,
  describeCompactionFailure,
  isBenignCompactionSkipResult,
  isBenignCompactionSkipReason,
  resolveCompactionFailoverError,
  resolveCompactionFailure,
  resolveCompactionResultFailoverReason,
} from "./compact-reasons.js";

it("explains transcript conflicts without discarding their typed cause", () => {
  const conflict = new SqliteTranscriptMutationConflictError("test-session");
  const error = new Error("Worker failed", { cause: conflict });
  const failure = resolveCompactionFailure({ error });
  expect(failure.error).toBe(error);
  expect(failure.reason).toContain("New messages arrived while compacting");
  expect(failure.reason).not.toContain("SQLite");
});

it.each(["AbortError", "caller abort"])("preserves %s despite stale cancellation", (kind) => {
  const error = new Error("Compaction cancelled");
  if (kind === "AbortError") {
    error.name = kind;
  }
  const abortSignal = kind === "caller abort" ? AbortSignal.abort(error) : undefined;
  const failure = resolveCompactionFailure({ error, abortSignal });
  expect(failure).toEqual({ reason: error.message, error });
  expect(failure.error).toBe(error);
  if (abortSignal) {
    expect(resolveFailoverReasonFromError(failure.error)).toBeNull();
  }
});

it.each([
  ['Authentication failed for "anthropic". Credentials may have expired.', "auth_failed"],
  ["Provider API error (429): too many requests", "provider_error_4xx"],
  ["OpenAI API error (500): upstream failed", "provider_error_5xx"],
])("classifies compaction failure %s", (reason, expected) => {
  expect(classifyCompactionReason(reason)).toBe(expected);
});

it("requires an explicit successful-result opt-in for empty transcripts", () => {
  const reason = "no real conversation messages";
  expect(isBenignCompactionSkipReason(reason)).toBe(false);
  expect(isBenignCompactionSkipResult({ ok: true, compacted: false, reason })).toBe(true);
  expect(isBenignCompactionSkipResult({ ok: false, compacted: false, reason })).toBe(false);
  expect(isBenignCompactionSkipResult({ ok: true, compacted: true, reason })).toBe(false);
});

it.each([undefined, "No API provider registered for api: ollama"])(
  "does not hide the failure reason %s",
  (reason) => {
    expect(isBenignCompactionSkipResult({ ok: true, compacted: false, reason })).toBe(false);
  },
);

it("unwraps CheckpointSummaryError requestFailures and preserves classified failover reasons", () => {
  const model = { provider: "anthropic", id: "claude-sonnet-4-6" };
  const wrap = (failures: ConstructorParameters<typeof CheckpointSummaryError>[1]) =>
    new CheckpointSummaryError("Compaction could not produce a summary.", failures);
  const rateLimited = wrap([
    { message: "429 status code (no body)", status: 429 },
    { message: "aborted", aborted: true },
  ]);
  expect(
    resolveCompactionFailoverError(new Error("wrapped", { cause: rateLimited }), model),
  ).toMatchObject({ reason: "rate_limit", status: 429, rawError: "429 status code (no body)" });
  expect(
    describeCompactionFailure(
      wrap([{ message: "Synthetic provider failure", errorType: "overloaded_error" }]),
    ),
  ).toMatchObject({ reason: "overloaded", rawError: "Synthetic provider failure" });
  expect(
    describeCompactionFailure(wrap([{ message: "400 status code (no body)", status: 400 }])),
  ).toMatchObject({ reason: undefined, status: 400 });
  expect(
    describeCompactionFailure(
      wrap([{ message: "400 status code (no body); Retry-After: 30 seconds", status: 400 }]),
    ),
  ).toMatchObject({ reason: undefined, status: 400 });
  const rateLimitRetry = describeCompactionFailure(
    wrap([{ message: "429 status code (no body); Retry-After: 30 seconds", status: 429 }]),
  );
  expect(rateLimitRetry).toMatchObject({
    reason: "rate_limit",
    status: 429,
    rawError: "429 status code (no body); Retry-After: 30 seconds",
  });
  expect(
    coerceToFailoverError(
      Object.assign(new Error(rateLimitRetry.rawError ?? rateLimitRetry.message), {
        status: rateLimitRetry.status,
      }),
      {
        provider: model.provider,
        model: model.id,
        reason: resolveCompactionResultFailoverReason(rateLimitRetry),
      },
    )?.rateLimitResetAt,
  ).toBeTypeOf("number");
  expect(
    describeCompactionFailure(
      new FailoverError("billing", { reason: "billing", provider: "openai", cause: rateLimited }),
    ),
  ).toMatchObject({ reason: "billing", provider: "openai" });
  expect(
    coerceToFailoverError(
      Object.assign(new Error("auth"), { status: 401, code: "selected_auth_profile_unavailable" }),
      {
        provider: model.provider,
        model: model.id,
        reason: resolveCompactionResultFailoverReason({
          reason: "auth",
          status: 401,
          code: "selected_auth_profile_unavailable",
          rawError: "auth",
        }),
      },
    ),
  ).toMatchObject({ reason: "auth", status: undefined });
  expect(
    resolveCompactionResultFailoverReason({ reason: "model_selection_locked" }),
  ).toBeUndefined();
});
