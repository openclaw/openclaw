/**
 * Ordered before_tool_call policy chain.
 *
 * Ordering is behavior: loop admission, owner probes,
 * trusted policies, approvals, normal hooks, and final owner approval must
 * remain in this sequence.
 */
import { isDeepStrictEqual } from "node:util";
import { freezeDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { buildAgentHookContextExecRequestFields } from "../plugins/hook-agent-context.js";
import { cloneHookIsolationValue } from "../plugins/hook-isolation.js";
import { getGlobalHookRunnerRegistry } from "../plugins/hook-runner-global-state.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { deriveToolParams } from "../plugins/host-tool-param-parsers.js";
import {
  getTrustedToolPolicyDiagnosticEntries,
  hasTrustedToolPolicies,
  runTrustedToolPolicies,
} from "../plugins/trusted-tool-policy.js";
import type {
  PluginApprovalResolution,
  PluginHookBeforeToolCallResult,
  PluginHookToolInputKind,
  PluginHookToolKind,
} from "../plugins/types.js";
import { isPlainObject } from "../utils.js";
import {
  mergeParamsWithApprovalOverrides,
  resolveBeforeToolCallApprovalOutcome,
} from "./agent-tools.before-tool-call.approval.js";
import {
  beforeToolCallLog as log,
  resolveToolErrorDiagnostic,
  unwrapErrorCause,
} from "./agent-tools.before-tool-call.diagnostics.js";
import type {
  BeforeToolCallPolicyDiagnosticState,
  HookContext,
  HookOutcome,
} from "./agent-tools.before-tool-call.types.js";
import { hasMixedCliInput } from "./cli-runner/input-attribution.js";
import {
  getCodeModeExecBeforeHookMetadataForToolKind,
  reconcileCodeModeExecBeforeHookParams,
} from "./code-mode-control-tools.js";
import type { OperationalRunInstanceRef } from "./operational-run-instance.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

const BEFORE_TOOL_CALL_HOOK_FAILURE_REASON =
  "Tool call blocked because before_tool_call hook failed";

/** Keep receipt routing private without widening observable hook outcomes. */
function markPrivateDecision(
  outcome: HookOutcome,
  marker: "genericDecision" | "ownerDecision",
): void {
  Object.defineProperty(outcome, marker, { value: true });
}

export function getBeforeToolCallPolicyDiagnosticState(): BeforeToolCallPolicyDiagnosticState {
  const policyRegistry = getGlobalHookRunnerRegistry() ?? undefined;
  return {
    hasBeforeToolCallHook: getGlobalHookRunner()?.hasHooks("before_tool_call") === true,
    trustedToolPolicies: getTrustedToolPolicyDiagnosticEntries(policyRegistry),
  };
}

export function hasBeforeToolCallPolicy(): boolean {
  return (
    getGlobalHookRunner()?.hasHooks("before_tool_call") === true ||
    hasTrustedToolPolicies(getGlobalHookRunnerRegistry() ?? undefined)
  );
}

export function runBeforeToolCallHook(args: {
  toolName: string;
  params: unknown;
  toolKind?: PluginHookToolKind;
  toolInputKind?: PluginHookToolInputKind;
  toolCallId?: string;
  attemptId?: string;
  ctx?: HookContext;
  signal?: AbortSignal;
  approvalMode?: "request" | "report" | "deny" | "defer";
  /** Operator approval a configured MCP server's approval mode asks after the hooks. */
  configuredMcpApproval?: NonNullable<PluginHookBeforeToolCallResult["requireApproval"]>;
}): Promise<HookOutcome> {
  return runBeforeToolCallHookForRun(args);
}

export async function runBeforeToolCallHookForRun(
  args: Parameters<typeof runBeforeToolCallHook>[0],
  nativeRun?: OperationalRunInstanceRef,
): Promise<HookOutcome> {
  const toolName = normalizeToolPolicyName(args.toolName || "tool");
  const params = args.params;
  // Final owner approval: hooks may still block or rewrite the call first, and a call
  // a plugin approval already put in front of the operator is not asked again.
  const finishWithConfiguredMcpApproval = async (outcome: HookOutcome): Promise<HookOutcome> => {
    if (
      !args.configuredMcpApproval ||
      outcome.blocked ||
      outcome.approvalResolution ||
      outcome.deferredApproval
    ) {
      return outcome;
    }
    const approvalOutcome = await resolveBeforeToolCallApprovalOutcome({
      result: { requireApproval: args.configuredMcpApproval },
      approvalMode: args.approvalMode,
      toolName,
      ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
      ...(args.ctx ? { ctx: args.ctx } : {}),
      signal: args.signal,
      baseParams: outcome.params,
    });
    if (!approvalOutcome || approvalOutcome.blocked || approvalOutcome.deferredApproval) {
      return approvalOutcome ?? outcome;
    }
    markPrivateDecision(approvalOutcome, "ownerDecision");
    return approvalOutcome;
  };
  if (args.ctx?.awaitSessionDiffBaseline) {
    await args.ctx.awaitSessionDiffBaseline();
    args.signal?.throwIfAborted();
  }
  try {
    const hookRunner = getGlobalHookRunner();
    const hasBeforeToolCallHooks = hookRunner?.hasHooks("before_tool_call") === true;
    const policyRegistry = getGlobalHookRunnerRegistry() ?? undefined;
    const shouldRunTrustedPolicies = hasTrustedToolPolicies(policyRegistry);
    const normalizedParams = isPlainObject(params) ? params : {};
    if (!shouldRunTrustedPolicies && !hasBeforeToolCallHooks) {
      return await finishWithConfiguredMcpApproval({ blocked: false, params });
    }
    const deriveOptions =
      args.ctx?.cwd || args.ctx?.sandbox
        ? {
            ...(args.ctx.cwd ? { cwd: args.ctx.cwd } : {}),
            ...(args.ctx.sandbox ? { sandbox: args.ctx.sandbox } : {}),
            ...(args.signal ? { signal: args.signal } : {}),
          }
        : undefined;
    const derivedToolParams = await deriveToolParams(toolName, normalizedParams, deriveOptions);
    const deriveToolEventParams = async (candidateParams: Record<string, unknown>) => {
      const derived = await deriveToolParams(toolName, candidateParams, deriveOptions);
      return derived.derivedPaths ? { derivedPaths: derived.derivedPaths } : {};
    };
    const toolIdentity = {
      ...(args.toolKind && { toolKind: args.toolKind }),
      ...(args.toolInputKind && { toolInputKind: args.toolInputKind }),
    };
    const buildToolContext = (identity: typeof toolIdentity) => ({
      toolName,
      ...identity,
      ...(args.ctx?.agentId && { agentId: args.ctx.agentId }),
      ...(args.ctx?.sessionKey && { sessionKey: args.ctx.sessionKey }),
      ...(args.ctx?.sessionId && { sessionId: args.ctx.sessionId }),
      ...(args.ctx?.runId && { runId: args.ctx.runId }),
      ...(args.signal ? { abortSignal: args.signal } : {}),
      ...(args.ctx?.trace && { trace: freezeDiagnosticTraceContext(args.ctx.trace) }),
      ...(args.toolCallId && { toolCallId: args.toolCallId }),
      ...(args.ctx?.channelId && { channelId: args.ctx.channelId }),
      ...(args.ctx?.requester ? { requester: args.ctx.requester } : {}),
      ...(args.ctx?.trigger && { trigger: args.ctx.trigger }),
      ...buildAgentHookContextExecRequestFields(),
    });
    const toolContext = buildToolContext(toolIdentity);
    // Policies form a mutation chain. Reconcile each decision against the prior
    // alias pair so an explicit blank rewrite remains fail-closed.
    let trustedPolicyParams = normalizedParams;
    const trustedPolicyResult = shouldRunTrustedPolicies
      ? await runTrustedToolPolicies(
          {
            toolName,
            params: normalizedParams,
            ...toolIdentity,
            ...(args.ctx?.runId && { runId: args.ctx.runId }),
            ...(args.toolCallId && { toolCallId: args.toolCallId }),
            ...(derivedToolParams.derivedPaths
              ? { derivedPaths: derivedToolParams.derivedPaths }
              : {}),
          },
          toolContext,
          {
            ...(policyRegistry ? { registry: policyRegistry } : {}),
            ...(args.ctx?.config ? { config: args.ctx.config } : {}),
            deriveEvent: deriveToolEventParams,
            normalizeEvent(eventValue) {
              const normalizedEventParams = reconcileCodeModeExecBeforeHookParams({
                owner: { toolKind: eventValue.toolKind },
                originalParams: trustedPolicyParams,
                hookParams: trustedPolicyParams,
                adjustedParams: eventValue.params,
              });
              if (!isPlainObject(normalizedEventParams)) {
                return undefined;
              }
              trustedPolicyParams = normalizedEventParams;
              const normalizedEventIdentity = getCodeModeExecBeforeHookMetadataForToolKind({
                toolKind: eventValue.toolKind,
                params: normalizedEventParams,
              });
              return {
                params: normalizedEventParams,
                ...(normalizedEventIdentity
                  ? { event: normalizedEventIdentity, ctx: normalizedEventIdentity }
                  : {}),
              };
            },
          },
        )
      : undefined;
    if (trustedPolicyResult?.block) {
      const outcome: HookOutcome = {
        blocked: true,
        kind: "veto",
        deniedReason: "plugin-before-tool-call",
        reason: trustedPolicyResult.blockReason || "Tool call blocked by trusted plugin policy",
        params,
      };
      markPrivateDecision(outcome, "genericDecision");
      return outcome;
    }
    let trustedApprovalParams: unknown;
    let trustedApprovalResolution: PluginApprovalResolution | undefined;
    let trustedApprovalGranted = false;
    if (trustedPolicyResult?.requireApproval) {
      const approvalOutcome = await resolveBeforeToolCallApprovalOutcome({
        result: trustedPolicyResult,
        approvalMode: args.approvalMode,
        toolName,
        ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
        ...(args.ctx ? { ctx: args.ctx } : {}),
        signal: args.signal,
        baseParams: params,
      });
      if (approvalOutcome) {
        if (approvalOutcome.blocked) {
          return approvalOutcome;
        }
        if (approvalOutcome.deferredApproval) {
          return approvalOutcome;
        }
        trustedApprovalParams = approvalOutcome.params;
        trustedApprovalResolution = approvalOutcome.approvalResolution;
        trustedApprovalGranted = true;
      }
    }
    const policyAdjustedParams = trustedApprovalParams ?? trustedPolicyResult?.params ?? params;
    const trustedApprovalBoundary = trustedApprovalGranted;
    const policyAdjustedToolIdentity =
      getCodeModeExecBeforeHookMetadataForToolKind({
        toolKind: args.toolKind,
        params: policyAdjustedParams,
      }) ?? toolIdentity;
    const policyAdjustedToolContext = buildToolContext(policyAdjustedToolIdentity);
    const policyAdjustedDerivedToolParams =
      trustedPolicyResult?.params && isPlainObject(policyAdjustedParams)
        ? await deriveToolParams(toolName, policyAdjustedParams, deriveOptions)
        : derivedToolParams;
    const approvedParamsSnapshot =
      trustedApprovalBoundary && hasBeforeToolCallHooks
        ? cloneHookIsolationValue("before_tool_call", policyAdjustedParams)
        : undefined;
    let finalParams = approvedParamsSnapshot ?? policyAdjustedParams;
    let finalApprovalResolution = trustedApprovalResolution;
    let ownerDecisionMarked = false;
    if (hasBeforeToolCallHooks) {
      const hookParamsValue = trustedApprovalBoundary
        ? cloneHookIsolationValue("before_tool_call", approvedParamsSnapshot)
        : policyAdjustedParams;
      const hookEventParams = isPlainObject(hookParamsValue) ? hookParamsValue : {};
      const callerIdentity = getGatewayToolCallerIdentity();
      // Native tool calls and the Gateway caller carry the admitted run object.
      // Its submitted input, not the hook's correlation ID, determines authorship.
      const run = nativeRun ?? callerIdentity?.operationalRunInstance;
      if (policyAdjustedToolContext.requester?.senderIsOwner && hasMixedCliInput(run)) {
        const { senderIsOwner: _opener, ...requester } = policyAdjustedToolContext.requester;
        policyAdjustedToolContext.requester = requester;
      }
      const receipt =
        callerIdentity?.executionIdentityToken && callerIdentity.receiptAuthority
          ? {
              token: callerIdentity.executionIdentityToken,
              assertAuthority: callerIdentity.receiptAuthority,
              markOwnerDecision: () => {
                ownerDecisionMarked = true;
              },
            }
          : undefined;
      const hookResult = await hookRunner.runBeforeToolCall(
        {
          toolName,
          params: hookEventParams,
          ...policyAdjustedToolIdentity,
          ...(args.ctx?.runId && { runId: args.ctx.runId }),
          ...(args.toolCallId && { toolCallId: args.toolCallId }),
          ...(args.attemptId && { attemptId: args.attemptId }),
          ...(policyAdjustedDerivedToolParams.derivedPaths
            ? { derivedPaths: policyAdjustedDerivedToolParams.derivedPaths }
            : {}),
        },
        policyAdjustedToolContext,
        receipt,
      );

      if (hookResult?.block) {
        return {
          blocked: true,
          kind: "veto",
          deniedReason: "plugin-before-tool-call",
          reason: hookResult.blockReason || "Tool call blocked by plugin hook",
          params: policyAdjustedParams,
        };
      }

      const rawHookCandidateParams =
        hookResult?.params === undefined
          ? isPlainObject(hookParamsValue)
            ? hookEventParams
            : approvedParamsSnapshot
          : mergeParamsWithApprovalOverrides(hookEventParams, hookResult.params);
      const hookCandidateParams =
        hookResult?.params === undefined
          ? rawHookCandidateParams
          : reconcileCodeModeExecBeforeHookParams({
              owner: { toolKind: args.toolKind },
              originalParams: hookEventParams,
              hookParams: hookEventParams,
              adjustedParams: rawHookCandidateParams,
            });
      if (hookResult?.requireApproval) {
        const approvalOutcome = await resolveBeforeToolCallApprovalOutcome({
          result: trustedApprovalBoundary ? { ...hookResult, params: undefined } : hookResult,
          approvalMode: args.approvalMode,
          toolName,
          ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
          ...(args.ctx ? { ctx: args.ctx } : {}),
          signal: args.signal,
          baseParams: trustedApprovalBoundary ? hookCandidateParams : policyAdjustedParams,
        });
        if (approvalOutcome) {
          if (approvalOutcome.blocked) {
            return approvalOutcome;
          }
          if (approvalOutcome.deferredApproval) {
            return approvalOutcome;
          }
          finalParams = approvalOutcome.params;
          finalApprovalResolution = approvalOutcome.approvalResolution ?? finalApprovalResolution;
        }
      } else if (
        trustedApprovalBoundary &&
        !isDeepStrictEqual(approvedParamsSnapshot, hookCandidateParams)
      ) {
        return {
          blocked: true,
          kind: "failure",
          disposition: "blocked",
          deniedReason: "plugin-approval",
          reason: "Tool call parameters changed after trusted approval",
          params: approvedParamsSnapshot,
        };
      }

      if (!trustedApprovalBoundary && hookResult?.params) {
        finalParams = reconcileCodeModeExecBeforeHookParams({
          owner: { toolKind: args.toolKind },
          originalParams: policyAdjustedParams,
          hookParams: policyAdjustedParams,
          adjustedParams: mergeParamsWithApprovalOverrides(finalParams, hookResult.params),
        });
      }
    }
    const allowed: HookOutcome = {
      blocked: false as const,
      params: finalParams,
    };
    if (ownerDecisionMarked || finalApprovalResolution) {
      markPrivateDecision(allowed, "ownerDecision");
    }
    if (finalApprovalResolution) {
      allowed.approvalResolution = finalApprovalResolution;
    }
    return await finishWithConfiguredMcpApproval(allowed);
  } catch (err) {
    const toolCallId = args.toolCallId ? ` toolCallId=${args.toolCallId}` : "";
    const cause = unwrapErrorCause(err);
    log.error(`before_tool_call hook failed: tool=${toolName}${toolCallId} error=${String(cause)}`);
    return {
      blocked: true,
      kind: "failure",
      deniedReason: "plugin-before-tool-call",
      disposition: resolveToolErrorDiagnostic(cause, args.signal).terminalReason,
      reason: BEFORE_TOOL_CALL_HOOK_FAILURE_REASON,
      params,
    };
  }
}
