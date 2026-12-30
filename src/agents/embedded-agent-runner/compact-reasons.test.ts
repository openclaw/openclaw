import { expect, it } from "vitest";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { resolveFailoverReasonFromError } from "../failover-error.js";
import {
  classifyCompactionReason,
  isBenignCompactionSkipResult,
  isBenignCompactionSkipReason,
  type CompactionReasonCode,
  isCompactionSkipCode,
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

it("classifies 'Unknown model: ...' as unknown_model", () => {
  // surfaces when DEFAULT_PROVIDER/DEFAULT_MODEL fallback hits an unsupported model
  // — e.g. volitional compaction without provider/model passed routes to openai/gpt-5.4
  expect(classifyCompactionReason("Unknown model: openai/gpt-5.4")).toBe("unknown_model");
  expect(classifyCompactionReason("unknown model: foo/bar")).toBe("unknown_model");
});

it("returns 'unknown' for an empty / missing reason", () => {
  expect(classifyCompactionReason()).toBe("unknown");
  expect(classifyCompactionReason("")).toBe("unknown");
});

it("return type is the closed CompactionReasonCode union", () => {
  // Compile-time: assigning to CompactionReasonCode forces the union shape.
  const code: CompactionReasonCode = classifyCompactionReason("nothing to compact");
  expect(code).toBe("no_compactable_entries");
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

const ALL_CODES: ReadonlyArray<CompactionReasonCode> = [
  "unknown",
  "no_compactable_entries",
  "unknown_model",
  "below_threshold",
  "already_compacted",
  "deferred_background",
  "live_context_still_exceeds_target",
  "transcript_persistence_failed",
  "guard_blocked",
  "summary_failed",
  "timeout",
  "provider_error_4xx",
  "provider_error_5xx",
];

const SKIP_CODES = new Set<CompactionReasonCode>([
  "no_compactable_entries",
  "below_threshold",
  "already_compacted",
  "deferred_background",
]);

it.each(ALL_CODES)("isCompactionSkipCode classifies %s correctly as skip vs non-skip", (code) => {
  expect(isCompactionSkipCode(code)).toBe(SKIP_CODES.has(code));
});
