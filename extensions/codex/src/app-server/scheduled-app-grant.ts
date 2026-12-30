import type { CodexRunAttemptParams } from "./attempt-params.js";

export function resolveScheduledCodexAppGrant(
  params: Pick<
    CodexRunAttemptParams,
    "scheduledRuntimeAuthority" | "scheduledOwnerToolPolicyRestricted"
  >,
): CodexRunAttemptParams["scheduledRuntimeAuthority"] {
  return params.scheduledOwnerToolPolicyRestricted === true
    ? undefined
    : params.scheduledRuntimeAuthority;
}
