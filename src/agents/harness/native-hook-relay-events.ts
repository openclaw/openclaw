import { stableStringify } from "@openclaw/normalization-core";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { listAgentToolResultMiddlewareRegistrations } from "../../plugins/agent-tool-result-middleware.js";
import { getGlobalHookRunnerRegistry } from "../../plugins/hook-runner-global-state.js";
import { getGlobalHookRunner, hasGlobalHooks } from "../../plugins/hook-runner-global.js";
import { getToolHookMatcherScope } from "../../plugins/hooks.js";
import { mergePluginToolMatcherScopes } from "../../plugins/tool-hook-matcher.js";
import { getTrustedToolPolicyMatcherScope } from "../../plugins/trusted-tool-policy.js";
import { nativeApprovalPreflight } from "../agent-tools.before-tool-call.approval.js";
import {
  cancelDeferredPluginToolApproval,
  hasBeforeToolCallPolicy,
  runBeforeToolCallHook,
} from "../agent-tools.before-tool-call.js";
import { payloadTextResult } from "../tools/tool-results.js";
import { runAgentHarnessAfterToolCallHook } from "./hook-helpers.js";
import { runAgentHarnessBeforeAgentFinalizeHook } from "./lifecycle-hook-helpers.js";
import {
  nativeHookRelayParamsWereRewritten,
  readCodexToolInput,
  readCodexToolResponse,
  readNativeHookRelayApprovalMode,
  resolveCodexUpdatedToolInput,
} from "./native-hook-relay-codec.js";
import type {
  ActiveNativeHookRelayRegistration,
  NativeHookRelayExecutionAdmission,
  NativeHookRelayRegistration,
} from "./native-hook-relay-contexts.js";
import {
  runNativeHookRelayPermissionRequest,
  setNativeHookRelayPreToolUseApproval,
} from "./native-hook-relay-permissions.js";
import { codexNativeHookRelayResponseCodec } from "./native-hook-relay-response-codec.js";
import type {
  NativeHookRelayEvent,
  NativeHookRelayInvocation,
  NativeHookRelayProcessResponse,
} from "./native-hook-relay-types.js";
import { createAgentToolResultMiddlewareRunner } from "./tool-result-middleware.js";

function getGlobalToolHookMatcherScope(hookName: "before_tool_call" | "after_tool_call") {
  const registry = getGlobalHookRunnerRegistry();
  return registry ? getToolHookMatcherScope(registry, hookName) : undefined;
}

type NativeHookRelayPolicy = Pick<ActiveNativeHookRelayRegistration, "requirePreToolUse"> & {
  executionAdmissionToolNames?: readonly string[];
  postToolUseToolNames?: readonly string[];
};

export function nativeHookRelayEventHasLocalWork(
  registration: NativeHookRelayPolicy,
  event: NativeHookRelayEvent,
): boolean {
  if (event === "pre_tool_use") {
    return (
      registration.requirePreToolUse === true ||
      Boolean(registration.executionAdmissionToolNames?.length) ||
      hasBeforeToolCallPolicy()
    );
  }
  if (event === "post_tool_use") {
    return Boolean(registration.postToolUseToolNames?.length) || hasGlobalHooks("after_tool_call");
  }
  if (event === "before_agent_finalize") {
    return hasGlobalHooks("before_agent_finalize");
  }
  return true;
}

export function nativeHookRelayEventToolMatcher(
  registration: NativeHookRelayPolicy,
  event: NativeHookRelayEvent,
): readonly string[] | undefined {
  if (event === "pre_tool_use") {
    if (registration.requirePreToolUse) {
      return undefined;
    }
    const policyRegistry = getGlobalHookRunnerRegistry();
    const scope = mergePluginToolMatcherScopes([
      getGlobalToolHookMatcherScope("before_tool_call"),
      getTrustedToolPolicyMatcherScope(policyRegistry),
      registration.executionAdmissionToolNames?.length
        ? { matchAll: false, toolNames: registration.executionAdmissionToolNames }
        : undefined,
    ]);
    return scope?.matchAll ? undefined : scope?.toolNames;
  }
  if (event === "post_tool_use") {
    const scope = mergePluginToolMatcherScopes([
      getGlobalToolHookMatcherScope("after_tool_call"),
      registration.postToolUseToolNames?.length
        ? { matchAll: false, toolNames: registration.postToolUseToolNames }
        : undefined,
    ]);
    return scope?.matchAll ? undefined : scope?.toolNames;
  }
  return undefined;
}

const nativeHookRelayHandlers = {
  pre_tool_use: runNativeHookRelayPreToolUse,
  post_tool_use: runNativeHookRelayPostToolUse,
  before_agent_finalize: runNativeHookRelayBeforeAgentFinalize,
  permission_request: runNativeHookRelayPermissionRequest,
};

export async function processNativeHookRelayInvocation(params: {
  registration: NativeHookRelayRegistration;
  invocation: NativeHookRelayInvocation;
  toolName: string;
  executionAdmission?: NativeHookRelayExecutionAdmission;
  assertExecutionAdmissionCurrent: () => void;
}): Promise<NativeHookRelayProcessResponse> {
  return nativeHookRelayHandlers[params.invocation.event](params);
}

const UNSUPPORTED_CODEX_REWRITE =
  "OpenClaw tool policy rewrote Codex native tool input that Codex cannot apply; refusing original request. Only `command` can change for Bash and apply_patch. MCP arguments must be a JSON object within plugin hook limits, and the rewrite must not contain a number that JavaScript parsing altered.";

async function runNativeHookRelayPreToolUse(
  params: Parameters<typeof processNativeHookRelayInvocation>[0],
): Promise<NativeHookRelayProcessResponse> {
  const toolName = params.toolName;
  const toolInput = readCodexToolInput(params.invocation.rawPayload, toolName);
  const originalToolInputFingerprint = stableStringify(toolInput);
  const approvalMode = readNativeHookRelayApprovalMode(params.invocation.rawPayload);
  const policyRequest = {
    ...(approvalMode === "report"
      ? {}
      : {
          [nativeApprovalPreflight]: (candidate: unknown) =>
            !nativeHookRelayParamsWereRewritten(originalToolInputFingerprint, candidate) ||
            Boolean(
              resolveCodexUpdatedToolInput({
                rawPayload: params.invocation.rawPayload,
                originalToolInputFingerprint,
                candidate,
              }),
            )
              ? undefined
              : UNSUPPORTED_CODEX_REWRITE,
        }),
    toolName,
    params: toolInput,
    ...(params.invocation.toolUseId ? { toolCallId: params.invocation.toolUseId } : {}),
    signal: params.registration.signal,
  };
  const outcome = params.registration.runBeforeToolCall
    ? await params.registration.runBeforeToolCall({
        ...policyRequest,
        ...(approvalMode === "report" ? { approvalMode: "defer" } : {}),
        ...(params.invocation.cwd ? { nativeOperation: { cwd: params.invocation.cwd } } : {}),
      })
    : await runBeforeToolCallHook({
        ...policyRequest,
        ...(approvalMode === "report" ? { approvalMode: "defer" } : {}),
        ctx: {
          ...(params.registration.agentId ? { agentId: params.registration.agentId } : {}),
          sessionId: params.registration.sessionId,
          ...(params.registration.sessionKey ? { sessionKey: params.registration.sessionKey } : {}),
          ...(params.registration.config ? { config: params.registration.config } : {}),
          runId: params.registration.runId,
          ...(params.registration.channelId ? { channelId: params.registration.channelId } : {}),
          ...(params.registration.requester ? { requester: params.registration.requester } : {}),
          ...params.registration.approvalContext,
          ...(params.invocation.cwd
            ? { cwd: params.invocation.cwd, workspaceDir: params.invocation.cwd }
            : {}),
        },
      });
  try {
    params.registration.signal?.throwIfAborted();
    params.registration.assertActive?.();
  } catch (error) {
    if (!outcome.blocked && outcome.deferredApproval) {
      cancelDeferredPluginToolApproval(outcome.deferredApproval);
    }
    throw error;
  }
  if (outcome.blocked) {
    return codexNativeHookRelayResponseCodec.renderPreToolUseBlockResponse(
      outcome.reason,
      outcome.kind === "failure" && outcome.disposition !== "blocked"
        ? outcome.disposition
        : undefined,
    );
  }
  let updatedInput: ReturnType<typeof resolveCodexUpdatedToolInput>;
  if (
    !outcome.deferredApproval &&
    nativeHookRelayParamsWereRewritten(originalToolInputFingerprint, outcome.params)
  ) {
    if (approvalMode === "report") {
      return codexNativeHookRelayResponseCodec.renderPreToolUseBlockResponse(
        "OpenClaw tool policy rewrote Codex app-server approval params; refusing original request.",
      );
    }
    updatedInput = resolveCodexUpdatedToolInput({
      rawPayload: params.invocation.rawPayload,
      originalToolInputFingerprint,
      candidate: outcome.params,
    });
    if (!updatedInput) {
      return codexNativeHookRelayResponseCodec.renderPreToolUseBlockResponse(
        UNSUPPORTED_CODEX_REWRITE,
      );
    }
  }
  try {
    if (params.executionAdmission?.toolNames.includes(toolName)) {
      const assertAdmitted = await params.executionAdmission.admit(
        params.invocation,
        params.assertExecutionAdmissionCurrent,
        {
          signal: params.registration.signal,
          assertCurrent: () => {
            params.registration.signal?.throwIfAborted();
            params.registration.assertActive?.();
          },
        },
      );
      params.registration.signal?.throwIfAborted();
      params.registration.assertActive?.();
      const refusal = assertAdmitted?.();
      if (refusal) {
        if (outcome.deferredApproval) {
          cancelDeferredPluginToolApproval(outcome.deferredApproval);
        }
        return codexNativeHookRelayResponseCodec.renderPreToolUseBlockResponse(refusal);
      }
    }
  } catch (error) {
    if (outcome.deferredApproval) {
      cancelDeferredPluginToolApproval(outcome.deferredApproval);
    }
    throw error;
  }
  if (outcome.deferredApproval) {
    if (
      !setNativeHookRelayPreToolUseApproval({
        relayId: params.registration.relayId,
        toolUseId: params.invocation.toolUseId,
        deferredApproval: outcome.deferredApproval,
        originalParamsFingerprint: originalToolInputFingerprint,
      })
    ) {
      cancelDeferredPluginToolApproval(outcome.deferredApproval);
      return codexNativeHookRelayResponseCodec.renderPreToolUseBlockResponse(
        "Plugin approval required but Codex tool id unavailable.",
      );
    }
  }
  return updatedInput
    ? codexNativeHookRelayResponseCodec.renderPreToolUseUpdatedInputResponse(updatedInput)
    : codexNativeHookRelayResponseCodec.renderNoopResponse();
}

async function runNativeHookRelayPostToolUse(
  params: Parameters<typeof processNativeHookRelayInvocation>[0],
): Promise<NativeHookRelayProcessResponse> {
  const toolName = params.toolName;
  const toolCallId =
    params.invocation.toolUseId ?? `${params.invocation.event}:${params.invocation.receivedAt}`;
  const startArgs = readCodexToolInput(params.invocation.rawPayload, toolName);
  const rawResult = readCodexToolResponse(params.invocation.rawPayload);
  const observers = getGlobalHookRunner()
    ? getGlobalToolHookMatcherScope("after_tool_call")
    : undefined;
  const hasToolResultMiddleware =
    (observers?.matchAll ||
      observers?.toolNames.includes(normalizeLowercaseStringOrEmpty(toolName))) &&
    listAgentToolResultMiddlewareRegistrations("codex").length > 0;
  const result = !hasToolResultMiddleware
    ? rawResult
    : await createAgentToolResultMiddlewareRunner({
        runtime: "codex",
        ...(params.registration.agentId ? { agentId: params.registration.agentId } : {}),
        sessionId: params.registration.sessionId,
        ...(params.registration.sessionKey ? { sessionKey: params.registration.sessionKey } : {}),
        runId: params.registration.runId,
      }).applyToolResultMiddleware({
        turnId: params.invocation.turnId,
        toolCallId,
        toolName,
        args: startArgs,
        ...(params.invocation.cwd ? { cwd: params.invocation.cwd } : {}),
        result: payloadTextResult(rawResult),
      });
  await runAgentHarnessAfterToolCallHook({
    toolName,
    toolCallId,
    runId: params.registration.runId,
    ...(params.registration.agentId ? { agentId: params.registration.agentId } : {}),
    sessionId: params.registration.sessionId,
    ...(params.registration.sessionKey ? { sessionKey: params.registration.sessionKey } : {}),
    ...(params.registration.channelId ? { channelId: params.registration.channelId } : {}),
    startArgs,
    result,
  });
  return codexNativeHookRelayResponseCodec.renderNoopResponse();
}

async function runNativeHookRelayBeforeAgentFinalize(
  params: Parameters<typeof processNativeHookRelayInvocation>[0],
): Promise<NativeHookRelayProcessResponse> {
  const outcome = await runAgentHarnessBeforeAgentFinalizeHook({
    event: {
      runId: params.registration.runId,
      sessionId: params.registration.sessionId,
      ...(params.registration.sessionKey ? { sessionKey: params.registration.sessionKey } : {}),
      ...(params.invocation.turnId ? { turnId: params.invocation.turnId } : {}),
      provider: params.registration.provider,
      ...(params.invocation.model ? { model: params.invocation.model } : {}),
      ...(params.invocation.cwd ? { cwd: params.invocation.cwd } : {}),
      ...(params.invocation.transcriptPath
        ? { transcriptPath: params.invocation.transcriptPath }
        : {}),
      stopHookActive: params.invocation.stopHookActive === true,
      ...(params.invocation.lastAssistantMessage
        ? { lastAssistantMessage: params.invocation.lastAssistantMessage }
        : {}),
    },
    ctx: {
      ...(params.registration.agentId ? { agentId: params.registration.agentId } : {}),
      sessionId: params.registration.sessionId,
      ...(params.registration.sessionKey ? { sessionKey: params.registration.sessionKey } : {}),
      runId: params.registration.runId,
      ...(params.registration.channelId ? { channelId: params.registration.channelId } : {}),
      ...(params.registration.approvalContext?.trigger
        ? { trigger: params.registration.approvalContext.trigger }
        : {}),
      ...(params.invocation.cwd ? { workspaceDir: params.invocation.cwd } : {}),
      ...(params.invocation.model ? { modelId: params.invocation.model } : {}),
    },
  });
  if (outcome.action === "revise") {
    return codexNativeHookRelayResponseCodec.renderBeforeAgentFinalizeReviseResponse(
      outcome.reason,
    );
  }
  if (outcome.action === "finalize") {
    return codexNativeHookRelayResponseCodec.renderBeforeAgentFinalizeStopResponse(outcome.reason);
  }
  return codexNativeHookRelayResponseCodec.renderNoopResponse();
}
