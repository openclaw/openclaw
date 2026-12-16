import type { CliBackendExecuteV2 } from "../../plugins/cli-backend.types.js";
import { getPluginValueInstance } from "../../plugins/plugin-instance-scope.js";
import type { PluginInstanceConsumer } from "../../plugins/plugin-instance.types.js";
import type { ReplyBackendHandle } from "../../sessions/session-controller.contracts.js";
import { resolveReplyExpectation } from "../reply-completion.js";
import type { CliExecutionTarget, RunCliAgentParams } from "./types.js";

export function isIsolatedCliExecution(
  params: Pick<RunCliAgentParams, "isolatedCompletion" | "executionMode">,
): boolean {
  return params.isolatedCompletion === true || params.executionMode === "native-tool";
}

export function unsupportedIsolatedCompletionError(
  backendId: string,
): Error & { code: "unsupported" } {
  return Object.assign(
    new Error(
      `CLI backend "${backendId}" does not support isolated completion; OpenClaw did not start the run.`,
    ),
    { name: "IsolatedCompletionUnsupportedError", code: "unsupported" as const },
  );
}

export function attachCliReplyBackend(
  params: RunCliAgentParams,
  cancel: () => void,
  capabilities?: Pick<
    ReplyBackendHandle,
    | "messageInjectionV2"
    | "supportsTranscriptCommitWait"
    | "turnStatus"
    | "supportsQueueMessageImages"
  >,
) {
  if (!params.replyOperation) {
    return undefined;
  }
  const handle: ReplyBackendHandle = {
    kind: "cli" as const,
    runId: params.runId,
    toolAuthorityFingerprint: params.toolAuthorityFingerprint,
    terminalReplyExpectation: resolveReplyExpectation(params),
    supportsUserReplyPromotion: true,
    sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
    taskSuggestionDeliveryMode: params.taskSuggestionDeliveryMode,
    cancel,
    ...capabilities,
    get turnStatus() {
      return capabilities?.turnStatus;
    },
    get supportsQueueMessageImages() {
      return capabilities?.supportsQueueMessageImages;
    },
  };
  params.replyOperation.attachBackend(handle);
  return () => params.replyOperation?.detachBackend(handle);
}

export function resolveCliExecutionTarget(context: {
  params: Pick<RunCliAgentParams, "sessionEntry" | "controlOperation">;
  backendId: string;
  execute?: CliBackendExecuteV2;
}): CliExecutionTarget {
  const entry = context.params.sessionEntry;
  if (context.backendId === "claude-cli" && entry?.execHost === "node") {
    const nodeId = entry.execNode?.trim();
    if (!nodeId) {
      throw new Error("node-placed Claude CLI session is missing execNode");
    }
    return {
      kind: "node",
      placement: { nodeId, ...(entry.execCwd?.trim() ? { cwd: entry.execCwd.trim() } : {}) },
    };
  }
  return context.execute && context.params.controlOperation !== "compact"
    ? { kind: "plugin", execute: context.execute }
    : { kind: "process" };
}

export function retainCliPluginExecutionConsumer(
  execute: CliBackendExecuteV2 | undefined,
): PluginInstanceConsumer | undefined {
  const owner = execute ? getPluginValueInstance(execute) : undefined;
  if (!owner) {
    return undefined;
  }
  try {
    return owner.retainConsumer();
  } catch {
    return undefined;
  }
}
