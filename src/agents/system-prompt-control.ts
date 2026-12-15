import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  hasNativeApprovalPromptRuntimeCapability,
  isKnownNativeApprovalPromptChannel,
} from "../channels/plugins/native-approval-prompt.js";
import type { ExecMode } from "../infra/exec-approvals-core.js";

export type ExecPermissionFact = ExecMode | "sandbox";

const EXEC_PERMISSION_FACTS = {
  full: "Commands run without approval prompts. Install what a task needs in workspace or user scope, not host-wide.",
  auto: "A reviewer checks unlisted commands and may ask a person.",
  ask: "A person approves unlisted commands.",
  allowlist: "Only allowlisted commands run; others are denied.",
  deny: "Commands are denied in this session.",
  sandbox: "Commands run in the sandbox without approval prompts.",
} as const satisfies Record<ExecPermissionFact, string>;
const NO_APPROVAL_FACTS = new Set<ExecPermissionFact>(["full", "allowlist", "deny"]);

export function buildOpenClawControlSection({
  hasOpenClaw,
  hasGateway,
  hasExec,
  restartCommandsEnabled,
  setupIssue,
}: {
  hasOpenClaw: boolean;
  hasGateway: boolean;
  hasExec: boolean;
  restartCommandsEnabled: boolean;
  setupIssue?: string;
}): string[] {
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

export function buildExecApprovalPromptGuidance(params: {
  runtimeChannel?: string;
  inlineButtonsEnabled?: boolean;
  runtimeCapabilities?: readonly string[];
  execPermission?: ExecPermissionFact;
}) {
  const policyGuidance = params.execPermission
    ? EXEC_PERMISSION_FACTS[params.execPermission]
    : "Let policy decide approval.";
  if (params.execPermission && NO_APPROVAL_FACTS.has(params.execPermission)) {
    return policyGuidance;
  }
  const runtimeChannel = normalizeOptionalLowercaseString(params.runtimeChannel);
  const usesNativeApprovalUi =
    params.inlineButtonsEnabled ||
    hasNativeApprovalPromptRuntimeCapability(params.runtimeCapabilities) ||
    isKnownNativeApprovalPromptChannel(runtimeChannel);
  if (usesNativeApprovalUi) {
    return `${policyGuidance} When a result says approval is pending, rely on the native card or buttons; give a plain \`/approve\` only when approval is manual, copying \`Reply with:\` exactly.`;
  }
  return `${policyGuidance} When a result says approval is pending, send the exact \`/approve\` from its \`Reply with:\`.`;
}
