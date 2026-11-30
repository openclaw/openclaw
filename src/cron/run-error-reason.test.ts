import { describe, expect, it } from "vitest";
import {
  resolveCronAgentErrorClassification,
  resolveCronRunErrorReason,
} from "./run-error-reason.js";

describe("resolveCronRunErrorReason", () => {
  it("keeps permanent local script errors out of provider timeout classification", () => {
    expect(
      resolveCronRunErrorReason("cron script failed: request timed out", undefined, {
        kind: "permanent",
      }),
    ).toBeUndefined();
  });

  it("preserves genuine script timeout classification", () => {
    expect(
      resolveCronRunErrorReason("cron script failed", undefined, {
        kind: "reason",
        reason: "timeout",
      }),
    ).toBe("timeout");
  });

  it("preserves provider error classification for other cron failures", () => {
    expect(resolveCronRunErrorReason("internal_error from provider", "anthropic")).toBe("timeout");
  });

  it("classifies a Codex usage-limit message as rate_limit instead of leaving it unresolved", () => {
    // Regression for #206434: a cron run that failed with this exact Codex usage-limit text
    // settled on errorReason "unknown" because the run-level failure path never resolved a
    // reason from the error before classifying it. This message is already proven to classify
    // as rate_limit (see failover-classification.legacy-billing-a.cases.ts case 21).
    const codexUsageLimitMessage =
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"You\\u0027ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), try again after 11:34 AM."}}';
    expect(resolveCronRunErrorReason(codexUsageLimitMessage, "openai")).toBe("rate_limit");
  });
});

it.each([
  { reason: "failed", expected: { kind: "permanent" } },
  { reason: "hard_timeout", expected: { kind: "reason", reason: "timeout" } },
  { reason: "cancelled", expected: { kind: "aborted" } },
  { reason: "superseded", expected: { kind: "aborted" } },
  {
    reason: "failed",
    stopReason: "auth-revoked",
    expected: { kind: "reason", reason: "auth_permanent" },
  },
] as const)(
  "keeps $reason/$stopReason precedence over a recorded configuration refusal",
  (test) => {
    expect(
      resolveCronAgentErrorClassification(
        {
          status: "error",
          reason: test.reason,
          ...("stopReason" in test ? { stopReason: test.stopReason } : {}),
        },
        undefined,
        { kind: "permanent" },
      ),
    ).toEqual(test.expected);
  },
);
