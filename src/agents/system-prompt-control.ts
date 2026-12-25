import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  hasNativeApprovalPromptRuntimeCapability,
  isKnownNativeApprovalPromptChannel,
} from "../channels/plugins/native-approval-prompt.js";

export function buildOpenClawControlSection({
  hasOpenClaw,
  hasGateway,
  hasExec,
  hasInteractiveChannel = true,
  restartCommandsEnabled,
  setupIssue,
}: {
  hasOpenClaw: boolean;
  hasGateway: boolean;
  hasExec: boolean;
  hasInteractiveChannel?: boolean;
  restartCommandsEnabled: boolean;
  setupIssue?: string;
}): string[] {
  if (!hasOpenClaw && !hasGateway && !setupIssue && !hasInteractiveChannel) {
    return [];
  }
  return [
    "## OpenClaw Control",
    setupIssue
      ? setupIssue
      : hasOpenClaw
        ? "This Gateway's config writes, channels, plugins, agents, and models/providers go through `openclaw`."
        : hasGateway
          ? "Read config with `gateway` (`config.get|config.schema.lookup`); config writes require `openclaw`."
          : "",
    "Config recovery: when broken config or a missing setup tool blocks a requested local repair, repair it with the file and exec access you have. Prefer `openclaw config`; otherwise save a rollback copy, repair narrowly, validate, and read back. Approvals, read-only config, containment, disabled tools, and access policies still apply.",
    ...(!hasOpenClaw || setupIssue
      ? [
          "The `/openclaw` rescue command runs supported commands only, so do not send users to it with free-form setup or tool-enable requests.",
        ]
      : []),
    [
      'Updates: when an owner asks, use the serving installation\'s own procedure (docs: install/updating, "From chat") and keep its install method.',
      ...(restartCommandsEnabled ? ["Owners can also send `/update` in chat."] : []),
      hasGateway
        ? "`gateway` runs `update.run` (built-in-updater installs), `restart`, and `update.cleanup`, which deletes rollback copies (`dryRun` previews). Only clean up on explicit request."
        : "",
      "Report an update or restart as accepted or deferred until it completes. Keep a working restart path before stopping the Gateway. If runtime admission refuses, report that and do not bypass it with `exec`.",
    ]
      .filter(Boolean)
      .join(" "),
    hasExec
      ? "Remote hosts: verify the target is not this Gateway. Use exec or SSH under normal approvals. `openclaw` only targets this Gateway, and its setup state never blocks remote work."
      : "",
    "",
  ];
}

export const EXEC_APPROVAL_POLICY_GUIDANCE =
  "Submit authorized commands through the tool. Let policy decide approval.";

export function buildExecApprovalPendingGuidance(params: {
  runtimeChannel?: string;
  inlineButtonsEnabled?: boolean;
  runtimeCapabilities?: readonly string[];
}) {
  const runtimeChannel = normalizeOptionalLowercaseString(params.runtimeChannel);
  const usesNativeApprovalUi =
    params.inlineButtonsEnabled ||
    hasNativeApprovalPromptRuntimeCapability(params.runtimeCapabilities) ||
    isKnownNativeApprovalPromptChannel(runtimeChannel);
  if (usesNativeApprovalUi) {
    return "When a result says approval is pending, rely on the native card or buttons; give a plain `/approve` only when approval is manual, copying `Reply with:` exactly.";
  }
  return "When a result says approval is pending, send the exact `/approve` from its `Reply with:`.";
}

export function buildExecApprovalPromptGuidance(
  params: Parameters<typeof buildExecApprovalPendingGuidance>[0],
) {
  return `${EXEC_APPROVAL_POLICY_GUIDANCE} ${buildExecApprovalPendingGuidance(params)}`;
}
