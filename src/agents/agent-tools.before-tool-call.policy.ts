import { isDeepStrictEqual } from "node:util";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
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
  PluginHookToolInputKind,
  PluginHookToolKind,
} from "../plugins/types.js";
import { isPlainObject } from "../utils.js";
import { getToolDescriptionLookup, getToolInputContract } from "./agent-tool-metadata.js";
import {
  attachOrdinaryApproval,
  cancelPendingToolApproval,
  mergeParamsWithApprovalOverrides,
  readNativeApprovalPreflight,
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
import type { AnyAgentTool } from "./agent-tools.types.js";
import { hasMixedCliInput } from "./cli-runner/input-attribution.js";
import {
  getCodeModeExecBeforeHookMetadataForToolKind,
  reconcileCodeModeExecBeforeHookParams,
} from "./code-mode-control-tools.js";
import type { OperationalRunInstanceRef } from "./operational-run-instance.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { TOOL_CALL_RAW_TOOL_NAME, TOOL_DESCRIBE_RAW_TOOL_NAME } from "./tool-search-protocol.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

const BEFORE_TOOL_CALL_HOOK_FAILURE_REASON =
  "Tool call blocked because before_tool_call hook failed";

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
  sourceTool?: AnyAgentTool;
  toolKind?: PluginHookToolKind;
  toolInputKind?: PluginHookToolInputKind;
  toolCallId?: string;
  attemptId?: string;
  ctx?: HookContext;
  signal?: AbortSignal;
  /** Decision-only callers cannot apply replacement arguments. */
  requiresUnchangedParams?: boolean;
  approvalMode?: "request" | "report" | "deny" | "defer";
}): Promise<HookOutcome> {
  return runBeforeToolCallHookForRun(args);
}

export async function runBeforeToolCallHookForRun(
  args: Parameters<typeof runBeforeToolCallHook>[0],
  nativeRun?: OperationalRunInstanceRef,
): Promise<HookOutcome> {
  const toolName = normalizeToolPolicyName(args.toolName || "tool");
  const params = args.params;
  if (args.ctx?.awaitSessionDiffBaseline) {
    await args.ctx.awaitSessionDiffBaseline();
    args.signal?.throwIfAborted();
  }
  try {
    const hookRunner = getGlobalHookRunner();
    const hasBeforeToolCallHooks = hookRunner?.hasHooks("before_tool_call") === true;
    const policyRegistry = getGlobalHookRunnerRegistry() ?? undefined;
    const shouldRunTrustedPolicies = hasTrustedToolPolicies(policyRegistry);
    const nativeRefusal = readNativeApprovalPreflight(args);
    const fixedInput = args.requiresUnchangedParams
      ? { snapshot: cloneHookIsolationValue("before_tool_call", params) }
      : undefined;
    const normalizedParams = isPlainObject(params) ? params : {};
    if (!shouldRunTrustedPolicies && !hasBeforeToolCallHooks) {
      return { blocked: false, params };
    }
    const deriveOptions =
      args.ctx?.cwd || args.ctx?.sandbox
        ? {
            ...(args.ctx.cwd ? { cwd: args.ctx.cwd } : {}),
            ...(args.ctx.remoteCwd ? { remoteCwd: true } : {}),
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
    const evaluateTrustedPolicies = async (
      candidateParams: Record<string, unknown>,
      candidateIdentity: typeof toolIdentity,
      candidateDerivedPaths?: readonly string[],
      preserveInvalidAliases = false,
    ) => {
      // Policies form a mutation chain. Reconcile each decision against the prior
      // alias pair so an explicit blank rewrite remains fail-closed.
      let policyChainParams = candidateParams;
      return await runTrustedToolPolicies(
        {
          toolName,
          params: candidateParams,
          ...candidateIdentity,
          ...(args.ctx?.runId && { runId: args.ctx.runId }),
          ...(args.toolCallId && { toolCallId: args.toolCallId }),
          ...(candidateDerivedPaths ? { derivedPaths: candidateDerivedPaths } : {}),
        },
        buildToolContext(candidateIdentity),
        {
          ...(policyRegistry ? { registry: policyRegistry } : {}),
          ...(args.ctx?.config ? { config: args.ctx.config } : {}),
          deriveEvent: deriveToolEventParams,
          normalizeEvent(eventValue) {
            // A second policy pass must not revive aliases explicitly cleared by a hook.
            // Preserve the invalid input for the tool validator while still honoring vetoes.
            if (preserveInvalidAliases) {
              return { params: candidateParams };
            }
            const normalizedEventParams = reconcileCodeModeExecBeforeHookParams({
              owner: { toolKind: eventValue.toolKind },
              originalParams: policyChainParams,
              hookParams: policyChainParams,
              adjustedParams: eventValue.params,
            });
            if (!isPlainObject(normalizedEventParams)) {
              return undefined;
            }
            policyChainParams = normalizedEventParams;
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
      );
    };
    const trustedPolicyResult = shouldRunTrustedPolicies
      ? await evaluateTrustedPolicies(
          normalizedParams,
          toolIdentity,
          derivedToolParams.derivedPaths,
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
        fixedInput,
        nativeRefusal,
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
      const toolDescriptionLookup =
        toolName === TOOL_DESCRIBE_RAW_TOOL_NAME &&
        args.sourceTool &&
        typeof hookEventParams.id === "string"
          ? getToolDescriptionLookup(args.sourceTool, hookEventParams.id)
          : undefined;
      const toolInputContract =
        toolName === TOOL_CALL_RAW_TOOL_NAME &&
        args.sourceTool &&
        typeof hookEventParams.id === "string" &&
        !Object.hasOwn(hookEventParams, "toolId") &&
        !Object.hasOwn(hookEventParams, "name")
          ? getToolInputContract(args.sourceTool, hookEventParams.id)
          : undefined;
      const hookResult = await hookRunner.runBeforeToolCall(
        {
          toolName,
          params: hookEventParams,
          ...(toolDescriptionLookup && { toolDescriptionLookup }),
          ...(toolInputContract && { toolInputContract }),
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
      if (
        !hookResult?.requireApproval &&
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

      let postHookCandidateParams =
        !trustedApprovalBoundary && hookResult?.params
          ? reconcileCodeModeExecBeforeHookParams({
              owner: { toolKind: args.toolKind },
              originalParams: policyAdjustedParams,
              hookParams: policyAdjustedParams,
              adjustedParams: mergeParamsWithApprovalOverrides(finalParams, hookResult.params),
            })
          : hookCandidateParams;
      const hookMutatedParams =
        hookResult?.params !== undefined &&
        !isDeepStrictEqual(
          trustedApprovalBoundary ? approvedParamsSnapshot : policyAdjustedParams,
          postHookCandidateParams,
        );
      const evaluatePostHookCandidate = async (
        candidate: unknown,
        ordinaryInput?: { snapshot: unknown },
      ): Promise<HookOutcome> => {
        const reEvalNormalizedParams = isPlainObject(candidate) ? candidate : {};
        const reEvalToolIdentity =
          getCodeModeExecBeforeHookMetadataForToolKind({
            toolKind: args.toolKind,
            params: reEvalNormalizedParams,
          }) ?? policyAdjustedToolIdentity;
        const reEvalDerivedToolParams = await deriveToolParams(
          toolName,
          reEvalNormalizedParams,
          deriveOptions,
        );
        const postHookTrustedPolicyResult = await evaluateTrustedPolicies(
          reEvalNormalizedParams,
          reEvalToolIdentity,
          reEvalDerivedToolParams.derivedPaths,
          args.toolKind === "code_mode_exec" &&
            readNonBlankString(reEvalNormalizedParams.code) === undefined &&
            readNonBlankString(reEvalNormalizedParams.command) === undefined,
        );
        if (postHookTrustedPolicyResult?.block) {
          const outcome: HookOutcome = {
            blocked: true,
            kind: "veto",
            deniedReason: "plugin-before-tool-call",
            reason:
              postHookTrustedPolicyResult.blockReason ||
              "Tool call blocked by trusted plugin policy",
            params: candidate,
          };
          markPrivateDecision(outcome, "genericDecision");
          return outcome;
        }
        if (postHookTrustedPolicyResult?.requireApproval) {
          const approval = await resolveBeforeToolCallApprovalOutcome({
            result: postHookTrustedPolicyResult,
            ordinaryInput,
            approvalMode: args.approvalMode,
            fixedInput,
            nativeRefusal,
            toolName,
            ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
            ...(args.ctx ? { ctx: args.ctx } : {}),
            signal: args.signal,
            baseParams: candidate,
          });
          if (approval) {
            return approval;
          }
        }
        return { blocked: false, params: postHookTrustedPolicyResult?.params ?? candidate };
      };
      const didReEvaluateTrustedPolicies = shouldRunTrustedPolicies && hookMutatedParams;
      if (didReEvaluateTrustedPolicies) {
        const ordinary = hookResult?.requireApproval;
        let snapshot: unknown;
        let outcome: HookOutcome;
        try {
          if (ordinary) {
            snapshot = cloneHookIsolationValue("before_tool_call", postHookCandidateParams);
          }
          outcome = await evaluatePostHookCandidate(
            postHookCandidateParams,
            ordinary ? { snapshot } : undefined,
          );
        } catch (err) {
          if (ordinary) {
            cancelPendingToolApproval(ordinary);
          }
          throw err;
        }
        if (outcome.blocked) {
          if (ordinary) {
            cancelPendingToolApproval(ordinary);
          }
          return outcome;
        }
        if (outcome.deferredApproval) {
          if (ordinary) {
            attachOrdinaryApproval(outcome.deferredApproval, ordinary, snapshot);
          }
          return outcome;
        }
        if (ordinary && !isDeepStrictEqual(snapshot, outcome.params)) {
          cancelPendingToolApproval(ordinary);
          return {
            blocked: true,
            kind: "failure",
            disposition: "blocked",
            deniedReason: "plugin-approval",
            reason: "Tool parameters changed after ordinary approval request",
            params: snapshot,
          };
        }
        postHookCandidateParams = outcome.params;
        finalApprovalResolution = outcome.approvalResolution ?? finalApprovalResolution;
      }

      if (hookResult?.requireApproval) {
        const usePrecomputedCandidate = trustedApprovalBoundary || didReEvaluateTrustedPolicies;
        const approvalOutcome = await resolveBeforeToolCallApprovalOutcome({
          result: usePrecomputedCandidate ? { ...hookResult, params: undefined } : hookResult,
          approvalMode: args.approvalMode,
          fixedInput,
          nativeRefusal,
          toolName,
          ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
          ...(args.ctx ? { ctx: args.ctx } : {}),
          signal: args.signal,
          baseParams: usePrecomputedCandidate ? postHookCandidateParams : policyAdjustedParams,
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
      } else if (!trustedApprovalBoundary && hookResult?.params) {
        finalParams = postHookCandidateParams;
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
    return allowed;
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
