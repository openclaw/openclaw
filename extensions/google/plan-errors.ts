import type { ProviderFailoverErrorContext } from "openclaw/plugin-sdk/plugin-entry";

const UPGRADE_URL = "https://ai.dev/ultra";

// The Interactions transport reports a malformed response under this error type and code.
// Chat copy stays fixed: the provider message and any tool payload it names are not safe to replay.
const GOOGLE_STREAM_FAILURE_COPY =
  "The Google model stopped before returning an answer. Try again, or choose another Gemini model.";

function isMalformedInteractionsStream({ code, errorType }: ProviderFailoverErrorContext): boolean {
  return errorType === "google_interactions_stream_error" && code === "malformed_response";
}

type PlanError =
  | { kind: "allowance"; resetsIn?: string }
  | { kind: "not-entitled" }
  | { kind: "not-on-plan" }
  | { kind: "region" }
  | { kind: "scope-missing" | "client-disabled" }
  | { kind: "unavailable" | "permission-propagating" }
  | { kind: "failed" };

export function readGooglePlanAuthError(
  errorMessage: string,
  status?: number,
): "scope-missing" | "client-disabled" | undefined {
  const httpStatus = status ?? Number(/\bHTTP (\d{3})\b/.exec(errorMessage)?.[1]);
  if (httpStatus !== 403) {
    return undefined;
  }
  if (/\bSERVICE_DISABLED\b|OAuth client is not authorized/i.test(errorMessage)) {
    return "client-disabled";
  }
  if (
    /\bACCESS_TOKEN_SCOPE_INSUFFICIENT\b|insufficient authentication scopes/i.test(errorMessage)
  ) {
    return "scope-missing";
  }
  return undefined;
}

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
  if (code === "google_plan_scope_missing") {
    return { kind: "scope-missing" } satisfies PlanError;
  }
  if (code === "google_plan_client_disabled") {
    return { kind: "client-disabled" } satisfies PlanError;
  }
  if (code === "google_plan_unavailable") {
    return { kind: "unavailable" } satisfies PlanError;
  }
  if (code === "google_plan_permission_propagating") {
    return { kind: "permission-propagating" } satisfies PlanError;
  }
  if (/completed with status: failed\b/i.test(errorMessage)) {
    return { kind: "failed" } satisfies PlanError;
  }
  if (code === "google_plan_allowance_exhausted") {
    return { kind: "allowance", resetsIn: readPlanReset(errorMessage) } satisfies PlanError;
  }
  if (code === "google_plan_not_on_plan") {
    return { kind: "not-on-plan" } satisfies PlanError;
  }
  if (code === "google_plan_region_unsupported") {
    return { kind: "region" } satisfies PlanError;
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
    case "scope-missing":
    case "client-disabled":
      return "auth_permanent" as const;
    case "unavailable":
      return { reason: "server_error", retryDelaysMs: [2_000, 4_000] } as const;
    case "permission-propagating":
      return {
        reason: "server_error",
        retryDelaysMs: [2_000, 4_000, 8_000, 15_000, 30_000],
      } as const;
    case "allowance":
      return "rate_limit" as const;
    case "not-entitled":
      return "billing" as const;
    case "not-on-plan":
    case "region":
      return "route_unavailable" as const;
    case "failed":
      return "server_error" as const;
    default:
      return undefined;
  }
}

export function formatGooglePlanError(ctx: ProviderFailoverErrorContext): string | undefined {
  if (isMalformedInteractionsStream(ctx)) {
    return GOOGLE_STREAM_FAILURE_COPY;
  }
  const error = readPlanError(ctx);
  if (error?.kind === "scope-missing") {
    return 'Google no longer grants OpenClaw the Gemini permission.\nSign in again and keep "Use your Google Account to access generative AI capabilities" checked.';
  }
  if (error?.kind === "client-disabled") {
    return "Google has disabled Gemini access for OpenClaw’s sign-in.\nSigning in again won’t help. Use a Gemini API key instead.";
  }
  if (error?.kind === "permission-propagating") {
    return "Google hasn’t finished enabling your Gemini permission.\nWait a few minutes, then try again. You don’t need to sign in again.";
  }
  if (error?.kind === "allowance") {
    return `You've used your Google AI Ultra plan allowance for Gemini in OpenClaw.${error.resetsIn ? ` It refreshes in ${error.resetsIn}.` : ""}\nUntil then, use a Gemini API key and claim the monthly Gemini API credits included with Ultra. Antigravity's limits are separate: https://ai.dev/connect`;
  }
  if (error?.kind === "not-on-plan") {
    return "This model or feature isn't included in your Google AI Ultra plan.\nChoose Gemini 4 Hydrogen, Neon, Carbon, or Gemini 3.5 Flash-Lite, or use a Gemini API key. Guide: https://ai.dev/connect";
  }
  if (error?.kind === "region") {
    return "Google AI Ultra plan access isn't available in your region.\nCheck Google's supported regions and turn off VPNs or proxies that route through an unsupported region: https://ai.dev/connect";
  }
  if (error?.kind === "not-entitled") {
    return `This Google account has no eligible Google AI Ultra plan.\nUpgrade to Google AI Ultra: ${UPGRADE_URL}\nOr use a Gemini API key.`;
  }
  return undefined;
}
