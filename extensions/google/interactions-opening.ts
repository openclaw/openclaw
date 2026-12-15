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
      throw new Error(first.value.error.errorMessage ?? "Google Interactions request failed");
    }
    await annotateGooglePlanAuthError(first.value.error);
  }
  return { first, iterator };
}

async function annotateGooglePlanAuthError(error: { errorMessage?: string; errorCode?: string }) {
  const reason = readGooglePlanAuthError(error.errorMessage ?? "");
  if (!reason) {
    return;
  }
  error.errorCode =
    reason === "scope-missing" ? "google_plan_scope_missing" : "google_plan_client_disabled";
  if (reason === "scope-missing") {
    const { requestGooglePlanReconsent } = await import("./plan-oauth.js");
    await requestGooglePlanReconsent();
  }
}
