import { truncatePluginApprovalDetail } from "../../infra/plugin-approvals.js";
import { withGatewayToolApprovalOwner } from "../tools/gateway-caller-context.js";
import { callGatewayTool } from "../tools/gateway.js";
import type {
  AgentHarnessHostApprovalResult,
  AgentHarnessHostCapabilities,
} from "./host-capability-types.js";
import { formatHarnessApprovalPresentation } from "./native-hook-relay-approval-presentation.js";

type ApprovalRequestResult = NonNullable<
  Awaited<ReturnType<AgentHarnessHostCapabilities["requestApproval"]>>
> & { expiresAtMs?: number };

export type GatewayApprovalBroker = {
  requestApproval: (
    request: Parameters<AgentHarnessHostCapabilities["requestApproval"]>[0],
  ) => Promise<ApprovalRequestResult | undefined>;
  waitForApproval: AgentHarnessHostCapabilities["waitForApproval"];
};

function boundApprovalDetail(
  detail: string | undefined,
  reviewEvidence: string | undefined,
): { detail?: string; reviewEvidence?: string } {
  const bounded = detail === undefined ? undefined : truncatePluginApprovalDetail(detail);
  const evidence = reviewEvidence ?? (bounded !== detail ? detail : undefined);
  return {
    ...(bounded !== undefined ? { detail: bounded } : {}),
    ...(evidence !== undefined ? { reviewEvidence: evidence } : {}),
  };
}

export function createGatewayApprovalBroker(params: {
  pluginId: string;
  assertActive: () => void;
  withCaller: <T>(run: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
}): GatewayApprovalBroker {
  const { pluginId, assertActive, withCaller } = params;
  return {
    requestApproval: async (request) => {
      assertActive();
      request.signal?.throwIfAborted();
      const result = await withCaller(
        async () =>
          await withGatewayToolApprovalOwner(
            pluginId,
            async () =>
              await callGatewayTool<ApprovalRequestResult>(
                "plugin.approval.request",
                { timeoutMs: request.transportTimeoutMs ?? request.timeoutMs },
                {
                  ...formatHarnessApprovalPresentation(request),
                  ...boundApprovalDetail(request.detail, request.reviewEvidence),
                  severity: request.severity,
                  toolName: request.toolName,
                  toolCallId: request.toolCallId,
                  ...(request.mcpTool ? { mcpTool: request.mcpTool } : {}),
                  timeoutMs: request.timeoutMs,
                  twoPhase: true,
                  ...(request.allowedDecisions
                    ? { allowedDecisions: request.allowedDecisions }
                    : {}),
                },
                { expectFinal: false, requireAgentRuntimeIdentity: true, signal: request.signal },
              ),
          ),
        request.signal,
      );
      // Gateway approval calls may outlive their owning attempt. A late
      // request result must not escape after exact authority has closed.
      assertActive();
      request.signal?.throwIfAborted();
      return result;
    },
    waitForApproval: async (request) => {
      assertActive();
      const result = await withCaller(
        async () =>
          await withGatewayToolApprovalOwner(
            pluginId,
            async () =>
              await callGatewayTool<{ id?: string } & Partial<AgentHarnessHostApprovalResult>>(
                "plugin.approval.waitDecision",
                { timeoutMs: request.transportTimeoutMs ?? request.timeoutMs },
                { id: request.approvalId },
                { requireAgentRuntimeIdentity: true, signal: request.signal },
              ),
          ),
        request.signal,
      );
      // An allowed decision is useful only while this exact admitted owner is
      // still live; fail closed if closure raced the awaited Gateway result.
      assertActive();
      if (result?.id !== request.approvalId) {
        return undefined;
      }
      return {
        decision: result.decision,
        terminalReason: result.terminalReason,
      };
    },
  };
}
