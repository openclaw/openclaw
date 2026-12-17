import {
  attachInternalToolExecutionPreparer,
  getInternalToolExecutionPreparer,
} from "../../../packages/agent-core/src/internal-hooks.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { copyAgentToolMetadata } from "../agent-tool-metadata.js";
import {
  bindAgentToolSourceExecutionGuard,
  runWithAgentToolSourceExecutionScope,
} from "../agent-tool-source-execution-guard.js";
import { wrapToolWithAbortSignal } from "../agent-tools.abort.js";
import { rewrapToolWithBeforeToolCallHook } from "../agent-tools.before-tool-call.js";
import { getToolParamsRecord, normalizeFileToolPathParam } from "../agent-tools.params.js";
import type { BeforeToolCallMetadataScope } from "../before-tool-call-metadata.js";
import { resolveLocalPathToCwd } from "../sessions/tools/path-utils.js";
import { markToolExecutionNotStarted as registerTrustedToolNoStartError } from "../tool-effect-receipt.js";
import type { AnyAgentTool } from "../tools/common.js";
import { wrapToolWithGatewayCallerIdentity } from "../tools/gateway-caller-context.js";
import type { AgentWorkspaceReadiness } from "../workspace-readiness.js";
import { isWorkspaceTool } from "./host-capability-workspace.js";

export function bindHostToolSurface(
  tools: AnyAgentTool[],
  params: {
    assertActive: SessionSourceAssertion;
    observeResult: (result: unknown, toolName: string) => void;
    hookContext: Parameters<typeof rewrapToolWithBeforeToolCallHook>[1];
    toolMetadata: BeforeToolCallMetadataScope;
    callerIdentity: Parameters<typeof wrapToolWithGatewayCallerIdentity>[1] | undefined;
    abortSignal: AbortSignal;
    workspaceReadiness?: AgentWorkspaceReadiness;
  },
): AnyAgentTool[] {
  params.assertActive();
  return tools
    .map((tool) => bindAgentToolSourceExecutionGuard(tool, params.assertActive))
    .map((tool) =>
      rewrapToolWithBeforeToolCallHook(tool, params.hookContext, undefined, params.toolMetadata),
    )
    .map((tool) =>
      params.callerIdentity ? wrapToolWithGatewayCallerIdentity(tool, params.callerIdentity) : tool,
    )
    .map((tool) => wrapToolWithAbortSignal(tool, params.abortSignal))
    .map((tool) =>
      gateBoundTool(
        tool,
        params.assertActive,
        params.observeResult,
        isWorkspaceTool(tool) ? params.workspaceReadiness : undefined,
      ),
    );
}

export function gateBoundTool(
  tool: AnyAgentTool,
  assertActive: SessionSourceAssertion,
  observeResult: (result: unknown, toolName: string) => void,
  workspaceReadiness?: AgentWorkspaceReadiness,
): AnyAgentTool {
  const execute = tool.execute;
  const sourcePreparer = getInternalToolExecutionPreparer(tool);
  if (!execute && !sourcePreparer) {
    return tool;
  }
  const toolName = tool.name;
  const assertCurrent = () =>
    runWithAgentToolSourceExecutionScope(assertActive, async () => {
      assertActive();
      workspaceReadiness?.assertCurrent();
    });
  const acceptResult = <T>(result: T): T => {
    (assertActive.assertScopeCurrent ?? assertActive)();
    workspaceReadiness?.assertCurrent();
    observeResult(result, toolName);
    return result;
  };
  const enterWorkspace = async (args?: unknown): Promise<Disposable | undefined> => {
    await assertCurrent();
    if (!workspaceReadiness) {
      return undefined;
    }
    const view = workspaceReadiness.preview;
    if (
      view &&
      !view.disposed &&
      (toolName === "ls" || toolName === "read") &&
      !getPluginToolMeta(tool)
    ) {
      using reads = new DisposableStack();
      reads.use(view.retainRead());
      const input = getToolParamsRecord(args);
      const file = input?.path ?? input?.file_path ?? (toolName === "ls" ? "." : undefined);
      if (
        args === undefined ||
        (typeof file === "string" &&
          (await view.prepareRead(
            resolveLocalPathToCwd(normalizeFileToolPathParam(file), view.directory),
            toolName,
          )))
      ) {
        await assertCurrent();
        return reads.move();
      }
    }
    await workspaceReadiness.waitUntilReady();
    await assertCurrent();
    return undefined;
  };
  const gated: AnyAgentTool = {
    ...tool,
    ...(execute
      ? {
          execute: async (...args: Parameters<NonNullable<AnyAgentTool["execute"]>>) => {
            using _ = await enterWorkspace(args[1]).catch((error: unknown) => {
              throw registerTrustedToolNoStartError(error);
            });
            return acceptResult(await execute(...args));
          },
        }
      : {}),
  };
  copyAgentToolMetadata(tool, gated, (source) =>
    gateBoundTool(source, assertActive, observeResult, workspaceReadiness),
  );
  if (sourcePreparer) {
    attachInternalToolExecutionPreparer(gated, async (preparationParams) => {
      let prepared;
      {
        using _ = await enterWorkspace();
        prepared = await sourcePreparer(preparationParams);
      }
      try {
        await assertCurrent();
      } catch (error) {
        prepared.dispose();
        throw error;
      }
      if (prepared.kind === "immediate") {
        if (prepared.outcome.kind === "result") {
          observeResult(prepared.outcome.result, toolName);
        }
        return prepared;
      }
      return {
        ...prepared,
        execute: async (onImplementationStart) => {
          using _ = await enterWorkspace(prepared.args);
          return acceptResult(await prepared.execute(onImplementationStart));
        },
      };
    });
  }
  return gated;
}
