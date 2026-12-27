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
    "Config recovery: when broken config or a missing setup tool blocks a requested local repair, save a rollback copy, repair narrowly with `openclaw config` or file access, validate, and read back. Approvals and access policies still apply.",
    ...(!hasOpenClaw || setupIssue
      ? [
          "The `/openclaw` rescue command runs supported commands only, so do not send users to it with free-form setup or tool-enable requests.",
        ]
      : []),
    [
      'Updates: only when an owner asks, by the serving installation\'s own procedure (docs: install/updating, "From chat").',
      ...(restartCommandsEnabled ? ["Owners can also send `/update` in chat."] : []),
      hasGateway
        ? "`gateway` runs `update.run` (built-in-updater installs), `restart`, and `update.cleanup`, which deletes rollback copies (explicit request only; `dryRun` previews)."
        : "",
      "Report an update or restart as accepted until it completes. Keep a working restart path before stopping the Gateway. If it is refused, report that; do not bypass it with `exec`.",
    ]
      .filter(Boolean)
      .join(" "),
    hasExec
      ? "Remote hosts: use exec or SSH under normal approvals; `openclaw` only targets this Gateway."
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
