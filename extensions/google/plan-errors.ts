import type { ProviderFailoverErrorContext } from "openclaw/plugin-sdk/plugin-entry";

const UPGRADE_URL =
  "https://one.google.com/settings?expand=upgrade&g1_last_touchpoint=64&g1_landing_page=75&utm_source=ai_studio&utm_campaign=ais_gemini_api_upsell&utm_medium=web";

type PlanError =
  | { kind: "allowance"; resetsIn?: string }
  | { kind: "not-entitled" }
  | { kind: "failed" };

function readPlanReset(errorMessage: string): string | undefined {
  const seconds = Number(/;\s*Retry-After:\s*(\d+(?:\.\d+)?) seconds$/.exec(errorMessage)?.[1]);
  if (Number.isFinite(seconds) && seconds >= 300) {
    let remaining = Math.ceil(seconds);
    const parts: string[] = [];
    for (const [scale, unit] of [
      [86400, "day"],
      [3600, "hour"],
      [60, "minute"],
      [1, "second"],
    ] as const) {
      const count = Math.floor(remaining / scale);
      remaining %= scale;
      if (count > 0) {
        parts.push(`${count} ${unit}${count === 1 ? "" : "s"}`);
      }
      if (parts.length === 2) {
        break;
      }
    }
    return parts.join(", ");
  }
  return /refreshes in ((?:\d+ (?:days?|hours?|minutes?|seconds?)(?:, | and )?)+)/i.exec(
    errorMessage,
  )?.[1];
}

function readPlanError({ errorMessage, status, code }: ProviderFailoverErrorContext) {
  const httpStatus = status ?? Number(/\bHTTP (\d{3})\b/.exec(errorMessage)?.[1]);
  if (/completed with status: failed\b/i.test(errorMessage)) {
    return { kind: "failed" } satisfies PlanError;
  }
  if (code === "google_plan_allowance_exhausted") {
    return { kind: "allowance", resetsIn: readPlanReset(errorMessage) } satisfies PlanError;
  }
  // API keys get 402 too (prepaid credit used up), so a refusal counts only when it names the plan.
  if (
    (httpStatus === 402 || httpStatus === 403) &&
    /AI Ultra|one\.google\.com/i.test(errorMessage)
  ) {
    return { kind: "not-entitled" } satisfies PlanError;
  }
  return undefined;
}

export function classifyGooglePlanError(ctx: ProviderFailoverErrorContext) {
  switch (readPlanError(ctx)?.kind) {
    case "allowance":
      return "rate_limit" as const;
    case "not-entitled":
      return "billing" as const;
    case "failed":
      return "server_error" as const;
    default:
      return undefined;
  }
}

export function formatGooglePlanError(ctx: ProviderFailoverErrorContext): string | undefined {
  const error = readPlanError(ctx);
  if (error?.kind === "allowance") {
    return `You've used your Google AI Ultra plan allowance for Gemini in OpenClaw.${error.resetsIn ? ` It refreshes in ${error.resetsIn}.` : ""} Until then, use a Gemini API key.`;
  }
  if (error?.kind === "not-entitled") {
    // Chat titles the notice with the first line, so the long upgrade link goes below it.
    return `This Google account has no eligible Google AI Ultra plan.\nUpgrade to Google AI Ultra: ${UPGRADE_URL}\nOr use a Gemini API key.`;
  }
  return undefined;
}
