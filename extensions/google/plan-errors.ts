import type { ProviderFailoverErrorContext } from "openclaw/plugin-sdk/plugin-entry";

// Google AI Ultra plan refusals (Google "Production error matrix"). Only plan responses name
// the plan or link Google AI plans, so API-key errors keep OpenClaw's default handling.
const UPGRADE_URL =
  "https://one.google.com/settings?expand=upgrade&g1_last_touchpoint=64&g1_landing_page=75&utm_source=ai_studio&utm_campaign=ais_gemini_api_upsell&utm_medium=web";

// The Interactions transport reports a malformed response under this error type and code.
// Chat copy stays fixed: the provider message and any tool payload it names are not safe to replay.
const GOOGLE_STREAM_FAILURE_COPY =
  "The Google model stopped before returning an answer. Try again, or choose another Gemini model.";

function isMalformedInteractionsStream({ code, errorType }: ProviderFailoverErrorContext): boolean {
  return errorType === "google_interactions_stream_error" && code === "malformed_response";
}

type PlanError =
  | { kind: "daily-limit"; pool: string; resetsIn?: string }
  | { kind: "not-entitled" }
  | { kind: "failed" };

function readPlanError({ errorMessage, status, modelId }: ProviderFailoverErrorContext) {
  const httpStatus = status ?? Number(/\bHTTP (\d{3})\b/.exec(errorMessage)?.[1]);
  if (/completed with status: failed\b/i.test(errorMessage)) {
    return { kind: "failed" } satisfies PlanError;
  }
  const daily = /reached today's AI Ultra limit(?: for ([\w.-]+))?/i.exec(errorMessage);
  if (httpStatus === 429 && daily) {
    const model = daily[1] ?? modelId?.replace(/^google\//, "") ?? "this model";
    // gemini-flash-lite-latest draws from the gemini-3.5-flash-lite daily pool.
    const pool = model === "gemini-flash-lite-latest" ? "gemini-3.5-flash-lite" : model;
    const resetsIn =
      /refreshes in ((?:\d+ (?:days?|hours?|minutes?|seconds?)(?:, | and )?)+)/i.exec(
        errorMessage,
      )?.[1];
    return { kind: "daily-limit", pool, resetsIn } satisfies PlanError;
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
    case "daily-limit":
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
  if (isMalformedInteractionsStream(ctx)) {
    return GOOGLE_STREAM_FAILURE_COPY;
  }
  const error = readPlanError(ctx);
  if (error?.kind === "daily-limit") {
    // Google: pause with the reset countdown and other models, never an upgrade link.
    return `You've reached today's Google AI Ultra plan limit for ${error.pool}.${error.resetsIn ? ` It refreshes in ${error.resetsIn}.` : ""} Until then, switch to another Gemini model or use a Gemini API key.`;
  }
  if (error?.kind === "not-entitled") {
    // Chat titles the notice with the first line, so the long upgrade link goes below it.
    return `This Google account has no eligible Google AI Ultra plan.\nUpgrade to Google AI Ultra: ${UPGRADE_URL}\nOr use a Gemini API key.`;
  }
  return undefined;
}
