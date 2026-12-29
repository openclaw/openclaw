import type { CodexRunAttemptParams } from "./attempt-params.js";

export function resolveScheduledCodexAppGrant(
  params: Pick<
    CodexRunAttemptParams,
    "scheduledRuntimeAuthority" | "pluginHarnessScheduledOwnerToolPolicyRestricted"
  >,
): CodexRunAttemptParams["scheduledRuntimeAuthority"] {
  return params.pluginHarnessScheduledOwnerToolPolicyRestricted === true
    ? undefined
    : params.scheduledRuntimeAuthority;
}
