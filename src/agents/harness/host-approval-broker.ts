import { registerMcpToolApprovalBinding } from "../../infra/mcp-tool-approval-binding.js";
import { getAdmittedRunDelegatedAuthority } from "../admitted-run-context.js";
import { withGatewayToolApprovalOwner } from "../tools/gateway-caller-context.js";
import { callGatewayTool } from "../tools/gateway.js";
import type {
  AgentHarnessHostApprovalResult,
  AgentHarnessHostCapabilityParams,
} from "./host-capability-internal.types.js";
import type { AgentHarnessHostCapabilities } from "./host-capability-types.js";
import { formatHarnessApprovalPresentation } from "./native-hook-relay-approval-presentation.js";
export function prepareApprovalBroker(
  params: AgentHarnessHostCapabilityParams,
  delegatedAuthority: NonNullable<ReturnType<typeof getAdmittedRunDelegatedAuthority>>,
) {
  const attempt = params.attempt;
  const createApprovalBroker = (
    assertApprovalActive: () => void,
    runWithCaller: <T>(run: () => Promise<T>, signal?: AbortSignal) => Promise<T>,
    allowMcpBinding: boolean,
  ): Pick<AgentHarnessHostCapabilities, "requestApproval" | "waitForApproval"> => ({
    requestApproval: async (request) => {
      assertApprovalActive();
      request.signal?.throwIfAborted();
      const releaseMcpBinding =
        allowMcpBinding &&
        request.mcpTool &&
        request.toolCallId &&
        request.isMcpToolApprovalActive &&
        attempt.agentId
          ? registerMcpToolApprovalBinding({
              authority: delegatedAuthority,
              agentId: attempt.agentId,
              toolCallId: request.toolCallId,
              ...request.mcpTool,
              isActive: () => {
                assertApprovalActive();
                return !request.signal?.aborted && request.isMcpToolApprovalActive!();
              },
            })
          : undefined;
      try {
        const result = await runWithCaller(
          async () =>
            await withGatewayToolApprovalOwner(
              params.pluginId,
              async () =>
                await callGatewayTool(
                  "plugin.approval.request",
                  { timeoutMs: request.transportTimeoutMs ?? request.timeoutMs },
                  {
                    ...formatHarnessApprovalPresentation(request),
                    ...(request.detail !== undefined ? { detail: request.detail } : {}),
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
        assertApprovalActive();
        request.signal?.throwIfAborted();
        return result;
      } finally {
        releaseMcpBinding?.();
      }
    },
    waitForApproval: async (request) => {
      assertApprovalActive();
      const result = await runWithCaller(
        async () =>
          await withGatewayToolApprovalOwner(
            params.pluginId,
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
      assertApprovalActive();
      if (result?.id !== request.approvalId) {
        return undefined;
      }
      return {
        decision: result.decision,
        terminalReason: result.terminalReason,
      };
    },
  });
  return createApprovalBroker;
}
