import { getInternalToolExecutionPreparer } from "../../packages/agent-core/src/internal-hooks.js";
import { isInertAgentToolGate } from "../agents/agent-tool-availability.js";
import { bindAgentToolSourceExecutionGuard } from "../agents/agent-tool-source-execution-guard.js";
import { wrapToolWithAbortSignal } from "../agents/agent-tools.abort.js";
import { rewrapToolWithBeforeToolCallHook } from "../agents/agent-tools.before-tool-call.js";
import type {
  CodeModeNamespaceDescriptor,
  SerializedCodeModeNamespaceValue,
} from "../agents/code-mode-namespaces.js";
import type { ToolSearchToolContext } from "../agents/tool-search.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";

export function triggerStateNamespace(
  state: unknown,
  streamBatch?: string,
): CodeModeNamespaceDescriptor {
  const entries: Array<[string, SerializedCodeModeNamespaceValue]> = [
    ["state", { kind: "value", value: state }],
  ];
  if (streamBatch !== undefined) {
    entries.push(["streamBatch", { kind: "value", value: streamBatch }]);
  }
  return { id: "cron:trigger", globalName: "trigger", scope: { kind: "object", entries } };
}

export function createCronScriptToolExecutor(
  caller: Parameters<typeof withGatewayToolCallerIdentity>[0],
  assertActive: () => void,
  signal: AbortSignal,
  onPotentialSideEffects?: () => void,
): NonNullable<ToolSearchToolContext["executeTool"]> {
  return (call) =>
    withGatewayToolCallerIdentity(caller, async () => {
      assertActive();
      // SAFETY: Headless registration and preparation retain AnyAgentTool instances.
      const source = call.tool as AnyAgentTool;
      const tool = wrapToolWithAbortSignal(
        rewrapToolWithBeforeToolCallHook(bindAgentToolSourceExecutionGuard(source, assertActive)),
        signal,
      );
      const report =
        call.replaySafe || isInertAgentToolGate(source) ? undefined : onPotentialSideEffects;
      const prepare = report && getInternalToolExecutionPreparer(tool);
      const execute = async () => {
        if (!prepare) {
          report?.();
          return await tool.execute(call.toolCallId, call.input, call.signal, call.onUpdate);
        }
        const prepared = await prepare({
          toolCallId: call.toolCallId,
          args: call.input,
          signal: call.signal,
          onUpdate: call.onUpdate,
        });
        try {
          if (prepared.kind === "immediate") {
            if (prepared.outcome.kind === "error") {
              throw prepared.outcome.error;
            }
            return prepared.outcome.result;
          }
          return await prepared.execute(call.isPreparedRead?.(prepared.args) ? undefined : report);
        } finally {
          prepared.dispose();
        }
      };
      const result = await execute();
      assertActive();
      return await call.acceptResultBeforeProjection(result);
    });
}
