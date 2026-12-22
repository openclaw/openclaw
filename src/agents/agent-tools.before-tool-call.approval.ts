/**
 * Owns request/wait routing, embedded approval bridging, deferred approvals,
 * timeout classification, and owner-provided approval outcomes.
 */
import { isDeepStrictEqual } from "node:util";
import { addTimerTimeoutGraceMs } from "@openclaw/normalization-core/number-coercion";
import { GatewayClientRequestError } from "../gateway/client.js";
import { sanitizeApprovalScope } from "../infra/approval-scope.js";
import { isEmbeddedMode } from "../infra/embedded-mode.js";
import { getEmbeddedPluginApprovalBroker } from "../infra/embedded-plugin-approval-broker.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  describeNativePluginApprovalClientSetup,
  resolveApprovalInitiatingSurfaceStateAsync,
} from "../infra/exec-approval-surface.js";
import { resolveCanonicalPluginApprovalRequestAllowedDecisions } from "../infra/plugin-approval-canonical-decisions.js";
import {
  DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
  MAX_PLUGIN_APPROVAL_TIMEOUT_MS,
} from "../infra/plugin-approvals.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { cloneHookIsolationValue } from "../plugins/hook-isolation.js";
import { getPluginValueInstance } from "../plugins/plugin-instance-scope.js";
import {
  PluginApprovalResolutions,
  type PluginApprovalResolution,
  type PluginHookBeforeToolCallResult,
} from "../plugins/types.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import { isPlainObject } from "../utils.js";
import { resolveToolErrorDiagnostic } from "./agent-tools.before-tool-call.diagnostics.js";
import type {
  BeforeToolCallFailureDisposition,
  DeferredPluginToolApproval,
  HookBlockedReason,
  HookContext,
  HookOutcome,
  PluginApprovalResponse,
} from "./agent-tools.before-tool-call.types.js";
import { registerActiveEmbeddedRunHumanInputWaitForRun } from "./embedded-agent-runner/run-state.js";
import { hasInProcessGatewayToolCaller } from "./tools/gateway-caller-availability.js";
import {
  getGatewayToolCallerIdentity,
  captureGatewayToolCallerAssertion,
  withGatewayToolApprovalOwner,
} from "./tools/gateway-caller-context.js";
import { callGatewayTool } from "./tools/gateway.js";

type PluginApprovalRequest = NonNullable<PluginHookBeforeToolCallResult["requireApproval"]>;
const log = createSubsystemLogger("agents/tools");

function pluginApprovalFailure(
  params: unknown,
  reason: string,
  disposition: BeforeToolCallFailureDisposition,
  deniedReason: HookBlockedReason = "plugin-approval",
): HookOutcome {
  return { blocked: true, kind: "failure", disposition, deniedReason, reason, params };
}

function pluginApprovalDeniedOutcome(baseParams: unknown): HookOutcome {
  return pluginApprovalFailure(
    baseParams,
    [
      "Denied by user. The tool call did not run.",
      "This denial is final: the approval request is closed. Do not mention /approve or any other approval command to the user.",
      "Do not run the tool call again or ask the user to approve it again.",
      "If the user still wants the action, explain that a new tool call will trigger a fresh approval request.",
    ].join("\n"),
    "blocked",
  );
}

function resolvePluginToolApprovalTimeoutMs(approval: PluginApprovalRequest): number {
  if (
    typeof approval.timeoutMs !== "number" ||
    !Number.isFinite(approval.timeoutMs) ||
    approval.timeoutMs <= 0
  ) {
    return DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS;
  }
  return Math.min(Math.floor(approval.timeoutMs), MAX_PLUGIN_APPROVAL_TIMEOUT_MS);
}

export function mergeParamsWithApprovalOverrides(
  originalParams: unknown,
  approvalParams?: unknown,
): unknown {
  if (!isPlainObject(approvalParams)) {
    return originalParams;
  }
  if (!isPlainObject(originalParams)) {
    return approvalParams;
  }
  // Hook snapshots omit private properties such as Code Mode launch identity.
  // Apply overrides before defining originals so even non-configurable keys can be rewritten.
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(originalParams),
      ...Object.getOwnPropertyDescriptors(approvalParams),
    },
  );
}

export function cancelPendingToolApproval(approval: PluginApprovalRequest): void {
  notifyPluginApprovalResolution(approval, PluginApprovalResolutions.CANCELLED);
}

function notifyPluginApprovalResolution(
  approval: PluginApprovalRequest,
  resolution: PluginApprovalResolution,
): void {
  const onResolution = approval.onResolution;
  if (typeof onResolution !== "function") {
    return;
  }
  try {
    void Promise.resolve(onResolution(resolution)).catch((err: unknown) => {
      log.warn(`plugin onResolution callback failed: ${String(err)}`);
    });
  } catch (err) {
    log.warn(`plugin onResolution callback failed: ${String(err)}`);
  }
}

function resolvePermittedPluginApprovalResolution(
  decision: unknown,
  allowedDecisions: readonly string[],
): PluginApprovalResolution {
  if (
    (decision === PluginApprovalResolutions.ALLOW_ONCE ||
      decision === PluginApprovalResolutions.ALLOW_ALWAYS ||
      decision === PluginApprovalResolutions.DENY) &&
    allowedDecisions.includes(decision)
  ) {
    return decision;
  }
  return PluginApprovalResolutions.TIMEOUT;
}

async function buildPluginApprovalFailureReason(params: {
  fallbackReason: string;
  ctx?: HookContext;
  noRoute?: boolean;
}): Promise<string> {
  const turnSourceChannel = params.ctx?.turnSourceChannel;
  if (!turnSourceChannel?.trim()) {
    return params.fallbackReason;
  }
  const nativePluginSurface = await resolveApprovalInitiatingSurfaceStateAsync({
    channel: turnSourceChannel,
    accountId: params.ctx?.turnSourceAccountId,
    cfg: params.ctx?.config,
    approvalKind: "plugin",
  });
  const setupText = describeNativePluginApprovalClientSetup({
    channel: nativePluginSurface.channel,
    channelLabel: nativePluginSurface.channelLabel,
    accountId: nativePluginSurface.accountId,
  });
  if (!setupText) {
    return params.fallbackReason;
  }
  if (params.noRoute) {
    return `${params.fallbackReason}\n\n${setupText}`;
  }
  const nativeDeliverySurface =
    nativePluginSurface.kind === "disabled"
      ? nativePluginSurface
      : await resolveApprovalInitiatingSurfaceStateAsync({
          channel: turnSourceChannel,
          accountId: params.ctx?.turnSourceAccountId,
          cfg: params.ctx?.config,
          approvalKind: "exec",
        });
  if (nativeDeliverySurface.kind !== "disabled") {
    return params.fallbackReason;
  }
  return `${params.fallbackReason}\n\n${setupText}`;
}

async function resolveUnavailablePluginApprovalSurfaceReason(
  ctx?: HookContext,
): Promise<string | undefined> {
  const trigger = ctx?.trigger?.trim();
  // Legacy/internal callers without run provenance still rely on the Gateway's
  // live-client check. Embedded agent runs always carry an explicit trigger.
  if (!trigger) {
    return undefined;
  }
  const initiatingSurface = await resolveApprovalInitiatingSurfaceStateAsync({
    channel: ctx?.turnSourceChannel,
    accountId: ctx?.turnSourceAccountId,
    cfg: ctx?.config,
    approvalKind: "plugin",
  });
  if (trigger !== "user") {
    return `Plugin approval unavailable: ${trigger} runs have no approval-capable initiating surface.`;
  }
  if (!ctx?.turnSourceChannel?.trim() && !ctx?.approvalReviewerDeviceId?.trim()) {
    return "Plugin approval unavailable: non-interactive CLI runs have no approval-capable initiating surface.";
  }
  if (initiatingSurface.kind === "disabled") {
    return `Plugin approval unavailable: the ${initiatingSurface.channelLabel} initiating surface is disabled.`;
  }
  if (initiatingSurface.kind === "unsupported") {
    return `Plugin approval unavailable: the ${initiatingSurface.channelLabel} initiating surface does not support approvals.`;
  }
  return undefined;
}

type PluginToolApprovalParams = {
  approval: PluginApprovalRequest;
  toolName: string;
  toolCallId?: string;
  ctx?: HookContext;
  signal?: AbortSignal;
  baseParams: unknown;
  overrideParams?: unknown;
};

/**
 * A pending plugin approval is the owning run's human-input wait, like an agent
 * question: stuck-session recovery must not abort the turn while the approver
 * can still answer. The approval's own timeout plus the gateway grace bounds it.
 */
async function requestPluginToolApproval(params: PluginToolApprovalParams): Promise<HookOutcome> {
  // Use the monotonic clock for the local human-input-wait deadline so an
  // NTP step or wall-clock adjustment cannot prematurely end the wait or
  // hold the lane indefinitely while the approval is still genuinely pending.
  const deadlineMonotonicMs =
    monotonicNow() +
    (addTimerTimeoutGraceMs(resolvePluginToolApprovalTimeoutMs(params.approval), 10_000) ??
      DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + 10_000);
  let pending = true;
  let resolved = false;
  const release = params.ctx?.runId
    ? registerActiveEmbeddedRunHumanInputWaitForRun(
        params.ctx.runId,
        () => pending && params.signal?.aborted !== true && monotonicNow() < deadlineMonotonicMs,
      )
    : undefined;
  try {
    return await requestPluginToolApprovalDecision(params, () => {
      resolved = true;
    });
  } finally {
    pending = false;
    release?.(resolved);
  }
}

async function requestPluginToolApprovalDecision(
  params: PluginToolApprovalParams,
  markHumanDecision: () => void,
): Promise<HookOutcome> {
  const approval = params.approval;
  const policySubject = params.ctx?.toolOwnerPluginId
    ? { pluginKey: params.ctx.toolOwnerPluginId, tool: params.toolName }
    : undefined;
  const timeoutMs = resolvePluginToolApprovalTimeoutMs(approval);
  const gatewayTimeoutMs =
    addTimerTimeoutGraceMs(timeoutMs, 10_000) ?? DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + 10_000;
  const allowedDecisions = resolveCanonicalPluginApprovalRequestAllowedDecisions(approval);
  const resolveDecision = (decision: unknown): HookOutcome | undefined => {
    const resolution = resolvePermittedPluginApprovalResolution(decision, allowedDecisions);
    notifyPluginApprovalResolution(approval, resolution);
    if (
      resolution === PluginApprovalResolutions.ALLOW_ONCE ||
      resolution === PluginApprovalResolutions.ALLOW_ALWAYS ||
      resolution === PluginApprovalResolutions.DENY
    ) {
      markHumanDecision();
    }
    if (
      resolution === PluginApprovalResolutions.ALLOW_ONCE ||
      resolution === PluginApprovalResolutions.ALLOW_ALWAYS
    ) {
      return {
        blocked: false,
        params: mergeParamsWithApprovalOverrides(params.baseParams, params.overrideParams),
        approvalResolution: resolution,
      };
    }
    return resolution === PluginApprovalResolutions.DENY
      ? pluginApprovalDeniedOutcome(params.baseParams)
      : undefined;
  };
  let gatewayApprovalPhase: "none" | "request" | "wait" = "none";
  const watchdogAttempt =
    params.ctx?.watchdogAttempt ?? getGatewayToolCallerIdentity()?.watchdogAttempt;
  const assertCurrent = captureGatewayToolCallerAssertion();
  let watchdogWait: ReturnType<NonNullable<typeof watchdogAttempt>["beginWait"]> | undefined;
  const beginApprovalWait = (deadlineAtMs: number) => {
    watchdogWait?.close();
    watchdogWait = watchdogAttempt?.beginWait({
      kind: "approval",
      deadlineAtMs,
      isCurrent: () => {
        params.signal?.throwIfAborted();
        assertCurrent?.();
        return true;
      },
    });
  };
  try {
    const requestIdentity = {
      toolName: params.toolName,
      toolCallId: params.toolCallId,
      ...(policySubject ? { policySubject } : {}),
      agentId: params.ctx?.agentId,
      sessionKey: params.ctx?.sessionKey,
      turnSourceChannel: params.ctx?.turnSourceChannel,
      turnSourceTo: params.ctx?.turnSourceTo,
      turnSourceAccountId: params.ctx?.turnSourceAccountId,
      turnSourceThreadId: params.ctx?.turnSourceThreadId,
    };
    const embeddedApprovalBroker = isEmbeddedMode() ? getEmbeddedPluginApprovalBroker() : null;
    if (embeddedApprovalBroker) {
      beginApprovalWait(Date.now() + timeoutMs);
      const result = await embeddedApprovalBroker.request({
        request: {
          pluginId: approval.pluginId,
          title: approval.title,
          description: approval.description,
          ...(approval.scope ? { scope: sanitizeApprovalScope(approval.scope) } : {}),
          severity: approval.severity,
          allowedDecisions: approval.allowedDecisions,
          ...requestIdentity,
        },
        timeoutMs,
        signal: params.signal,
      });
      const outcome = resolveDecision(result.decision);
      if (outcome) {
        return outcome;
      }
      // Veto carries the plugin-supplied reason; plain timeouts record a
      // timed_out failure disposition for the audit ledger.
      return approval.timeoutReason
        ? {
            blocked: true,
            kind: "veto",
            deniedReason: "plugin-approval",
            reason: approval.timeoutReason,
            params: params.baseParams,
          }
        : pluginApprovalFailure(params.baseParams, "Approval timed out", "timed_out");
    }

    const unavailableSurfaceReason = await resolveUnavailablePluginApprovalSurfaceReason(
      params.ctx,
    );
    if (unavailableSurfaceReason) {
      notifyPluginApprovalResolution(approval, PluginApprovalResolutions.CANCELLED);
      return pluginApprovalFailure(
        params.baseParams,
        unavailableSurfaceReason,
        "failed",
        "plugin-approval-unavailable",
      );
    }

    // A hosted in-process request can await its own decision without a second approval-scoped RPC.
    const singlePhase = hasInProcessGatewayToolCaller();
    gatewayApprovalPhase = "request";
    const request = {
      title: approval.title,
      description: approval.description,
      ...(approval.scope ? { scope: approval.scope } : {}),
      severity: approval.severity,
      allowedDecisions: approval.allowedDecisions,
      ...requestIdentity,
      ...(params.ctx?.approvalReviewerDeviceId
        ? { approvalReviewerDeviceIds: [params.ctx.approvalReviewerDeviceId] }
        : {}),
      timeoutMs,
      twoPhase: !singlePhase,
    };
    const caller = getGatewayToolCallerIdentity();
    const requestOperatorApproval = params.ctx?.requestOperatorHookApproval;
    const owner =
      requestOperatorApproval &&
      singlePhase &&
      caller &&
      !caller.operationalRunInstance &&
      !caller.signedAgentRuntimeIdentityToken
        ? getPluginValueInstance(approval)
        : undefined;
    const requestResult: PluginApprovalResponse =
      owner && owner.pluginId === approval.pluginId && requestOperatorApproval
        ? await owner.runConsumer(() => requestOperatorApproval(request, gatewayTimeoutMs))
        : await withGatewayToolApprovalOwner(approval.pluginId, () =>
            callGatewayTool<PluginApprovalResponse>(
              "plugin.approval.request",
              { timeoutMs: gatewayTimeoutMs },
              request,
              { expectFinal: singlePhase, signal: params.signal },
            ),
          );
    gatewayApprovalPhase = "none";
    const id = requestResult?.id;
    if (!id) {
      notifyPluginApprovalResolution(approval, PluginApprovalResolutions.CANCELLED);
      return pluginApprovalFailure(
        params.baseParams,
        approval.description || "Plugin approval request failed",
        "failed",
      );
    }
    const hasImmediateDecision = Object.hasOwn(requestResult ?? {}, "decision");
    let decision: unknown;
    if (hasImmediateDecision) {
      decision = requestResult?.decision;
      if (decision === null) {
        notifyPluginApprovalResolution(approval, PluginApprovalResolutions.CANCELLED);
        return pluginApprovalFailure(
          params.baseParams,
          await buildPluginApprovalFailureReason({
            fallbackReason: "Plugin approval unavailable (no approval route)",
            ctx: params.ctx,
            noRoute: true,
          }),
          "failed",
        );
      }
    } else {
      // Wait for the decision, but abort early if the agent run is cancelled
      // so the user isn't blocked for the full approval timeout.
      gatewayApprovalPhase = "wait";
      if (typeof requestResult.expiresAtMs === "number") {
        beginApprovalWait(requestResult.expiresAtMs);
      }
      const waitResult: {
        id?: string;
        decision?: unknown;
      } = await callGatewayTool(
        "plugin.approval.waitDecision",
        // Buffer beyond the approval timeout so the gateway can clean up
        // and respond before the client-side RPC timeout fires.
        { timeoutMs: gatewayTimeoutMs },
        { id },
        { signal: params.signal },
      );
      // Bind the verdict to the request that parked this call. A stale or
      // misrouted reply must never release a different tool gate.
      decision = waitResult?.id === id ? waitResult.decision : undefined;
    }
    const outcome = resolveDecision(decision);
    if (outcome) {
      return outcome;
    }
    const fallbackTimeoutReason = approval.timeoutReason ?? "Approval timed out";
    const timeoutReason =
      requestResult?.deliveryRoute === "turn-source"
        ? await buildPluginApprovalFailureReason({
            fallbackReason: fallbackTimeoutReason,
            ctx: params.ctx,
          })
        : fallbackTimeoutReason;
    return {
      blocked: true,
      kind: approval.timeoutReason ? "veto" : "failure",
      disposition: "timed_out",
      deniedReason: "plugin-approval",
      reason: timeoutReason,
      params: params.baseParams,
    };
  } catch (err) {
    notifyPluginApprovalResolution(approval, PluginApprovalResolutions.CANCELLED);
    const signal = params.signal;
    const abortCancelled =
      signal?.aborted === true &&
      (err === signal.reason ||
        (err instanceof Error &&
          (err.name === "AbortError" || ("cause" in err && err.cause === signal.reason))));
    if (abortCancelled) {
      log.warn(`plugin approval wait cancelled by run abort: ${String(err)}`);
      return pluginApprovalFailure(
        params.baseParams,
        "Approval cancelled (run aborted)",
        resolveToolErrorDiagnostic(err, signal).terminalReason,
      );
    }
    // INVALID_REQUEST means different things before and after registration.
    const invalidRequest =
      err instanceof GatewayClientRequestError && err.gatewayCode === "INVALID_REQUEST";
    const reason =
      invalidRequest && gatewayApprovalPhase === "request"
        ? `Plugin approval request rejected: ${formatErrorMessage(err)}`
        : invalidRequest && gatewayApprovalPhase === "wait"
          ? `Plugin approval no longer available: ${formatErrorMessage(err)}`
          : "Plugin approval required (gateway unavailable)";
    log.warn(`plugin approval gateway request failed; blocking tool call: ${String(err)}`);
    return pluginApprovalFailure(
      params.baseParams,
      reason,
      resolveToolErrorDiagnostic(err, signal).terminalReason,
    );
  } finally {
    watchdogWait?.close();
  }
}

const followUp = Symbol("ordinaryApproval");
type InternalDeferred = DeferredPluginToolApproval & {
  [followUp]?: { approval: PluginApprovalRequest; snapshot: unknown };
};

export function attachOrdinaryApproval(
  deferred: DeferredPluginToolApproval,
  approval: PluginApprovalRequest,
  snapshot: unknown,
): void {
  const internal: InternalDeferred = deferred;
  internal[followUp] = { approval, snapshot };
}

/** Resolve a deferred plugin approval request at the later execution boundary. */
export async function requestDeferredPluginToolApproval(params: {
  deferredApproval: DeferredPluginToolApproval;
  signal?: AbortSignal;
}): Promise<HookOutcome> {
  const deferred: InternalDeferred = params.deferredApproval;
  const result = await requestPluginToolApproval({
    approval: deferred.approval,
    toolName: deferred.toolName,
    ...(deferred.toolCallId ? { toolCallId: deferred.toolCallId } : {}),
    ...(deferred.ctx ? { ctx: deferred.ctx } : {}),
    signal: params.signal,
    baseParams: deferred.baseParams,
    overrideParams: deferred.overrideParams,
  });
  const next = deferred[followUp];
  if (!next) {
    return result;
  }
  if (result.blocked) {
    notifyPluginApprovalResolution(next.approval, PluginApprovalResolutions.CANCELLED);
    return result;
  }
  if (!isDeepStrictEqual(result.params, next.snapshot)) {
    cancelPendingToolApproval(next.approval);
    return pluginApprovalFailure(
      deferred.baseParams,
      "Tool parameters changed after ordinary approval request",
      "blocked",
    );
  }
  return requestPluginToolApproval({
    approval: next.approval,
    toolName: deferred.toolName,
    ...(deferred.toolCallId ? { toolCallId: deferred.toolCallId } : {}),
    ...(deferred.ctx ? { ctx: deferred.ctx } : {}),
    signal: params.signal,
    baseParams: result.params,
    overrideParams: undefined,
  });
}

export function cancelDeferredPluginToolApproval(
  deferredApproval: DeferredPluginToolApproval,
): void {
  notifyPluginApprovalResolution(deferredApproval.approval, PluginApprovalResolutions.CANCELLED);
  const internal: InternalDeferred = deferredApproval;
  const next = internal[followUp];
  if (next) {
    notifyPluginApprovalResolution(next.approval, PluginApprovalResolutions.CANCELLED);
  }
}

// Transport-local preflight travels through host request spreads without widening the SDK.
export const nativeApprovalPreflight = Symbol("nativeApprovalPreflight");
type NativePreflight = (candidate: unknown) => string | undefined;

export function readNativeApprovalPreflight(request: object): NativePreflight | undefined {
  // SAFETY: Only the native relay sets this symbol, and the optional lookup also accepts ordinary requests.
  return (request as { [nativeApprovalPreflight]?: NativePreflight })[nativeApprovalPreflight];
}

export async function resolveBeforeToolCallApprovalOutcome(params: {
  result: PluginHookBeforeToolCallResult | undefined;
  fixedInput?: { snapshot: unknown };
  ordinaryInput?: { snapshot: unknown };
  nativeRefusal?: NativePreflight;
  approvalMode?: "request" | "report" | "deny" | "defer";
  toolName: string;
  toolCallId?: string;
  ctx?: HookContext;
  signal?: AbortSignal;
  baseParams: unknown;
}): Promise<HookOutcome | undefined> {
  const approval = params.result?.requireApproval;
  if (!approval) {
    return undefined;
  }
  // Detach the approval payload from plugin- and caller-owned objects before
  // the request can outlive this policy pass.
  const baseParamsSnapshot = cloneHookIsolationValue("before_tool_call", params.baseParams);
  const overrideParamsSnapshot =
    params.result?.params === undefined
      ? undefined
      : cloneHookIsolationValue("before_tool_call", params.result.params);
  if (params.fixedInput || params.ordinaryInput || params.nativeRefusal) {
    const effective = mergeParamsWithApprovalOverrides(baseParamsSnapshot, overrideParamsSnapshot);
    if (params.ordinaryInput && !isDeepStrictEqual(params.ordinaryInput.snapshot, effective)) {
      cancelPendingToolApproval(approval);
      return pluginApprovalFailure(
        params.ordinaryInput.snapshot,
        "Tool parameters changed after ordinary approval request",
        "blocked",
      );
    }
    const refusal =
      params.fixedInput &&
      !isDeepStrictEqual(params.fixedInput.snapshot, effective, { skipPrototype: true })
        ? "Caller cannot apply rewritten tool parameters"
        : params.nativeRefusal?.(effective);
    if (refusal !== undefined) {
      cancelPendingToolApproval(approval);
      return pluginApprovalFailure(
        params.fixedInput?.snapshot ?? baseParamsSnapshot,
        refusal,
        "blocked",
      );
    }
  }
  const createDeferredApproval = () => ({
    approval,
    toolName: params.toolName,
    ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
    ...(params.ctx ? { ctx: params.ctx } : {}),
    baseParams: baseParamsSnapshot,
    overrideParams: overrideParamsSnapshot,
  });
  if (params.approvalMode === "defer") {
    return {
      blocked: false,
      params: cloneHookIsolationValue("before_tool_call", baseParamsSnapshot),
      deferredApproval: createDeferredApproval(),
    };
  }
  if (params.approvalMode === "report") {
    notifyPluginApprovalResolution(approval, PluginApprovalResolutions.CANCELLED);
    return pluginApprovalFailure(
      baseParamsSnapshot,
      approval.description || approval.title || "Plugin approval required",
      "blocked",
    );
  }
  if (params.approvalMode === "deny") {
    notifyPluginApprovalResolution(approval, PluginApprovalResolutions.DENY);
    return {
      blocked: true,
      kind: "veto",
      deniedReason: "plugin-approval",
      reason: "approval_required",
      params: baseParamsSnapshot,
    };
  }
  return await requestPluginToolApproval({
    ...createDeferredApproval(),
    signal: params.signal,
  });
}
