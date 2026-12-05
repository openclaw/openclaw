import { describe, expect, it } from "vitest";
import { resolveCompactionRecoveryLifecycleError } from "../compaction-recovery-lifecycle-error.js";
import {
  classifyFailoverReason,
  isLikelyContextOverflowError,
  isProviderRequestSizeCeilingError,
} from "./classify.js";
import { isContextOverflowError } from "./context-overflow.js";

// Groq states both numbers in the refusal, so the two shapes are separable by wording alone.
const GROQ_OVERSIZED_REQUEST_413 =
  "413 Request too large for model `openai/gpt-oss-120b` in organization `org_x` " +
  "service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 8098, " +
  "please reduce your message size and try again.";
const OMLX_PREFILL_MEMORY_MESSAGES = [
  "oMLX memory guard aborted this request mid-prefill: ... process memory limit exceeded ...",
  "400 oMLX prefill memory guard rejected this prompt ...",
] as const;
describe("isProviderRequestSizeCeilingError", () => {
  it("does not read an RPM pair when TPM is only mentioned elsewhere", () => {
    // Groq states the throttled unit in the same clause as its figures. A message whose only
    // stated pair is denominated in requests, with TPM named somewhere else, would otherwise
    // compare a request count against a token budget and end a session waiting would clear.
    expect(
      isProviderRequestSizeCeilingError(
        "429 Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` on " +
          "requests per minute (RPM): Limit 30, Used 30, Requested 100, please try again in 2s. " +
          "See the tokens per minute (TPM) guidance for details.",
      ),
    ).toBe(false);
  });

  it("reads the token pair when a request count is stated first", () => {
    // Both units appear with figures; only the token-denominated pair may decide the ceiling.
    expect(
      isProviderRequestSizeCeilingError(
        "429 Rate limit reached on requests per minute (RPM): Limit 30, Requested 1. " +
          "Also on tokens per minute (TPM): Limit 8000, Requested 8098.",
      ),
    ).toBe(true);
  });

  it.each([["no message", undefined]])("returns false for %s", (_name, message) => {
    expect(isProviderRequestSizeCeilingError(message)).toBe(false);
  });
});

describe("provider request-size ceilings worded as TPM limits", () => {
  it("treats a request larger than the whole token limit as overflow", () => {
    expect(isContextOverflowError(GROQ_OVERSIZED_REQUEST_413)).toBe(true);
    expect(isLikelyContextOverflowError(GROQ_OVERSIZED_REQUEST_413)).toBe(true);
    expect(classifyFailoverReason(GROQ_OVERSIZED_REQUEST_413)).toBe("context_overflow");
  });

  it.each([["states neither size", "413 request too large: 203557 tokens per minute (TPM)"]])(
    "keeps a TPM refusal that %s a rate limit",
    (_name, message) => {
      expect(isContextOverflowError(message)).toBe(false);
      expect(isLikelyContextOverflowError(message)).toBe(false);
      expect(classifyFailoverReason(message)).toBe("rate_limit");
    },
  );
});

describe("oMLX prefill memory pressure", () => {
  it.each(OMLX_PREFILL_MEMORY_MESSAGES)(
    "classifies the provider memory-guard message as recoverable context overflow: %s",
    (message) => {
      expect(isContextOverflowError(message)).toBe(true);
      expect(isLikelyContextOverflowError(message)).toBe(true);
      expect(classifyFailoverReason(message)).toBe("context_overflow");
    },
  );

  it("does not classify generic memory failures as context overflow", () => {
    expect(isContextOverflowError("process ran out of memory while loading model weights")).toBe(
      false,
    );
    expect(isContextOverflowError("oMLX memory guard rejected model loading before decode")).toBe(
      false,
    );
    expect(isContextOverflowError("context length exceeded")).toBe(true);
  });

  it.each(OMLX_PREFILL_MEMORY_MESSAGES)(
    "surfaces compaction recovery lifecycle text for the provider message: %s",
    (message) => {
      const result = {
        meta: {
          durationMs: 0,
          finalAssistantVisibleText: "Auto-compaction failed after the recovery attempt.",
          error: { kind: "compaction_failure" as const, message: "Summary output budget exhausted" },
        },
      } as Parameters<typeof resolveCompactionRecoveryLifecycleError>[0];
      expect(resolveCompactionRecoveryLifecycleError(result, message)).toBe(
        "Auto-compaction failed after the recovery attempt.",
      );
    },
  );

  it("does not select compaction recovery for a generic process memory failure", () => {
    const result = {
      meta: {
        durationMs: 0,
        error: { kind: "compaction_failure" as const, message: "Summary output budget exhausted" },
      },
    } as Parameters<typeof resolveCompactionRecoveryLifecycleError>[0];
    expect(
      resolveCompactionRecoveryLifecycleError(
        result,
        "process ran out of memory while loading model weights",
      ),
    ).toBeUndefined();
  });
});
