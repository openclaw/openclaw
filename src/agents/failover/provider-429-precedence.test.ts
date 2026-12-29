import { describe, expect, it, vi } from "vitest";
import { classifyFailoverSignal } from "./classify.js";

describe("prepared provider HTTP 429 precedence", () => {
  it.each(["rate_limit", "billing", null, undefined, "timeout", "context_overflow"] as const)(
    "applies HTTP 429 precedence to the owner's %s decision",
    (reason) => {
      const classifyFailoverReason = vi.fn(() => reason ?? undefined);
      const providerPlugin =
        reason === null ? null : { id: "prepared-owner", classifyFailoverReason };
      const check = (message: string, expected: "billing" | "rate_limit", code?: string) => {
        expect(
          classifyFailoverSignal(
            { provider: "custom-route", status: 429, code, message },
            { providerPlugin },
          ),
        ).toEqual({ kind: "reason", reason: expected });
      };
      if (reason === "rate_limit" || reason === "billing") {
        check("insufficient_quota", reason, "OWNER_QUOTA");
        expect(classifyFailoverReason).toHaveBeenCalledOnce();
      } else if (reason == null) {
        check("insufficient_quota", "billing");
        check("Too many requests", "rate_limit");
      } else {
        check("Provider returned error", "rate_limit");
        check('Provider returned error\n{"error":{"code":"insufficient_quota"}}', "billing");
      }
    },
  );
});

it("preserves only an explicit OpenRouter endpoint data policy verdict on 404", () => {
  const refusal = "No endpoints found matching your data policy (Free model publication).";
  const classify = (
    provider: string,
    message: string,
    reason?: "route_unavailable" | "timeout",
    status?: number,
  ) => {
    const classifyFailoverReason = vi.fn(() => reason);
    const result = classifyFailoverSignal(
      { provider, status, message },
      { providerPlugin: { id: provider, classifyFailoverReason } },
    );
    if (message === `404 ${refusal}`) {
      expect(classifyFailoverReason).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));
    }
    return result;
  };
  const blocked = { kind: "reason", reason: "route_unavailable" };
  const missing = { kind: "reason", reason: "model_not_found" };
  expect(classify("openrouter", refusal, "route_unavailable", 404)).toEqual(blocked);
  expect(classify("openrouter", `404 ${refusal}`, "route_unavailable")).toEqual(blocked);
  expect(classify("openrouter", refusal, undefined, 404)).toEqual(missing);
  expect(classify("openrouter", refusal, "timeout", 404)).toEqual(missing);
  expect(classify("other", refusal, "route_unavailable", 404)).toEqual(missing);
  expect(classify("openrouter", "No endpoints found for x", "route_unavailable", 404)).toEqual(
    missing,
  );
});
