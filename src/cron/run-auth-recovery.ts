import {
  classifyOAuthRefreshFailure,
  classifyOAuthRefreshFailureError,
} from "../agents/auth-profiles/oauth-refresh-failure.js";
import { NoUsableProviderAuthSourceError } from "../agents/auth-profiles/selection-error.js";
import { FailoverError, findErrorProperty } from "../agents/failover/error.js";
import { classifySpecificProviderAccessFailure } from "../agents/failover/provider-access-failure.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../agents/model-fallback.types.js";
import { extractErrorHttpStatus } from "../shared/assistant-error-format.js";
import type { CronAuthRecovery } from "./types.js";

export function resolveCronAuthRecovery(
  error: FailoverError | string | undefined,
): CronAuthRecovery {
  const failover = typeof error === "string" ? undefined : error;
  const attempt = failover?.attempts?.at(-1);
  if (failover?.attempts && !attempt) {
    return { kind: "none" };
  }
  const cause = failover?.cause;
  // A skipped candidate can leave an earlier error as the summary's cause.
  if (
    (!attempt ||
      (attempt.code !== MODEL_FALLBACK_SKIPPED_CODE &&
        cause instanceof FailoverError &&
        !cause.attempts &&
        cause.provider === attempt.provider &&
        cause.model === attempt.model)) &&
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
