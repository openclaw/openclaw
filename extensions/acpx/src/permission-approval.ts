import type { AcpPermissionDecision, AcpPermissionRequest } from "acpx/runtime";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS } from "openclaw/plugin-sdk/approval-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { AcpRuntimeTurnInput } from "../runtime-api.js";

export type AcpTurnApprovals = NonNullable<NonNullable<AcpRuntimeTurnInput["host"]>["approvals"]>;

const AGY_SECURITY_WARNING = "agy.security.warning";

export function denyPermissionOnce(request: AcpPermissionRequest): AcpPermissionDecision {
  const rejectOnce = request.raw.options.find((option) => option.kind === "reject_once");
  return rejectOnce
    ? { outcome: "selected", optionId: rejectOnce.optionId }
    : { outcome: "cancel" };
}

export function hasAgentWarning(request: AcpPermissionRequest): boolean {
  return readAgentWarning(request) !== undefined;
}

function readAgentWarning(request: AcpPermissionRequest): string | undefined {
  for (const meta of [request.raw._meta, request.raw.toolCall._meta]) {
    const warning = meta?.[AGY_SECURITY_WARNING];
    if (typeof warning === "string" && warning.trim()) {
      return warning.trim();
    }
  }
  return undefined;
}

export async function resolveAcpPermissionRequest(params: {
  approvals: AcpTurnApprovals;
  label: string;
  request: AcpPermissionRequest;
  signal: AbortSignal;
  onUnresolved: "fallback" | "deny";
}): Promise<AcpPermissionDecision | undefined> {
  const { request, signal } = params;
  const allowOnce = request.raw.options.find((option) => option.kind === "allow_once");
  const warning = readAgentWarning(request);
  const outcome = await params.approvals.request({
    title: `${params.label} permission request`,
    description: request.raw.toolCall.title ?? "Native tool action",
    detail: JSON.stringify(request.raw.toolCall),
    ...(warning ? { warning } : {}),
    toolName: request.inferredKind ?? "other",
    toolCallId: request.raw.toolCall.toolCallId,
    canAllow: allowOnce !== undefined,
    signal,
  });
  if (signal.aborted || (outcome.decision === null && outcome.reason === "cancelled")) {
    return { outcome: "cancel" };
  }
  if (outcome.decision === "allow" && allowOnce) {
    return { outcome: "selected", optionId: allowOnce.optionId };
  }
  if (
    outcome.decision === null &&
    outcome.reason !== "expired" &&
    params.onUnresolved === "fallback"
  ) {
    return undefined;
  }
  return denyPermissionOnce(request);
}

export function hostCapabilityApprovals(
  host: Pick<
    AgentHarnessAttemptParamsV2["hostCapabilities"],
    "requestApproval" | "waitForApproval"
  >,
  config?: Pick<OpenClawConfig, "timeouts">,
): AcpTurnApprovals {
  return {
    request: async (request) => {
      const transportTimeoutMs = resolveTimeoutMs(
        "plugin.acpx.approval-transport",
        DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + 10_000,
        config,
      );
      const requested = await host.requestApproval({
        title: request.title,
        description: request.warning
          ? `${request.warning}\n\n${request.description}`
          : request.description,
        ...(request.detail !== undefined ? { detail: request.detail } : {}),
        signal: request.signal,
        severity: "warning",
        toolName: request.toolName,
        ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
        allowedDecisions: request.canAllow ? ["allow-once", "deny"] : ["deny"],
        timeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
        transportTimeoutMs,
      });
      const result = requested?.id
        ? await host.waitForApproval({
            approvalId: requested.id,
            timeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
            transportTimeoutMs,
            signal: request.signal,
          })
        : undefined;
      request.signal.throwIfAborted();
      const decision = result?.decision ?? requested?.decision;
      if (decision === "allow-once" && request.canAllow) {
        return { decision: "allow" };
      }
      return decision
        ? { decision: "deny" }
        : {
            decision: null,
            reason: result?.terminalReason === "no-route" ? "no-route" : "expired",
          };
    },
  };
}
