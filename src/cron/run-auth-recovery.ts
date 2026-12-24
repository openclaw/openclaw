import {
  classifyOAuthRefreshFailure,
  classifyOAuthRefreshFailureError,
  OAuthRefreshFailureError,
} from "../agents/auth-profiles/oauth-refresh-failure.js";
import { NoUsableProviderAuthSourceError } from "../agents/auth-profiles/selection-error.js";
import { FailoverError, findErrorProperty } from "../agents/failover/error.js";
import { classifySpecificProviderAccessFailure } from "../agents/failover/provider-access-failure.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../agents/model-fallback.types.js";
import { extractErrorHttpStatus } from "../shared/assistant-error-format.js";
import { isMissingCronPinnedProfile, type CronInferenceBinding } from "./inference-binding.js";
import type { CronAuthRecovery } from "./types.js";

export function cronSignInMessage(recovery: CronAuthRecovery | undefined): string | undefined {
  return recovery?.kind === "oauth" && recovery.provider === "openai"
    ? "Open Models and sign in to ChatGPT again to resume this automation."
    : undefined;
}

export function resolveCronAuthRecovery(
  error: FailoverError | string | undefined,
  binding?: CronInferenceBinding,
): CronAuthRecovery {
  const failover = typeof error === "string" ? undefined : error;
  const attempt = failover?.attempts?.at(-1);
  if (failover?.attempts && !attempt) {
    return { kind: "none" };
  }
  const cause = failover?.cause;
  // A skipped candidate can leave an earlier error as the summary's cause.
  const terminal = !attempt
    ? failover
    : attempt.code !== MODEL_FALLBACK_SKIPPED_CODE &&
        cause instanceof FailoverError &&
        !cause.attempts &&
        cause.provider === attempt.provider &&
        cause.model === attempt.model
      ? cause
      : undefined;
  if (
    terminal &&
    binding?.provider === "openai" &&
    binding.authRequirement === "subscription" &&
    typeof binding.profileId === "string" &&
    (isMissingCronPinnedProfile(terminal, binding.profileId) ||
      findErrorProperty(terminal, (candidate) =>
        candidate instanceof OAuthRefreshFailureError &&
        candidate.profileId === binding.profileId &&
        candidate.retryable === false
          ? true
          : undefined,
      ))
  ) {
    return { kind: "oauth", provider: "openai", reason: "sign_in_again" };
  }
  if (
    terminal &&
    findErrorProperty(cause, (candidate) =>
      candidate instanceof NoUsableProviderAuthSourceError ? true : undefined,
    )
  ) {
    return { kind: "no-usable-account" };
  }
  const selected = attempt ?? failover;
  const diagnostic = attempt
    ? attempt.errorIsProviderDiagnostic
      ? attempt.error
      : undefined
    : typeof error === "string"
      ? error
      : failover?.rawError;
  const oauthText = failover && !attempt ? failover.message : diagnostic;
  const structuredOAuth = failover && !attempt ? classifyOAuthRefreshFailureError(failover) : null;
  const oauth = structuredOAuth?.reason
    ? structuredOAuth
    : oauthText
      ? classifyOAuthRefreshFailure(oauthText)
      : null;
  if (oauth?.reason) {
    return { kind: "oauth", provider: oauth.provider, reason: oauth.reason };
  }
  const status =
    selected?.status ?? (diagnostic ? extractErrorHttpStatus(diagnostic)?.code : undefined);
  return classifySpecificProviderAccessFailure({
    message: diagnostic,
    status,
    code: selected?.code,
  }) === "api_key_rejected"
    ? { kind: "api-key-rejected" }
    : { kind: "none" };
}
