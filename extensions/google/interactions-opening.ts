import type { AssistantMessageEvent } from "openclaw/plugin-sdk/llm";
import { readGooglePlanAuthError } from "./plan-errors.js";

export async function openGoogleInteraction(
  source: AsyncIterable<AssistantMessageEvent>,
  perUserQuota: boolean,
) {
  const iterator = source[Symbol.asyncIterator]();
  // The adapter emits start only after the guarded HTTP request succeeds.
  // Retry opening failures, never an error after streaming has started.
  const first = await iterator.next();
  if (!first.done && first.value.type === "error") {
    if (!perUserQuota) {
      await iterator.return?.();
      const failure = new Error(
        first.value.error.errorMessage ?? "Google Interactions request failed",
      );
      throw first.value.error.errorCode === "openclaw.provider_headers_timeout"
        ? Object.assign(failure, { code: Symbol.for("openclaw.provider_headers_timeout") })
        : failure;
    }
    annotateGooglePlanAuthError(first.value.error);
  }
  return { first, iterator };
}

function annotateGooglePlanAuthError(error: { errorMessage?: string; errorCode?: string }) {
  const reason = readGooglePlanAuthError(error.errorMessage ?? "");
  if (!reason) {
    return;
  }
  error.errorCode =
    reason === "scope-missing" ? "google_plan_scope_missing" : "google_plan_client_disabled";
}
