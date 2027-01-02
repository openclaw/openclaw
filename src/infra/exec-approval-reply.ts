import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { isWellFormedApprovalId } from "../../packages/gateway-protocol/src/schema/approval-id.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import type {
  MessagePresentation,
  MessagePresentationAction,
  MessagePresentationButton,
} from "../interactive/payload.js";
import { formatHumanList } from "../shared/human-list.js";
import { formatFencedCodeBlock, formatInlineCodeSpan } from "../shared/markdown-code.js";
import { formatApprovalDisplayPath } from "./approval-display-paths.js";
import { summarizeApprovalScope, type ApprovalScope } from "./approval-scope.js";
import type { ChannelApprovalKind } from "./approval-types.js";
import type { PendingApprovalView } from "./approval-view-model.types.js";
import type { ExecApprovalActionDescriptor } from "./exec-approval-action.types.js";
import {
  describeNativeExecApprovalClientSetup,
  listNativeExecApprovalClientLabels,
  supportsNativeExecApprovalClient,
} from "./exec-approval-surface.js";
import {
  displayLoginDirectory,
  displayLoginWarning,
  hasLoginApprovalWarning,
  LOGIN_STARTUP_WARNING,
  hasCompleteLoginReview,
  loginGrantForDecision,
} from "./exec-approvals-core.js";
import {
  resolveExecApprovalAllowedDecisions,
  type ExecApprovalDecision,
  type ExecHost,
} from "./exec-approvals.js";

export type { ExecApprovalActionDescriptor } from "./exec-approval-action.types.js";

export type ExecApprovalReplyDecision = ExecApprovalDecision;
export type ExecApprovalUnavailableReason =
  | "initiating-platform-disabled"
  | "initiating-platform-unsupported"
  | "no-approval-route";

export type ExecApprovalReplyMetadata = {
  approvalId: string;
  approvalSlug: string;
  approvalKind: ChannelApprovalKind;
  agentId?: string;
  allowedDecisions?: readonly ExecApprovalReplyDecision[];
  sessionKey?: string;
};

export type TypedApprovalActionDescriptor = ExecApprovalActionDescriptor & {
  action: Extract<MessagePresentationAction, { type: "approval" }>;
};

export type ExecApprovalPendingReplyParams = {
  loginOperation?: string;
  loginInput?: "closed" | "terminal";
  warningText?: string;
  approvalId: string;
  approvalSlug: string;
  approvalCommandId?: string;
  ask?: string | null;
  agentId?: string | null;
  allowedDecisions?: readonly ExecApprovalReplyDecision[];
  command: string;
  cwd?: string;
  host: ExecHost;
  nodeId?: string;
  scope?: ApprovalScope | null;
  sessionKey?: string | null;
  expiresAtMs?: number;
  nowMs?: number;
};

type PendingReplyInput = Omit<ExecApprovalPendingReplyParams, "host"> & {
  nativeActions?: PendingApprovalView["actions"];
  host: string | null | undefined;
};

export type ExecApprovalUnavailableReplyParams = {
  warningText?: string;
  channel?: string;
  channelLabel?: string;
  accountId?: string;
  reason: ExecApprovalUnavailableReason;
  sentApproverDms?: boolean;
  host?: ExecHost;
  nodeId?: string;
};

function buildGenericNativeExecApprovalFallbackText(params?: {
  excludeChannel?: string;
  host?: ExecHost;
  nodeId?: string;
}): string {
  const clients = formatHumanList(listNativeExecApprovalClientLabels(params));
  let manualRecovery =
    "Print the web app URL with `openclaw dashboard --no-open`, open it in a browser, then use the approval inbox.";
  if (params?.host === "node") {
    const nodeId = normalizeOptionalString(params.nodeId) ?? "<id|name|ip>";
    manualRecovery += ` Inspect the node's effective exec policy with \`openclaw approvals get --node ${nodeId}\`.`;
  }
  return clients
    ? `Approve it from the Web UI, or enable a native chat approval client such as ${clients}. ${manualRecovery} If those accounts already know your owner ID via allowFrom or owner config, OpenClaw can often infer approvers automatically.`
    : `Approve it from the Web UI. ${manualRecovery}`;
}

function resolveAllowedDecisions(params: {
  ask?: string | null;
  allowedDecisions?: readonly ExecApprovalReplyDecision[];
}): readonly ExecApprovalReplyDecision[] {
  return params.allowedDecisions ?? resolveExecApprovalAllowedDecisions({ ask: params.ask });
}

type BuildExecApprovalActionDescriptorsParams = {
  approvalCommandId: string;
  ask?: string | null;
  allowedDecisions?: readonly ExecApprovalReplyDecision[];
  loginInput?: "closed" | "terminal";
};

function buildApprovalActionDescriptors(
  approvalCommandId: string,
  allowedDecisions: readonly ExecApprovalReplyDecision[],
): ExecApprovalActionDescriptor[] {
  const decisions: Pick<ExecApprovalActionDescriptor, "decision" | "label" | "style">[] = [
    { decision: "allow-once", label: "Allow Once", style: "success" },
    { decision: "allow-always", label: "Allow Always", style: "primary" },
    { decision: "deny", label: "Deny", style: "danger" },
  ];
  return decisions
    .filter((descriptor) => allowedDecisions.includes(descriptor.decision))
    .map((descriptor) =>
      Object.assign(descriptor, {
        command: `/approve ${approvalCommandId} ${descriptor.decision}`,
      }),
    );
}

export function buildExecApprovalActionDescriptors(
  params: BuildExecApprovalActionDescriptorsParams,
): ExecApprovalActionDescriptor[] {
  const approvalCommandId = params.approvalCommandId.trim();
  return approvalCommandId
    ? buildApprovalActionDescriptors(approvalCommandId, resolveAllowedDecisions(params))
    : [];
}

export function buildTypedApprovalActionDescriptors(
  params: BuildExecApprovalActionDescriptorsParams & {
    approvalKind: ChannelApprovalKind;
  },
): TypedApprovalActionDescriptor[] {
  const approvalId = params.approvalCommandId;
  if (!isWellFormedApprovalId(approvalId)) {
    return [];
  }
  return buildApprovalActionDescriptors(approvalId, resolveAllowedDecisions(params)).map(
    (descriptor) => {
      const loginGrant =
        params.approvalKind === "exec" && params.loginInput
          ? loginGrantForDecision(params.loginInput, descriptor.decision)
          : undefined;
      return Object.assign(descriptor, {
        action: {
          type: "approval",
          approvalId,
          approvalKind: params.approvalKind,
          decision: descriptor.decision,
          ...(loginGrant ? { loginGrant } : {}),
        } satisfies TypedApprovalActionDescriptor["action"],
      });
    },
  );
}

export function buildApprovalPresentationFromActionDescriptors(
  actions: readonly ExecApprovalActionDescriptor[],
): MessagePresentation | undefined {
  const buttons: MessagePresentationButton[] = actions.map((descriptor) => {
    const action =
      descriptor.action ??
      ({ type: "command", command: descriptor.command } satisfies MessagePresentationAction);
    return {
      label: descriptor.label,
      action,
      ...(descriptor.action ? {} : { value: descriptor.command }),
      style: descriptor.style,
    };
  });
  return buttons.length > 0 ? { blocks: [{ type: "buttons", buttons }] } : undefined;
}

type BuildApprovalPresentationParams = {
  approvalId: string;
  ask?: string | null;
  allowedDecisions?: readonly ExecApprovalReplyDecision[];
};

export function buildApprovalButtonPresentation(
  params: BuildApprovalPresentationParams,
): MessagePresentation | undefined {
  return buildApprovalPresentationFromActionDescriptors(
    buildExecApprovalActionDescriptors({
      approvalCommandId: params.approvalId,
      ask: params.ask,
      allowedDecisions: params.allowedDecisions,
    }),
  );
}

export function buildTypedApprovalPresentation(
  params: BuildApprovalPresentationParams & { approvalKind: ChannelApprovalKind },
): MessagePresentation | undefined {
  return buildApprovalPresentationFromActionDescriptors(
    buildTypedApprovalActionDescriptors({
      approvalCommandId: params.approvalId,
      approvalKind: params.approvalKind,
      ask: params.ask,
      allowedDecisions: params.allowedDecisions,
    }),
  );
}

export function buildExecApprovalPresentation(
  params: BuildExecApprovalActionDescriptorsParams,
): MessagePresentation | undefined {
  return buildApprovalPresentationFromActionDescriptors(buildExecApprovalActionDescriptors(params));
}

export function getExecApprovalApproverDmNoticeText(): string {
  return "Approval required. I sent approval DMs to the approvers for this account.";
}

export function parseExecApprovalCommandText(
  raw: string,
): { approvalId: string; decision: ExecApprovalReplyDecision } | null {
  const trimmed = raw.trim();
  const match = trimmed.match(
    /^\/?approve(?:@[^\s]+)?\s+([A-Za-z0-9][A-Za-z0-9._:-]*)\s+(allow-once|allow-always|always|deny)\b/i,
  );
  if (!match) {
    return null;
  }
  const rawDecision = normalizeOptionalLowercaseString(match[2]) ?? "";
  return {
    approvalId: expectDefined(match[1], "exec approval reply regex capture 1"),
    decision:
      rawDecision === "always" ? "allow-always" : (rawDecision as ExecApprovalReplyDecision),
  };
}

export function formatExecApprovalExpiresIn(expiresAtMs: number, nowMs: number): string {
  const totalSeconds = Math.max(0, Math.round((expiresAtMs - nowMs) / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) {
    parts.push(`${hours}h`);
  }
  if (minutes > 0) {
    parts.push(`${minutes}m`);
  }
  if (hours === 0 && minutes < 5 && seconds > 0) {
    parts.push(`${seconds}s`);
  }
  return parts.join(" ");
}

export function getExecApprovalReplyMetadata(
  payload: ReplyPayload,
): ExecApprovalReplyMetadata | null {
  const record = asOptionalRecord(asOptionalRecord(payload.channelData)?.execApproval);
  if (!record) {
    return null;
  }
  const approvalId = normalizeOptionalString(record.approvalId) ?? "";
  const approvalSlug = normalizeOptionalString(record.approvalSlug) ?? "";
  if (!approvalId || !approvalSlug) {
    return null;
  }
  const approvalKind =
    record.approvalKind === "plugin" || record.approvalKind === "system-agent"
      ? record.approvalKind
      : "exec";
  const allowedDecisions = Array.isArray(record.allowedDecisions)
    ? record.allowedDecisions.filter(
        (value): value is ExecApprovalReplyDecision =>
          value === "allow-once" || value === "allow-always" || value === "deny",
      )
    : undefined;
  const agentId = normalizeOptionalString(record.agentId);
  const sessionKey = normalizeOptionalString(record.sessionKey);
  return {
    approvalId,
    approvalSlug,
    approvalKind,
    agentId,
    allowedDecisions,
    sessionKey,
  };
}

export function loginApprovalReplyHint(allowedDecisions: readonly ExecApprovalReplyDecision[]) {
  return allowedDecisions.includes("allow-once")
    ? "Open the full request in OpenClaw to save this permission."
    : "Review the full request in OpenClaw to approve.";
}

export function resolveExecApprovalReplyOptions(
  params: Parameters<typeof hasCompleteLoginReview>[0] & Pick<PendingReplyInput, "loginInput">,
  requested: readonly ExecApprovalReplyDecision[],
) {
  if (!params.loginOperation) {
    return { reviewed: false, allowedDecisions: requested };
  }
  const reviewed =
    requested.some((decision) => decision !== "deny") && hasCompleteLoginReview(params);
  const canRunOnce = reviewed && (params.host === "node" || params.loginInput === "closed");
  return {
    reviewed,
    allowedDecisions: requested.filter(
      (decision) => decision === "deny" || (canRunOnce && decision === "allow-once"),
    ),
  };
}

export function loginApprovalDisplay(view: PendingApprovalView, restricted = false) {
  if (
    view.approvalKind !== "exec" ||
    !view.warningText ||
    !hasLoginApprovalWarning(view.warningText)
  ) {
    return undefined;
  }
  const offersAlways =
    !restricted &&
    view.actions.some(
      ({ decision, action }) =>
        decision === "allow-always" && action?.type === "approval" && action.loginGrant,
    );
  const scope = view.scope;
  return {
    offersAlways,
    startup: LOGIN_STARTUP_WARNING,
    warningText: displayLoginWarning(view.warningText, offersAlways),
    metadata:
      !offersAlways && scope?.kind === "standing-grant"
        ? view.metadata.map((field) =>
            field.label === "Scope"
              ? { ...field, value: summarizeApprovalScope(scope, false) }
              : field,
          )
        : view.metadata,
  };
}

export function buildExecApprovalPendingReplyPayload(params: PendingReplyInput): ReplyPayload;
export function buildExecApprovalPendingReplyPayload(
  params: ExecApprovalPendingReplyParams,
): ReplyPayload;
export function buildExecApprovalPendingReplyPayload(params: PendingReplyInput): ReplyPayload {
  const requested = resolveAllowedDecisions(params);
  const { reviewed: review, allowedDecisions } = resolveExecApprovalReplyOptions(params, requested);
  const descriptors = buildExecApprovalActionDescriptors({
    approvalCommandId: params.loginOperation
      ? params.approvalId
      : params.approvalCommandId?.trim() || params.approvalSlug,
    allowedDecisions,
  });
  const savingOffered =
    review && params.scope?.kind === "standing-grant" && requested.includes("allow-always");
  const offersAlways =
    savingOffered ||
    descriptors.some((action) => action.decision === "allow-always") ||
    Boolean(
      params.nativeActions?.some(
        ({ decision, action }) =>
          decision === "allow-always" && action?.type === "approval" && action.loginGrant,
      ),
    );
  const primaryAction = descriptors[0] ?? null;
  const secondaryActions = descriptors.slice(1);
  const lines: string[] = [];
  const agentId = normalizeOptionalString(params.agentId);
  const warningText = params.warningText?.trim();
  if (warningText) {
    lines.push(displayLoginWarning(warningText, offersAlways));
  }
  lines.push("Approval required.");
  if (params.loginOperation && agentId) {
    lines.push(`Agent: ${agentId}`);
  }
  if (
    params.loginOperation &&
    (!review || (!params.nativeActions && allowedDecisions.length < requested.length))
  ) {
    const hint = loginApprovalReplyHint(allowedDecisions);
    if (!warningText?.endsWith(hint)) {
      lines.push(hint);
    }
  }
  const actions = review ? [] : lines;
  if (primaryAction) {
    actions.push("Run:", formatFencedCodeBlock(primaryAction.command, "txt"));
  }
  lines.push("Pending command:");
  lines.push(formatFencedCodeBlock(params.command, "sh"));
  if (secondaryActions.length > 0) {
    actions.push(
      "Other options:",
      formatFencedCodeBlock(
        secondaryActions.map((descriptor) => descriptor.command).join("\n"),
        "txt",
      ),
    );
  }
  if (!params.loginOperation && !requested.includes("allow-always")) {
    lines.push("Allow Always is unavailable for this command.");
  }
  const info: string[] = [];
  const host =
    params.host === "gateway" || params.host === "node" || params.host === "sandbox"
      ? params.host
      : params.loginOperation
        ? "unknown"
        : "gateway";
  info.push(`Host: ${host}`);
  if (params.nodeId) {
    info.push(`Node: ${params.nodeId}`);
  }
  if (params.cwd) {
    info.push(
      `CWD: ${review ? formatInlineCodeSpan(displayLoginDirectory(params.cwd)) : formatApprovalDisplayPath(params.cwd)}`,
    );
  }
  if (params.scope) {
    info.push(
      `Scope: ${summarizeApprovalScope(params.scope, !params.loginOperation || offersAlways)}`,
    );
  }
  if (typeof params.expiresAtMs === "number" && Number.isFinite(params.expiresAtMs)) {
    info.push(
      `Expires in: ${formatExecApprovalExpiresIn(params.expiresAtMs, params.nowMs ?? Date.now())}`,
    );
  }
  info.push(`Full id: \`${params.approvalId}\``);
  lines.push(info.join("\n"));
  if (review) {
    lines.push(...actions);
  }

  return {
    text: lines.join("\n\n"),
    presentation: buildApprovalButtonPresentation({
      approvalId: params.approvalId,
      allowedDecisions,
    }),
    channelData: {
      execApproval: {
        approvalId: params.approvalId,
        approvalSlug: params.approvalSlug,
        approvalKind: "exec",
        agentId,
        allowedDecisions,
        sessionKey: normalizeOptionalString(params.sessionKey),
      },
    },
  };
}

export function buildTypedExecApprovalPendingReplyPayload(params: PendingReplyInput): ReplyPayload;
export function buildTypedExecApprovalPendingReplyPayload(
  params: ExecApprovalPendingReplyParams,
): ReplyPayload;
export function buildTypedExecApprovalPendingReplyPayload(params: PendingReplyInput): ReplyPayload {
  const payload = buildExecApprovalPendingReplyPayload(params);
  return {
    ...payload,
    presentation: buildTypedApprovalPresentation({
      approvalId: params.approvalId,
      approvalKind: "exec",
      allowedDecisions: getExecApprovalReplyMetadata(payload)?.allowedDecisions ?? [],
    }),
  };
}

export function buildExecApprovalUnavailableReplyPayload(
  params: ExecApprovalUnavailableReplyParams,
): ReplyPayload {
  const lines: string[] = [];
  const channelData = {
    execApprovalUnavailable: {
      reason: params.reason,
    },
  };
  const warningText = params.warningText?.trim();
  if (warningText) {
    lines.push(displayLoginWarning(warningText, false));
  }

  if (params.sentApproverDms) {
    lines.push(getExecApprovalApproverDmNoticeText());
    return {
      text: lines.join("\n\n"),
      channelData,
    };
  }

  const fallbackText = (extra?: { excludeChannel: string | undefined }) =>
    buildGenericNativeExecApprovalFallbackText({
      ...extra,
      host: params.host,
      nodeId: params.nodeId,
    });

  if (params.reason === "initiating-platform-disabled") {
    lines.push(
      `Exec approval is required, but native chat exec approvals are not configured on ${params.channelLabel ?? "this platform"}.`,
    );
    const channel = normalizeOptionalLowercaseString(params.channel);
    const setupText =
      channel && params.channelLabel && supportsNativeExecApprovalClient(channel)
        ? describeNativeExecApprovalClientSetup({
            channel,
            channelLabel: params.channelLabel,
            accountId: params.accountId,
          })
        : null;
    if (setupText) {
      lines.push(setupText);
    } else {
      lines.push(fallbackText());
    }
  } else if (params.reason === "initiating-platform-unsupported") {
    lines.push(
      `Exec approval is required, but ${params.channelLabel ?? "this platform"} does not support chat exec approvals.`,
    );
    lines.push(fallbackText({ excludeChannel: params.channel }));
  } else {
    lines.push(
      "Exec approval is required, but no interactive approval client is currently available.",
    );
    lines.push(
      `${fallbackText()} Then retry the command. You can usually leave execApprovals.approvers unset when owner config already identifies the approvers.`,
    );
  }

  return {
    text: lines.join("\n\n"),
    channelData,
  };
}
