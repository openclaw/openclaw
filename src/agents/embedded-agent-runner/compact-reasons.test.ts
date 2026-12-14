import { expect, it } from "vitest";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { resolveFailoverReasonFromError } from "../failover-error.js";
import {
  classifyCompactionReason,
  isBenignCompactionSkipResult,
  isBenignCompactionSkipReason,
  resolveCompactionFailure,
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
