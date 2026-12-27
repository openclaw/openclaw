import type {
  EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
  ExecApprovalDecision,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { isApprovalNotFoundError, toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { addSafeTimeoutDelayGraceMs, resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { truncateWithMarker } from "openclaw/plugin-sdk/string-normalization-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";

type AgentHarnessHostCapabilities = Pick<
  EmbeddedRunAttemptParams["hostCapabilities"],
  "requestApproval" | "waitForApproval"
>;

const DEFAULT_CODEX_APPROVAL_TIMEOUT_MS = 120_000;
function approvalTransportTimeoutMs(config: EmbeddedRunAttemptParams["config"]): number {
  return addSafeTimeoutDelayGraceMs(
    DEFAULT_CODEX_APPROVAL_TIMEOUT_MS,
    resolveTimeoutMs("plugin.codex.approval.transport-grace", 10_000, config),
  );
}

const MAX_PLUGIN_APPROVAL_TITLE_LENGTH = 80;
const MAX_PLUGIN_APPROVAL_DESCRIPTION_LENGTH = 512;
const ANSI_OSC_SEQUENCE_RE = new RegExp(
  String.raw`(?:\u001b]|\u009d)[^\u001b\u009c\u0007]*(?:\u0007|\u001b\\|\u009c)`,
  "g",
);
const ANSI_CONTROL_SEQUENCE_RE = new RegExp(
  String.raw`(?:\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_])`,
  "g",
);
const CONTROL_CHARACTER_RE = new RegExp(String.raw`[\u0000-\u001f\u007f-\u009f]+`, "g");
const INVISIBLE_FORMATTING_CONTROL_RE = new RegExp(
  String.raw`[\u00ad\u034f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufe00-\ufe0f\u{e0100}-\u{e01ef}]`,
  "gu",
);
const DANGLING_TERMINAL_SEQUENCE_SUFFIX_RE = new RegExp(
  String.raw`(?:\u001b\][^\u001b\u009c\u0007]*|\u009d[^\u001b\u009c\u0007]*|\u001b\[[0-?]*[ -/]*|\u009b[0-?]*[ -/]*|\u001b)$`,
);

export type CodexApprovalKind = "command" | "file-change" | "permissions" | "other";
const CODEX_APPROVAL_TIMEOUT_SUBJECTS: Record<CodexApprovalKind, string> = {
  command: "Command approval",
  "file-change": "File change approval",
  permissions: "Permission approval",
  other: "Approval",
};

export function codexApprovalTimeoutText(kind: CodexApprovalKind): string {
  return `${CODEX_APPROVAL_TIMEOUT_SUBJECTS[kind]} timed out before an operator responded.`;
}

export type AppServerApprovalOutcome =
  | "approved-once"
  | "approved-session"
  | "denied"
  | "unavailable"
  | "cancelled";

export type PluginApprovalOutcome = AppServerApprovalOutcome | "timed-out";

export async function requestPluginApproval(params: {
  hostCapabilities: AgentHarnessHostCapabilities;
  config?: EmbeddedRunAttemptParams["config"];
  signal?: AbortSignal;
  title: string;
  description: string;
  reviewEvidence?: string;
  severity: "info" | "warning";
  toolName: string;
  toolCallId?: string;
  allowedDecisions?: ExecApprovalDecision[];
  mcpTool?: { server: string; tool: string };
  isMcpToolApprovalActive?: () => boolean;
}): ReturnType<AgentHarnessHostCapabilities["requestApproval"]> {
  const timeoutMs = DEFAULT_CODEX_APPROVAL_TIMEOUT_MS;
  return params.hostCapabilities.requestApproval({
    signal: params.signal,
    title: truncateCodexApprovalDisplayText(params.title, MAX_PLUGIN_APPROVAL_TITLE_LENGTH),
    description: truncateCodexApprovalDisplayText(
      params.description,
      MAX_PLUGIN_APPROVAL_DESCRIPTION_LENGTH,
    ),
    severity: params.severity,
    ...(params.reviewEvidence !== undefined ? { reviewEvidence: params.reviewEvidence } : {}),
    toolName: params.toolName,
    toolCallId: params.toolCallId,
    ...(params.mcpTool
      ? { mcpTool: params.mcpTool, isMcpToolApprovalActive: params.isMcpToolApprovalActive }
      : {}),
    timeoutMs,
    transportTimeoutMs: approvalTransportTimeoutMs(params.config),
    ...(params.allowedDecisions ? { allowedDecisions: params.allowedDecisions } : {}),
  });
}

export async function waitForPluginApprovalDecision(params: {
  hostCapabilities: AgentHarnessHostCapabilities;
  config?: EmbeddedRunAttemptParams["config"];
  approvalId: string;
  signal?: AbortSignal;
}): ReturnType<AgentHarnessHostCapabilities["waitForApproval"]> {
  const timeoutMs = DEFAULT_CODEX_APPROVAL_TIMEOUT_MS;
  const waitPromise = params.hostCapabilities
    .waitForApproval({
      approvalId: params.approvalId,
      timeoutMs,
      transportTimeoutMs: approvalTransportTimeoutMs(params.config),
      signal: params.signal,
    })
    .catch((error: unknown) => {
      if (isApprovalNotFoundError(error)) {
        return undefined;
      }
      throw error;
    });
  return await racePromiseWithAbortSignal(waitPromise, params.signal, ({ reason }) =>
    toErrorObject(reason, "Non-Error rejection"),
  );
}

export function mapExecDecisionToOutcome(
  decision: ExecApprovalDecision | null | undefined,
): Exclude<AppServerApprovalOutcome, "cancelled"> {
  switch (decision) {
    case "allow-once":
      return "approved-once";
    case "allow-always":
      return "approved-session";
    case "deny":
      return "denied";
    default:
      return "unavailable";
  }
}

export async function requestPluginApprovalOutcome(
  params: Omit<Parameters<typeof requestPluginApproval>[0], "severity">,
): Promise<PluginApprovalOutcome> {
  try {
    const requestResult = await requestPluginApproval({
      ...params,
      severity: "warning",
    });
    const approvalId = requestResult?.id;
    if (!approvalId) {
      return "unavailable";
    }
    const approvalResult =
      requestResult?.decision === null
        ? undefined
        : await waitForPluginApprovalDecision({ ...params, approvalId });
    if (params.signal?.aborted) {
      return "cancelled";
    }
    if (approvalResult?.terminalReason === "timeout") {
      return "timed-out";
    }
    const decision = approvalResult?.decision;
    return mapExecDecisionToOutcome(
      decision === "allow-always" && params.allowedDecisions?.includes("allow-always") === false
        ? "allow-once"
        : decision,
    );
  } catch {
    return params.signal?.aborted ? "cancelled" : "denied";
  }
}

export function truncateCodexApprovalDisplayText(value: string, maxLength: number): string {
  return truncateWithMarker(value, maxLength, { marker: "...", reserve: 3, trimEnd: false });
}

export function stripDanglingCodexApprovalTerminalSequence(value: string): string {
  return value.replace(DANGLING_TERMINAL_SEQUENCE_SUFFIX_RE, "");
}

export function sanitizeCodexApprovalVisibleText(
  value: string,
  options: { stripDanglingTerminalSequence?: boolean } = {},
): string {
  const terminalSafe = value
    .replace(ANSI_OSC_SEQUENCE_RE, "")
    .replace(ANSI_CONTROL_SEQUENCE_RE, "");
  const visible = options.stripDanglingTerminalSequence
    ? stripDanglingCodexApprovalTerminalSequence(terminalSafe)
    : terminalSafe;
  return visible
    .replace(INVISIBLE_FORMATTING_CONTROL_RE, " ")
    .replace(CONTROL_CHARACTER_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}
