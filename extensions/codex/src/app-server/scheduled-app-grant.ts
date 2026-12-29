import type { CodexRunAttemptParams } from "./attempt-params.js";

export function resolveScheduledCodexAppGrant(
  params: Pick<
    CodexRunAttemptParams,
    "scheduledRuntimeAuthority" | "pluginHarnessSenderToolPolicyRestricted"
  >,
): CodexRunAttemptParams["scheduledRuntimeAuthority"] {
  return params.pluginHarnessSenderToolPolicyRestricted === true
    ? undefined
    : params.scheduledRuntimeAuthority;
}
