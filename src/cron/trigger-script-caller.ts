import {
  resolveAdmittedRunActiveAssertion,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import { bindAgentToolSourceExecutionGuard } from "../agents/agent-tool-source-execution-guard.js";
import { wrapToolWithAbortSignal } from "../agents/agent-tools.abort.js";
import { rewrapToolWithBeforeToolCallHook } from "../agents/agent-tools.before-tool-call.js";
import type { ToolSearchToolContext } from "../agents/tool-search.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";

/** Headless tools execute inside the admitted occurrence, including their argument and result hooks. */
export function prepareCronScriptCaller(
  admitted: AdmittedRunContext,
  { agentId, sessionKey }: { agentId: string; sessionKey: string },
  signal: AbortSignal,
) {
  const assertAdmitted = resolveAdmittedRunActiveAssertion(admitted, signal);
  function assertActive() {
    if (
      !assertAdmitted ||
      !caller ||
      (caller.gatewayContextResolver && !caller.gatewayContextResolver())
    ) {
      throw new Error("cron script invocation is no longer active");
    }
    assertAdmitted();
  }
  const caller = createAdmittedGatewayToolCallerIdentity({
    admittedRunContext: admitted,
    agentId,
    sessionKey,
    receiptAuthority: assertActive,
    approvalSignals: [signal],
  });
  assertActive();
  const executeTool: NonNullable<ToolSearchToolContext["executeTool"]> = (call) =>
    withGatewayToolCallerIdentity(caller, async () => {
      assertActive();
      // Guard the final wrapper so catalog preparation cannot discard the invocation fence.
      const tool = wrapToolWithAbortSignal(
        rewrapToolWithBeforeToolCallHook(
          // SAFETY: Headless registration and preparation retain AnyAgentTool instances.
          bindAgentToolSourceExecutionGuard(call.tool as AnyAgentTool, assertActive),
        ),
        signal,
      );
      const result = await tool.execute(call.toolCallId, call.input, call.signal, call.onUpdate);
      assertActive();
      return await call.acceptResultBeforeProjection(result);
    });
  return { caller, assertActive, executeTool };
}
