import type { EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";

export function resolveScheduledCodexAppGrant(
  params: Pick<
    EmbeddedRunAttemptParams,
    "scheduledRuntimeAuthority" | "pluginHarnessSenderToolPolicyRestricted"
  >,
): EmbeddedRunAttemptParams["scheduledRuntimeAuthority"] {
  return params.pluginHarnessSenderToolPolicyRestricted === true
    ? undefined
    : params.scheduledRuntimeAuthority;
}
