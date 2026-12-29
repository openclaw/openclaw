import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  attachInternalToolExecutionPreparer,
  getInternalToolExecutionPreparer,
  getInternalToolResultContentSource,
} from "../../packages/agent-core/src/internal-hooks.js";
import {
  emitTrustedDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
} from "../infra/diagnostic-events.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../infra/diagnostic-llm-content.js";
import { recordDiagnosticToolExecutionDeadline } from "../infra/diagnostic-tool-execution-liveness.js";
import {
  createChildDiagnosticTraceContext,
  freezeDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { captureDiagnosticToolProgress } from "../logging/diagnostic-run-activity.js";
import {
  getPluginOriginalValue,
  getPluginValueInstance,
} from "../plugins/plugin-instance-scope.js";
import { getInProcessGatewayRequestContext } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { hasGatewayOwnerToolAuthority } from "../security/dangerous-tools.js";
import { copyBeforeToolCallWrapperMetadata } from "./agent-tool-metadata.js";
import {
  captureAgentToolExecutionBudget,
  copyAgentToolSourceExecutionGuard,
  runWithBoundAgentToolSourceExecutionScope,
} from "./agent-tool-source-execution-guard.js";
import {
  markToolDecisionRecorded,
  recordGenericToolActionDecision,
  runWithGenericToolActionDecision,
} from "./agent-tools.before-tool-call.decision.js";
import {
  buildToolContentPrivateData,
  emitToolBlockedSecurityEvent,
  findSkillReadMatch,
  findSkillUsageMatch,
  observeToolOutcome,
  prepareToolTerminalPresentation,
  recordSkillUsed,
  rememberPendingTerminalPresentation,
  resolveToolDiagnosticIdentity,
  resolveToolErrorDiagnostic,
  resolveToolResultTerminalDiagnostic,
  summarizeToolParams,
  startToolExecutionLiveness,
} from "./agent-tools.before-tool-call.diagnostics.js";
import { runBeforeToolCallHook } from "./agent-tools.before-tool-call.policy.js";
import {
  buildAdjustedParamsKey,
  clearTrackedToolExecution,
  preExecutionBlockedToolCallIds,
  recordAdjustedParamsForToolCall,
  recordStructuredReplaySafeToolCall,
  recordToolExecutionStarted,
  recordToolExecutionTracked,
  structuredReplaySafeToolCallIds,
} from "./agent-tools.before-tool-call.state.js";
import type {
  BeforeToolCallFailureDisposition,
  HookBlockedReason,
  HookContext,
  HookOutcome,
} from "./agent-tools.before-tool-call.types.js";
import {
  createInternalExecutionPreparer,
  readInternalExecutionControl,
} from "./agent-tools.execution-preparer.js";
import { validateToolExecutionParams } from "./agent-tools.execution-validation.js";
import { extractApplyPatchTargetPaths } from "./apply-patch-paths.js";
import {
  bindBeforeToolCallMetadata,
  clearBeforeToolCallWrappedMarker,
  getBeforeToolCallDiagnosticOptions,
  getBeforeToolCallExecutionWrappers,
  getBeforeToolCallHookContext,
  getBeforeToolCallMetadataScope,
  getBeforeToolCallSourceTool,
  type BeforeToolCallDiagnosticOptions,
  type BeforeToolCallMetadataScope,
} from "./before-tool-call-metadata.js";
import { getChannelAgentToolMeta } from "./channel-tool-metadata.js";
import { hasMixedCliInput } from "./cli-runner/input-attribution.js";
import {
  CODE_MODE_WAIT_TOOL_NAME,
  isCodeModeControlTool,
  getCodeModeExecBeforeHookMetadata,
  normalizeCodeModeExecBeforeHookParams,
  reconcileCodeModeExecBeforeHookParams,
} from "./code-mode-control-tools.js";
import { createGatewayToolPolicyAssertion } from "./gateway-tool-policy.js";
import { rebindHeldParticipationTool } from "./participation-access-hold.js";
import { captureAgentPluginRuntimeRefresh } from "./plugin-runtime-refresh.js";
import { resolveToCwd } from "./sessions/tools/path-utils.js";
import { DEFAULT_AGENT_TIMEOUT_MS } from "./timeout.js";
import { prepareToolAttempt } from "./tool-attempt-events.js";
import {
  markToolExecutionNotStarted as registerTrustedToolNoStartError,
  markToolExecutionRefused,
  readToolExecutionRefusal,
} from "./tool-effect-receipt.js";
import {
  formatToolExecutionErrorMessage,
  isTrustedToolExecutionPreflightError,
  protectNetworkToolExecutionError,
} from "./tool-execution-error.js";
import { buildToolMutationState } from "./tool-mutation.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { createToolSkillUseRecorder } from "./tool-skill-use-scope.js";
import type { AnyAgentTool } from "./tools/common.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { DEFAULT_IDENTITY_FILENAME } from "./workspace-bootstrap-policy.js";

function targetsIdentityFile(ctx: HookContext, toolName: string, params: unknown): boolean {
  const input = asOptionalRecord(params);
  const cwd = ctx.cwd ?? ctx.workspaceDir;
  if (!cwd || !ctx.workspaceDir) {
    return false;
  }
  const identity = path.resolve(ctx.workspaceDir, DEFAULT_IDENTITY_FILENAME);
  switch (toolName) {
    case "write":
    case "edit":
      return typeof input?.path === "string" && resolveToCwd(input.path, cwd) === identity;
    case "apply_patch":
      return extractApplyPatchTargetPaths(input, { cwd }).includes(identity);
    case "exec":
    case "bash": {
      const command = input?.command ?? input?.cmd;
      return typeof command === "string" && command.includes(DEFAULT_IDENTITY_FILENAME);
    }
    default:
      return false;
  }
}

async function prepareIdentityEdit(ctx: HookContext, signal?: AbortSignal) {
  const caller = getGatewayToolCallerIdentity();
  if (!caller?.receiptAuthority || caller.agentId !== ctx.agentId || caller.workerTurnClaim) {
    return;
  }
  const gateway = getInProcessGatewayRequestContext(caller.gatewayContextResolver);
  if (!gateway) {
    return;
  }
  const { prepareAgentIdentityEdit } =
    await import("../gateway/server-methods/agents-config-mutations.js");
  const { receiptAuthority, operatorAuthority } = caller;
  const owner = hasGatewayOwnerToolAuthority(ctx.requester?.senderIsOwner, operatorAuthority);
  return prepareAgentIdentityEdit(
    gateway.getRuntimeConfig(),
    caller.agentId,
    owner && !hasMixedCliInput(caller.operationalRunInstance)
      ? () => {
          signal?.throwIfAborted();
          operatorAuthority?.signal?.throwIfAborted();
          receiptAuthority();
        }
      : undefined,
  );
}

type ForwardedToolExecution = (...args: unknown[]) => ReturnType<AnyAgentTool["execute"]>;
const MAX_TRACKED_TOOL_CALL_IDS = 1024;
const INTERNAL_DISPOSED_RESULT = {
  content: [],
  details: { status: "skipped", deniedReason: "internal-dispose" },
};

export async function prepareBeforeToolCallExecutionParams(params: {
  tool: AnyAgentTool;
  params: unknown;
  toolCallId?: string;
  ctx?: HookContext;
  signal?: AbortSignal;
}): Promise<unknown> {
  const prepare = params.tool.prepareBeforeToolCallParams;
  if (prepare && params.ctx?.awaitSessionDiffBaseline) {
    await params.ctx.awaitSessionDiffBaseline();
    params.signal?.throwIfAborted();
  }
  return prepare
    ? await prepare(params.params, {
        ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
        ...(params.ctx ? { hookContext: params.ctx } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      })
    : params.params;
}

export function finalizeBeforeToolCallExecutionParams(params: {
  tool: AnyAgentTool;
  preparedParams: unknown;
  hookParams: unknown;
  adjustedParams: unknown;
  finalizerMode: "adapter" | "wrapped";
}): unknown {
  const reconciledParams = reconcileCodeModeExecBeforeHookParams({
    owner: { tool: params.tool },
    originalParams: params.preparedParams,
    hookParams: params.hookParams,
    adjustedParams: params.adjustedParams,
  });
  const finalize = params.tool.finalizeBeforeToolCallParams;
  if (!finalize) {
    return reconciledParams;
  }
  if (params.finalizerMode === "adapter") {
    return finalize(reconciledParams, params.preparedParams);
  }
  return finalize.call(params.tool, reconciledParams, params.preparedParams) ?? reconciledParams;
}

class BeforeToolCallFailureError extends Error {
  constructor(
    message: string,
    readonly disposition: BeforeToolCallFailureDisposition,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "BeforeToolCallFailureError";
  }
}

function tagBeforeToolCallFailure(
  error: unknown,
  signal?: AbortSignal,
  stage?: "tool_preparation" | "before_tool_call",
): BeforeToolCallFailureError {
  try {
    if (error instanceof BeforeToolCallFailureError) {
      return error;
    }
  } catch {}
  const message = formatToolExecutionErrorMessage(error, "before_tool_call failed");
  const disposition = resolveToolErrorDiagnostic(error, signal).terminalReason;
  const tagged = new BeforeToolCallFailureError(message, disposition, error);
  if (stage === "tool_preparation" && isTrustedToolExecutionPreflightError(error)) {
    registerTrustedToolNoStartError(tagged);
  }
  return tagged;
}

export function getBeforeToolCallFailureDisposition(
  error: unknown,
): BeforeToolCallFailureDisposition | undefined {
  try {
    return error instanceof BeforeToolCallFailureError ? error.disposition : undefined;
  } catch {
    return undefined;
  }
}

export function recordStructuredReplayTrustForToolCall(
  toolCallId: string | undefined,
  tool: AnyAgentTool,
  runId?: string,
): void {
  if (!toolCallId || getPluginToolMeta(tool) || getChannelAgentToolMeta(tool as never)) {
    return;
  }
  recordStructuredReplaySafeToolCall(toolCallId, runId);
  pruneTrackedToolCallIds(structuredReplaySafeToolCallIds);
}

export function buildBlockedToolResult(params: {
  reason: string;
  deniedReason?: HookBlockedReason;
  toolCallId?: string;
  runId?: string;
}) {
  recordPreExecutionBlockedToolCall(params.toolCallId, params.runId);
  const result = {
    content: [{ type: "text" as const, text: params.reason }],
    details: {
      status: "blocked",
      deniedReason: params.deniedReason ?? "plugin-before-tool-call",
      reason: params.reason,
    },
  };
  return markToolExecutionRefused(result, { kind: "blocked", reason: params.reason });
}

export function wrapToolWithBeforeToolCallHook(
  tool: AnyAgentTool,
  inputContext?: HookContext,
  options: Partial<BeforeToolCallDiagnosticOptions> = {},
  metadataScope = getBeforeToolCallMetadataScope(tool),
): AnyAgentTool {
  if (metadataScope && !metadataScope.entries) {
    return tool;
  }
  if (readToolExecutionRefusal(tool.execute)?.pureGate === true) {
    rebindHeldParticipationTool(tool, (source) =>
      wrapToolWithBeforeToolCallHook(source, inputContext, options, metadataScope),
    );
    return tool;
  }
  const execute = tool.execute;
  const assertGatewayToolPolicy = createGatewayToolPolicyAssertion(tool, inputContext?.config);
  const refresh = captureAgentPluginRuntimeRefresh();
  const assertAgentPluginRuntimeCurrent =
    isCodeModeControlTool(tool) && tool.name === CODE_MODE_WAIT_TOOL_NAME
      ? refresh.assertActive
      : refresh.assertCurrent;
  if (!execute) {
    return tool;
  }
  const toolName = tool.name || "tool";
  const toolOwnerPluginId = getPluginToolMeta(tool)?.pluginId;
  const admitExecution = captureAgentToolExecutionBudget();
  const diagnosticIdentity = resolveToolDiagnosticIdentity(tool);
  const hookOptions: BeforeToolCallDiagnosticOptions = {
    ...options,
    emitDiagnostics: options.emitDiagnostics !== false,
  };
  const toolContentPolicy = resolveDiagnosticModelContentCapturePolicy(inputContext?.config);
  const wrappedTool: AnyAgentTool = {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate, ...executionArgs: unknown[]) => {
      const watchdogAttempt =
        inputContext?.watchdogAttempt ?? getGatewayToolCallerIdentity()?.watchdogAttempt;
      const ctx = watchdogAttempt ? { ...inputContext, watchdogAttempt } : inputContext;
      assertAgentPluginRuntimeCurrent();
      const prepareControl = readInternalExecutionControl(executionArgs.at(-1));
      if (prepareControl) {
        executionArgs.pop();
      }
      const toolCallOrdinal = ctx?.allocateToolOutcomeOrdinal?.(toolCallId);
      const preExecutionStartedAt = Date.now();
      const normalizedToolName = normalizeToolPolicyName(toolName || "tool");
      const trace =
        hookOptions.emitDiagnostics && ctx?.trace
          ? freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(ctx.trace))
          : undefined;
      const buildEventBase = (toolParams: unknown) => ({
        ...(ctx?.runId && { runId: ctx.runId }),
        ...(ctx?.sessionKey && { sessionKey: ctx.sessionKey }),
        ...(ctx?.sessionId && { sessionId: ctx.sessionId }),
        ...(ctx?.agentId && { agentId: ctx.agentId }),
        ...(trace && { trace }),
        toolName: normalizedToolName,
        ...diagnosticIdentity,
        ...(toolCallId && { toolCallId }),
        paramsSummary: summarizeToolParams(toolParams),
        mutatingAction: buildToolMutationState(normalizedToolName, toolParams).mutatingAction,
      });
      const recordPreExecutionError = (
        error: unknown,
        toolParams: unknown,
        errorCategory?: string,
      ) => {
        recordPreExecutionBlockedToolCall(toolCallId, ctx?.runId);
        if (!hookOptions.emitDiagnostics) {
          return;
        }
        emitTrustedDiagnosticEvent({
          type: "tool.execution.error",
          ...buildEventBase(toolParams),
          durationMs: Date.now() - preExecutionStartedAt,
          ...resolveToolErrorDiagnostic(error, signal, errorCategory),
        });
      };
      const recordPreExecutionDisposition = (
        toolParams: unknown,
        disposition: BeforeToolCallFailureDisposition,
        errorCategory: string,
        deniedReason?: HookBlockedReason,
      ) => {
        recordPreExecutionBlockedToolCall(toolCallId, ctx?.runId);
        if (!hookOptions.emitDiagnostics) {
          return;
        }
        const eventBase = buildEventBase(toolParams);
        if (disposition === "blocked") {
          const reason = deniedReason ?? "plugin-before-tool-call";
          emitTrustedDiagnosticEvent({
            type: "tool.execution.blocked",
            ...eventBase,
            deniedReason: reason,
            reason,
          });
          return;
        }
        emitTrustedDiagnosticEvent({
          type: "tool.execution.error",
          ...eventBase,
          durationMs: Date.now() - preExecutionStartedAt,
          errorCategory: disposition === "cancelled" ? "aborted" : errorCategory,
          terminalReason: disposition,
        });
      };
      const blockToolCall = async (blockedCall: {
        reason: string;
        deniedReason: HookBlockedReason;
        toolParams: unknown;
        genericDecision?: true;
      }) => {
        if (blockedCall.genericDecision) {
          recordGenericToolActionDecision(tool, toolCallId, "denied");
        }
        const eventBase = buildEventBase(blockedCall.toolParams);
        if (hookOptions.emitDiagnostics) {
          emitTrustedDiagnosticEvent({
            type: "tool.execution.blocked",
            ...eventBase,
            reason: blockedCall.reason,
            deniedReason: blockedCall.deniedReason,
          });
          emitToolBlockedSecurityEvent({
            ctx,
            deniedReason: blockedCall.deniedReason,
            toolIdentity: diagnosticIdentity,
            toolName: normalizedToolName,
            trace,
            paramsSummary: eventBase.paramsSummary,
          });
        }
        const blockedResult = buildBlockedToolResult({
          reason: blockedCall.reason,
          deniedReason: blockedCall.deniedReason,
          toolCallId,
          runId: ctx?.runId,
        });
        observeToolOutcome({ ctx, toolName: normalizedToolName, toolCallOrdinal });
        return blockedResult;
      };
      let preparedParams: unknown;
      try {
        preparedParams = await prepareBeforeToolCallExecutionParams({
          tool,
          params,
          toolCallId,
          ctx,
          signal,
        });
      } catch (error) {
        recordPreExecutionError(error, params, "tool_preparation");
        throw tagBeforeToolCallFailure(error, signal, "tool_preparation");
      }
      const hookParams = normalizeCodeModeExecBeforeHookParams({ tool, params: preparedParams });
      const hookMetadata = getCodeModeExecBeforeHookMetadata({ tool, params: preparedParams });
      const attempt = ctx ? prepareToolAttempt(ctx, normalizedToolName, toolCallId) : undefined;
      let outcome: HookOutcome;
      try {
        outcome = ctx?.admitToolCall
          ? await ctx.admitToolCall({
              toolName: normalizedToolName,
              params: hookParams,
              toolCallId,
              attemptId: attempt?.attemptId,
              signal,
            })
          : await runBeforeToolCallHook({
              toolName,
              params: hookParams,
              ...hookMetadata,
              toolCallId,
              attemptId: attempt?.attemptId,
              ctx: ctx
                ? { ...ctx, toolOwnerPluginId }
                : toolOwnerPluginId
                  ? { toolOwnerPluginId }
                  : undefined,
              signal,
              approvalMode: hookOptions.approvalMode,
            });
      } catch (error) {
        recordPreExecutionError(error, hookParams, "before_tool_call");
        throw tagBeforeToolCallFailure(error, signal, "before_tool_call");
      }
      if (outcome.blocked) {
        if (outcome.kind !== "veto") {
          recordPreExecutionDisposition(
            outcome.params ?? hookParams,
            outcome.disposition,
            outcome.deniedReason === "plugin-approval" ? "plugin_approval" : "before_tool_call",
            outcome.deniedReason,
          );
          throw new BeforeToolCallFailureError(outcome.reason, outcome.disposition);
        }
        return await blockToolCall({
          reason: outcome.reason,
          deniedReason: outcome.deniedReason ?? "plugin-before-tool-call",
          toolParams: outcome.params ?? hookParams,
          genericDecision: outcome.genericDecision,
        });
      }
      let executeParams: unknown;
      try {
        signal?.throwIfAborted();
        executeParams = finalizeBeforeToolCallExecutionParams({
          tool,
          preparedParams,
          hookParams,
          adjustedParams: outcome.params,
          finalizerMode: "wrapped",
        });
        await validateToolExecutionParams(toolCallId, executeParams);
      } catch (error) {
        recordPreExecutionError(error, outcome.params ?? hookParams, "tool_preparation");
        throw tagBeforeToolCallFailure(error, signal, "tool_preparation");
      }
      let onImplementationStart: (() => void) | undefined;
      if (prepareControl) {
        const decision = await prepareControl.pause(executeParams, {
          input: hookParams,
          output: outcome.params,
        });
        if (!decision.launch) {
          recordGenericToolActionDecision(tool, toolCallId, "suppressed");
          return INTERNAL_DISPOSED_RESULT;
        }
        onImplementationStart = decision.start;
      }
      const eventBase = buildEventBase(executeParams);
      const recordProgress = captureDiagnosticToolProgress(eventBase);
      let liveness: ReturnType<typeof startToolExecutionLiveness> | undefined;
      let skillUse: ReturnType<typeof createToolSkillUseRecorder> | undefined;
      const startedAt = Date.now();
      try {
        let result: Awaited<ReturnType<ForwardedToolExecution>>;
        try {
          const reportUpdate: typeof onUpdate =
            onUpdate && watchdogAttempt
              ? (update) => {
                  if (liveness && !signal?.aborted) {
                    watchdogAttempt.progressTool(eventBase.toolCallId ?? eventBase.toolName, [
                      eventBase.toolName,
                    ]);
                  }
                  onUpdate(update);
                }
              : onUpdate;
          const args = [toolCallId, executeParams, signal, reportUpdate, ...executionArgs];
          const invoke = () =>
            runWithBoundAgentToolSourceExecutionScope(tool, () => {
              signal?.throwIfAborted();
              assertAgentPluginRuntimeCurrent();
              try {
                outcome.assertAdmissionCurrent?.();
              } catch (error) {
                recordPreExecutionBlockedToolCall(toolCallId, ctx?.runId);
                markToolDecisionRecorded();
                recordGenericToolActionDecision(tool, toolCallId, "suppressed");
                const failure = tagBeforeToolCallFailure(error, signal, "before_tool_call");
                registerTrustedToolNoStartError(failure);
                throw failure;
              }
              assertGatewayToolPolicy(executeParams);
              admitExecution?.();
              onImplementationStart?.();
              recordToolExecutionStarted(toolCallId, ctx?.runId);
              liveness = startToolExecutionLiveness(
                eventBase,
                hookOptions.emitDiagnostics,
                signal,
                ctx?.watchdogAttempt,
              );
              recordAdjustedParamsForToolCall(toolCallId, executeParams, ctx?.runId);
              const skillUseScope = createToolSkillUseRecorder(
                (match) =>
                  recordSkillUsed({ ctx, match, toolName: normalizedToolName, toolCallId }),
                (filePath) => findSkillReadMatch(filePath, ctx),
              );
              skillUse = skillUseScope;
              return liveness.run(() => {
                const executionStartedAt = Date.now();
                const parentDeadlineAtMs = ctx?.getRunAbortDeadlineAtMs?.();
                const timeoutMs = tool.getExecutionTimeoutMs?.(executeParams, {
                  parentTimeoutMs:
                    parentDeadlineAtMs === undefined
                      ? DEFAULT_AGENT_TIMEOUT_MS
                      : Math.max(0, parentDeadlineAtMs - executionStartedAt),
                });
                if (timeoutMs !== undefined) {
                  recordDiagnosticToolExecutionDeadline(executionStartedAt + timeoutMs);
                }
                return skillUseScope.run(() => {
                  attempt?.start();
                  const run = () => (execute as ForwardedToolExecution)(...args);
                  return trace && diagnosticIdentity.toolSource === "mcp"
                    ? runWithDiagnosticTraceContext(trace, run)
                    : run();
                });
              });
            });
          const finishIdentityEdit =
            ctx?.trigger === "user" &&
            eventBase.mutatingAction &&
            targetsIdentityFile(ctx, normalizedToolName, executeParams)
              ? await prepareIdentityEdit(ctx, signal)
              : undefined;
          result = outcome.ownerDecision
            ? await invoke()
            : await runWithGenericToolActionDecision(tool, toolCallId, invoke);
          if (finishIdentityEdit) {
            const notice = await finishIdentityEdit();
            if (notice) {
              result.content.push({ type: "text", text: notice });
            }
          }
        } catch (error) {
          throw hookOptions.protectNetworkErrors !== false &&
            tool.resultContentSource === "network" &&
            getBeforeToolCallFailureDisposition(error) === undefined
            ? protectNetworkToolExecutionError(error, "Tool execution failed.", signal)
            : error;
        }
        const durationMs = Date.now() - startedAt;
        const preparedTerminalPresentation = prepareToolTerminalPresentation({
          ctx,
          tool,
          toolParams: executeParams,
          toolCallId,
          toolCallOrdinal,
        });
        observeToolOutcome({
          ctx,
          toolName: normalizedToolName,
          resultContentSource:
            getInternalToolResultContentSource(result) ?? tool.resultContentSource,
          toolCallOrdinal,
          terminalPresentation: preparedTerminalPresentation?.project?.(result),
          completed: { params: executeParams, result },
        });
        if (!signal?.aborted) {
          rememberPendingTerminalPresentation(preparedTerminalPresentation, ctx?.runId, toolCallId);
        }
        const terminalDiagnostic = resolveToolResultTerminalDiagnostic(result, durationMs);
        attempt?.finishResult(terminalDiagnostic, result, signal);
        if (terminalDiagnostic.type === "tool.execution.completed" && !signal?.aborted) {
          recordProgress?.();
        }
        const skillMatch = findSkillUsageMatch({
          toolName: normalizedToolName,
          toolParams: executeParams,
          ctx,
        });
        if (skillMatch && terminalDiagnostic.type === "tool.execution.completed") {
          recordSkillUsed({
            ctx,
            match: skillMatch,
            toolName: normalizedToolName,
            toolCallId,
            result: signal?.aborted ? undefined : result,
          });
        }
        if (hookOptions.emitDiagnostics) {
          emitTrustedDiagnosticEventWithPrivateData(
            {
              ...eventBase,
              ...terminalDiagnostic,
            },
            buildToolContentPrivateData(toolContentPolicy, {
              input: executeParams,
              output: result,
              includeOutput: true,
            }),
          );
        }
        return result;
      } catch (err) {
        const errorDiagnostic = resolveToolErrorDiagnostic(err, signal);
        attempt?.finishError(errorDiagnostic.terminalReason, err);
        if (hookOptions.emitDiagnostics) {
          emitTrustedDiagnosticEventWithPrivateData(
            {
              type: "tool.execution.error",
              ...eventBase,
              durationMs: Date.now() - startedAt,
              ...errorDiagnostic,
            },
            buildToolContentPrivateData(toolContentPolicy, {
              input: executeParams,
              includeOutput: false,
            }),
          );
        }
        observeToolOutcome({
          ctx,
          toolName: normalizedToolName,
          resultContentSource:
            isTrustedToolExecutionPreflightError(err) || (signal?.aborted && err === signal.reason)
              ? undefined
              : tool.resultContentSource,
          toolCallOrdinal,
        });
        throw err;
      } finally {
        skillUse?.close();
        liveness?.close();
        liveness = undefined;
      }
    },
  };
  const executeWithHooks = wrappedTool.execute;
  const prepareExecution = createInternalExecutionPreparer(async (params, control) => {
    recordToolExecutionTracked(params.toolCallId, inputContext?.runId);
    try {
      return (await Reflect.apply(executeWithHooks, wrappedTool, [
        params.toolCallId,
        params.args,
        params.signal,
        params.onUpdate,
        ...(params.executionArgs ?? []),
        control,
      ])) as Awaited<ReturnType<AnyAgentTool["execute"]>>;
    } finally {
      clearTrackedToolExecution(params.toolCallId, inputContext?.runId);
    }
  });
  attachInternalToolExecutionPreparer(wrappedTool, prepareExecution);
  wrappedTool.execute = async (
    toolCallId,
    params,
    signal,
    onUpdate,
    ...executionArgs: unknown[]
  ) => {
    const prepared = await prepareExecution({
      toolCallId,
      args: params,
      signal,
      onUpdate,
      executionArgs,
    });
    try {
      if (prepared.kind === "immediate") {
        if (prepared.outcome.kind === "error") {
          throw prepared.outcome.error;
        }
        return prepared.outcome.result;
      }
      return await prepared.execute();
    } finally {
      prepared.dispose();
    }
  };
  copyBeforeToolCallWrapperMetadata(tool, wrappedTool);
  bindBeforeToolCallMetadata(
    wrappedTool,
    { options: hookOptions, sourceTool: tool, hookContext: inputContext },
    metadataScope,
  );
  return wrappedTool;
}

export function rewrapToolWithBeforeToolCallHook(
  tool: AnyAgentTool,
  ctx?: HookContext,
  options: Partial<BeforeToolCallDiagnosticOptions> = {},
  metadataScope?: BeforeToolCallMetadataScope,
): AnyAgentTool {
  const sourceScope = getBeforeToolCallMetadataScope(tool);
  if (sourceScope && !sourceScope.entries) {
    return tool;
  }
  if (readToolExecutionRefusal(tool.execute)?.pureGate === true) {
    rebindHeldParticipationTool(tool, (source) =>
      rewrapToolWithBeforeToolCallHook(source, ctx, options, metadataScope),
    );
    return tool;
  }
  const scope = metadataScope ?? sourceScope;
  const preservedContext = getBeforeToolCallHookContext(tool);
  let preparerOwner: object = tool;
  let preparer = getInternalToolExecutionPreparer(preparerOwner);
  while (!preparer) {
    const instance = getPluginValueInstance(preparerOwner);
    const original = instance && getPluginOriginalValue(preparerOwner, instance);
    if (!original || original === preparerOwner) {
      break;
    }
    preparerOwner = original;
    preparer = getInternalToolExecutionPreparer(preparerOwner);
  }
  const sourceTool = preparer ? (getBeforeToolCallSourceTool(tool) ?? tool) : tool;
  const preservedOptions = getBeforeToolCallDiagnosticOptions(tool);
  const wrapperOptions = { ...preservedOptions, ...options };
  if (sourceTool === tool) {
    return wrapToolWithBeforeToolCallHook(tool, ctx ?? preservedContext, wrapperOptions, scope);
  }
  const rewrapSource: AnyAgentTool = {
    ...tool,
    execute: sourceTool.execute,
  };
  clearBeforeToolCallWrappedMarker(rewrapSource);
  copyBeforeToolCallWrapperMetadata(tool, rewrapSource);
  copyAgentToolSourceExecutionGuard(sourceTool, rewrapSource);
  copyAgentToolSourceExecutionGuard(tool, rewrapSource);
  let rebuilt = wrapToolWithBeforeToolCallHook(
    rewrapSource,
    ctx ?? preservedContext,
    wrapperOptions,
    scope,
  );
  for (const wrapExecution of getBeforeToolCallExecutionWrappers(tool)) {
    rebuilt = wrapExecution(rebuilt);
  }
  return rebuilt;
}

function recordPreExecutionBlockedToolCall(toolCallId?: string, runId?: string): void {
  if (!toolCallId) {
    return;
  }
  preExecutionBlockedToolCallIds.add(buildAdjustedParamsKey({ runId, toolCallId }));
  pruneTrackedToolCallIds(preExecutionBlockedToolCallIds);
}

function pruneTrackedToolCallIds(ids: Set<string>): void {
  while (ids.size > MAX_TRACKED_TOOL_CALL_IDS) {
    const oldest = ids.values().next().value;
    if (!oldest) {
      break;
    }
    ids.delete(oldest);
  }
}
