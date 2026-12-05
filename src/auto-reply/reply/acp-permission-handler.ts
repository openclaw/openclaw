import type {
  AcpPermissionDecision,
  AcpPermissionHandler,
  AcpPermissionOption,
  AcpPermissionRequest,
} from "@openclaw/acp-core/runtime/types";
import { addTimerTimeoutGraceMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveTurnTimeoutMs } from "../../acp/control-plane/manager.turn-timeout.js";
import type { AdmittedRunContext } from "../../agents/admitted-run-context.js";
import { formatHarnessApprovalPresentation } from "../../agents/harness/native-hook-relay-approval-presentation.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolApprovalOwner,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import { callGatewayTool } from "../../agents/tools/gateway.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isEmbeddedMode } from "../../infra/embedded-mode.js";
import { getEmbeddedPluginApprovalBroker } from "../../infra/embedded-plugin-approval-broker.js";
import {
  DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
  resolvePluginApprovalTimeoutMs,
} from "../../infra/plugin-approvals.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel-constants.js";

const ACP_APPROVAL_POST_DECISION_RESERVE_MS = 20_000;
const ACP_INTERACTION_TOOL_CALL_PREFIX = "interaction_";

export type AcpPermissionHandlerParams = {
  admittedRunContext: AdmittedRunContext;
  cfg: OpenClawConfig;
  canonicalSessionKey: string;
  acpAgentId: string;
  resolvedAcpAgent?: string;
  meta?: SessionAcpMeta;
  entry?: SessionEntry;
  turnSource?: {
    channel?: string;
    to?: string;
    accountId?: string;
    threadId?: string | number;
  };
  approvalReviewerDeviceIds?: readonly string[];
  signal?: AbortSignal;
  isActive: () => boolean;
  timeoutMs?: number;
};

function isFixedChoiceInteractionQuestion(request: AcpPermissionRequest): boolean {
  const toolCallId = normalizeOptionalString(request.raw?.toolCall?.toolCallId);
  if (!toolCallId) {
    return false;
  }
  return (
    toolCallId.startsWith(ACP_INTERACTION_TOOL_CALL_PREFIX) || request.inferredKind === "think"
  );
}

function selectRejectDecision(options: readonly AcpPermissionOption[]): AcpPermissionDecision {
  const rejectOption =
    options.find((option) => option.kind === "reject_once") ??
    options.find((option) => option.kind === "reject_always");
  return rejectOption
    ? { outcome: "selected", optionId: rejectOption.optionId }
    : { outcome: "reject_once" };
}

function extractCommandPreview(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return undefined;
  }
  const record = rawInput as Record<string, unknown>;
  for (const key of ["command", "CommandLine", "cmd", "path", "Path", "url"]) {
    const value = normalizeOptionalString(record[key]);
    if (value) {
      return `${key}: ${value}`;
    }
  }
  if (Array.isArray(record.argv)) {
    const joined = record.argv
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join(" ");
    if (joined) {
      return `argv: ${joined}`;
    }
  }
  return undefined;
}

function formatAcpPermissionDescription(params: {
  request: AcpPermissionRequest;
  canonicalSessionKey: string;
  spawnedChild: boolean;
}): string {
  const rawTitle =
    normalizeOptionalString(params.request.raw.toolCall.title) ??
    normalizeOptionalString(params.request.inferredKind) ??
    "ACP tool action";
  const preview = extractCommandPreview(params.request.raw.toolCall.rawInput);
  const lines = [
    rawTitle,
    preview && preview !== rawTitle ? preview : undefined,
    params.spawnedChild ? `ACP child: ${params.canonicalSessionKey}` : undefined,
  ].filter((line): line is string => Boolean(line));
  return lines.join("\n");
}

export function resolveAcpApprovalTimeoutMs(params: {
  cfg: OpenClawConfig;
  meta?: SessionAcpMeta;
  explicitTimeoutMs?: number;
}): number {
  if (params.explicitTimeoutMs !== undefined) {
    return resolvePluginApprovalTimeoutMs(params.explicitTimeoutMs);
  }
  if (!params.meta) {
    return DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS;
  }
  const turnTimeoutMs = resolveTurnTimeoutMs({ cfg: params.cfg, meta: params.meta });
  if (!Number.isFinite(turnTimeoutMs) || turnTimeoutMs <= 0) {
    return DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS;
  }
  const boundedByTurn =
    turnTimeoutMs > ACP_APPROVAL_POST_DECISION_RESERVE_MS + 1_000
      ? turnTimeoutMs - ACP_APPROVAL_POST_DECISION_RESERVE_MS
      : Math.max(1_000, Math.floor(turnTimeoutMs * 0.5));
  return resolvePluginApprovalTimeoutMs(
    Math.min(DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS, boundedByTurn),
  );
}

async function resolveApprovalRoutingOrigin(params: {
  cfg: OpenClawConfig;
  turnSource?: AcpPermissionHandlerParams["turnSource"];
  canonicalSessionKey: string;
  acpAgentId: string;
  entry?: SessionEntry;
  assertCurrent: () => void;
}): Promise<{
  sessionKey: string;
  agentId: string;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  spawnedChild: boolean;
}> {
  const ownerSessionKey =
    normalizeOptionalString(params.entry?.completionOwnerSessionKey) ??
    normalizeOptionalString(params.entry?.parentSessionKey) ??
    normalizeOptionalString(params.entry?.spawnedBy);
  const spawnedChild = Boolean(ownerSessionKey && ownerSessionKey !== params.canonicalSessionKey);
  const approvalSessionKey = ownerSessionKey ?? params.canonicalSessionKey;
  const approvalAgentId = resolveAgentIdFromSessionKey(approvalSessionKey, params.acpAgentId);

  const directChannel = normalizeOptionalString(params.turnSource?.channel);
  const directTo = normalizeOptionalString(params.turnSource?.to);
  const directAccountId = normalizeOptionalString(params.turnSource?.accountId);
  const directThreadId = params.turnSource?.threadId;
  const hasExternalDirectChannel = Boolean(
    directChannel && directChannel !== INTERNAL_MESSAGE_CHANNEL,
  );

  if (!spawnedChild || (hasExternalDirectChannel && directTo)) {
    return {
      sessionKey: approvalSessionKey,
      agentId: approvalAgentId,
      ...(directChannel ? { turnSourceChannel: directChannel } : {}),
      ...(directTo ? { turnSourceTo: directTo } : {}),
      ...(directAccountId ? { turnSourceAccountId: directAccountId } : {}),
      ...(directThreadId !== undefined ? { turnSourceThreadId: directThreadId } : {}),
      spawnedChild,
    };
  }

  const storePath = resolveSessionStorePathCore(params.cfg.session?.store, {
    agentId: approvalAgentId,
  });
  const parentDelivery = await withSessionEntryReadOnlyInWorker(
    {
      sessionKey: approvalSessionKey,
      agentId: approvalAgentId,
      storePath,
      clone: false,
    },
    params.assertCurrent,
    async (read) => (read.ok ? deliveryContextFromSession(read.value) : undefined),
  );
  params.assertCurrent();

  const turnSourceChannel =
    (hasExternalDirectChannel ? directChannel : undefined) ??
    normalizeOptionalString(parentDelivery?.channel) ??
    directChannel;
  const turnSourceTo = directTo ?? normalizeOptionalString(parentDelivery?.to);
  const turnSourceAccountId = directAccountId ?? normalizeOptionalString(parentDelivery?.accountId);
  const turnSourceThreadId = directThreadId ?? parentDelivery?.threadId;

  return {
    sessionKey: approvalSessionKey,
    agentId: approvalAgentId,
    ...(turnSourceChannel ? { turnSourceChannel } : {}),
    ...(turnSourceTo ? { turnSourceTo } : {}),
    ...(turnSourceAccountId ? { turnSourceAccountId } : {}),
    ...(turnSourceThreadId !== undefined ? { turnSourceThreadId } : {}),
    spawnedChild,
  };
}

export function createAcpPermissionHandler(
  params: AcpPermissionHandlerParams,
): AcpPermissionHandler {
  return async (request, context) => {
    // Keep fixed-choice questions separate from tool approvals; ACPX and onElicitation own those.
    if (isFixedChoiceInteractionQuestion(request)) {
      return undefined;
    }

    const approvalSignal = AbortSignal.any(
      [params.signal, context.signal].filter((candidate): candidate is AbortSignal =>
        Boolean(candidate),
      ),
    );
    const assertCurrent = () => {
      if (approvalSignal.aborted || !params.isActive()) {
        throw new Error("ACP permission request is no longer active.");
      }
    };

    if (approvalSignal.aborted || !params.isActive()) {
      return { outcome: "cancel" };
    }

    const requestSessionId = normalizeOptionalString(request.sessionId);
    const rawSessionId = normalizeOptionalString(request.raw?.sessionId);
    const toolCallId = normalizeOptionalString(request.raw?.toolCall?.toolCallId);
    const options = Array.isArray(request.raw?.options) ? request.raw.options : [];
    if (!requestSessionId || !toolCallId || (rawSessionId && rawSessionId !== requestSessionId)) {
      return { outcome: "cancel" };
    }

    // Never widen a single-call approval into allow_always; require an explicit allow_once option.
    const allowOnceOption = options.find((option) => option.kind === "allow_once");
    if (!allowOnceOption) {
      return selectRejectDecision(options);
    }

    const pluginId =
      normalizeOptionalString(params.meta?.backend) ??
      normalizeOptionalString(params.cfg.acp?.backend) ??
      "acpx";
    const agentLabel =
      normalizeOptionalString(params.resolvedAcpAgent) ??
      normalizeOptionalString(params.meta?.agent) ??
      "ACP";

    try {
      const routing = await resolveApprovalRoutingOrigin({
        cfg: params.cfg,
        turnSource: params.turnSource,
        canonicalSessionKey: params.canonicalSessionKey,
        acpAgentId: params.acpAgentId,
        entry: params.entry,
        assertCurrent,
      });

      const presentation = formatHarnessApprovalPresentation({
        title: `${agentLabel} permission request`,
        description: formatAcpPermissionDescription({
          request,
          canonicalSessionKey: params.canonicalSessionKey,
          spawnedChild: routing.spawnedChild,
        }),
      });
      const detail = JSON.stringify({
        acpSessionKey: params.canonicalSessionKey,
        acpSessionId: requestSessionId,
        toolCall: request.raw.toolCall,
      });
      const toolName = normalizeOptionalString(request.inferredKind) ?? "other";
      const timeoutMs = resolveAcpApprovalTimeoutMs({
        cfg: params.cfg,
        meta: params.meta,
        explicitTimeoutMs: params.timeoutMs,
      });
      const gatewayTimeoutMs =
        addTimerTimeoutGraceMs(timeoutMs, 10_000) ?? DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + 10_000;
      const allowedDecisions = ["allow-once", "deny"] as const;

      const embeddedBroker = isEmbeddedMode() ? getEmbeddedPluginApprovalBroker() : null;
      if (embeddedBroker) {
        const embeddedResult = await embeddedBroker.request({
          request: {
            pluginId,
            ...presentation,
            detail,
            severity: "warning",
            toolName,
            toolCallId,
            allowedDecisions,
            agentId: routing.agentId,
            sessionKey: routing.sessionKey,
            ...(routing.turnSourceChannel ? { turnSourceChannel: routing.turnSourceChannel } : {}),
            ...(routing.turnSourceTo ? { turnSourceTo: routing.turnSourceTo } : {}),
            ...(routing.turnSourceAccountId
              ? { turnSourceAccountId: routing.turnSourceAccountId }
              : {}),
            ...(routing.turnSourceThreadId !== undefined
              ? { turnSourceThreadId: routing.turnSourceThreadId }
              : {}),
          },
          timeoutMs,
          signal: approvalSignal,
        });
        assertCurrent();
        return embeddedResult.decision === "allow-once"
          ? { outcome: "selected", optionId: allowOnceOption.optionId }
          : selectRejectDecision(options);
      }

      const callerIdentity = createAdmittedGatewayToolCallerIdentity({
        admittedRunContext: params.admittedRunContext,
        receiptAuthority: assertCurrent,
        approvalSignals: [approvalSignal],
        agentId: routing.agentId,
        sessionKey: routing.sessionKey,
        ...(routing.turnSourceChannel ? { turnSourceChannel: routing.turnSourceChannel } : {}),
        ...(routing.turnSourceTo ? { turnSourceTo: routing.turnSourceTo } : {}),
        ...(routing.turnSourceAccountId
          ? { turnSourceAccountId: routing.turnSourceAccountId }
          : {}),
        ...(routing.turnSourceThreadId !== undefined
          ? { turnSourceThreadId: routing.turnSourceThreadId }
          : {}),
      });
      if (!callerIdentity) {
        return { outcome: "cancel" };
      }

      const withApprovalCaller = <T>(run: () => Promise<T>): Promise<T> =>
        withGatewayToolCallerIdentity(callerIdentity, () =>
          withGatewayToolApprovalOwner(pluginId, run),
        );

      const requestResult = await withApprovalCaller(() =>
        callGatewayTool<{
          id?: string;
          status?: string;
          decision?: unknown;
          deliveryRoute?: string;
          expiresAtMs?: number;
        }>(
          "plugin.approval.request",
          { timeoutMs: gatewayTimeoutMs },
          {
            ...presentation,
            detail,
            severity: "warning",
            toolName,
            toolCallId,
            allowedDecisions,
            ...(params.approvalReviewerDeviceIds?.length
              ? { approvalReviewerDeviceIds: [...params.approvalReviewerDeviceIds] }
              : {}),
            timeoutMs,
            twoPhase: true,
          },
          {
            expectFinal: false,
            requireAgentRuntimeIdentity: true,
            signal: approvalSignal,
          },
        ),
      );
      assertCurrent();

      const approvalId = normalizeOptionalString(requestResult?.id);
      if (!approvalId) {
        return selectRejectDecision(options);
      }
      if (Object.hasOwn(requestResult ?? {}, "decision")) {
        // When no live approval surface or channel route is available, fall back to ACPX's
        // configured nonInteractivePermissions policy (for example, "deny").
        if (requestResult.decision === null) {
          return undefined;
        }
        return requestResult.decision === "allow-once"
          ? { outcome: "selected", optionId: allowOnceOption.optionId }
          : selectRejectDecision(options);
      }

      const waitResult = await withApprovalCaller(() =>
        callGatewayTool<{
          id?: string;
          decision?: unknown;
          terminalReason?: string | null;
        }>(
          "plugin.approval.waitDecision",
          { timeoutMs: gatewayTimeoutMs },
          { id: approvalId },
          {
            requireAgentRuntimeIdentity: true,
            signal: approvalSignal,
          },
        ),
      );
      // Late approvals racing turn cancellation or run closure must never authorize execution.
      assertCurrent();
      if (waitResult?.id !== approvalId) {
        return selectRejectDecision(options);
      }
      return waitResult.decision === "allow-once"
        ? { outcome: "selected", optionId: allowOnceOption.optionId }
        : selectRejectDecision(options);
    } catch {
      if (approvalSignal.aborted || !params.isActive()) {
        return { outcome: "cancel" };
      }
      return selectRejectDecision(options);
    }
  };
}
