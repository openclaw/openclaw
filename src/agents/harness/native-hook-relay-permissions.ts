import { createHash, randomUUID } from "node:crypto";
import { resolveExpiresAtMsFromDurationMs } from "@openclaw/normalization-core/number-coercion";
import { writeStableStringify } from "@openclaw/normalization-core/stable-stringify";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { isApprovalNotFoundError } from "../../infra/approval-errors.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import {
  DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
  PLUGIN_APPROVAL_RESPONSE_GRACE_MS,
} from "../../infra/plugin-approvals.js";
import {
  formatSystemRunBindingRecovery,
  prepareSystemRunMutableFileBinding,
  revalidateSystemRunMutableFileBinding,
  type SystemRunMutableFileBinding,
} from "../../infra/system-run-approval-binding.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { PluginApprovalResolutions } from "../../plugins/types.js";
import { mergeParamsWithApprovalOverrides } from "../agent-tools.before-tool-call.approval.js";
import {
  cancelDeferredPluginToolApproval,
  requestDeferredPluginToolApproval,
  type DeferredPluginToolApproval,
} from "../agent-tools.before-tool-call.js";
import { formatMcpCodexApprovalRemedy } from "../mcp-codex-tool-approval.js";
import { callGatewayTool } from "../tools/gateway.js";
import type { AgentHarnessHostApprovalResult } from "./host-capability-types.js";
import {
  formatNativeHookRelayApprovalPresentation,
  NATIVE_SHELL_APPROVAL_TOOLS,
} from "./native-hook-relay-approval-presentation.js";
import {
  nativeHookRelayParamsWereRewritten,
  readCodexInexactNumberSources,
  readCodexToolInput,
} from "./native-hook-relay-codec.js";
import type {
  NativeHookRelayPendingPermissionApproval,
  NativeHookRelayPreToolUseApproval,
  NativeHookRelayRegistration,
} from "./native-hook-relay-contexts.js";
import { codexNativeHookRelayResponseCodec as codexResponses } from "./native-hook-relay-response-codec.js";
import {
  MAX_NATIVE_HOOK_RELAY_INVOCATIONS,
  nativeHookRelayState,
} from "./native-hook-relay-state.js";
import type {
  NativeHookRelayDeferredApprovalOutcome,
  NativeHookRelayInvocation,
  NativeHookRelayPermissionApprovalRequest,
  NativeHookRelayPermissionApprovalRequester,
  NativeHookRelayPermissionApprovalResult,
  NativeHookRelayProcessResponse,
} from "./native-hook-relay-types.js";
import { readOptionalNonEmptyString } from "./native-hook-relay-utils.js";

type NativeHookRelayDeferredToolApprovalRequester = typeof requestDeferredPluginToolApproval;

type PermissionWaitResult = { id?: string } & Partial<AgentHarnessHostApprovalResult>;

const PERMISSION_ALLOW_ALWAYS_TTL_MS = 30 * 60 * 1000;
const MAX_PERMISSION_APPROVALS_PER_WINDOW = 12;
const PERMISSION_APPROVAL_WINDOW_MS = 60_000;
const MAX_PERMISSION_ALLOW_ALWAYS_ENTRIES = 512;
const log = createSubsystemLogger("agents/harness/native-hook-relay");

const {
  pendingPermissionApprovals,
  pendingPreToolUseApprovals,
  permissionApprovalWindows,
  permissionAllowAlwaysApprovals,
} = nativeHookRelayState;

let nativeHookRelayPermissionApprovalRequester: NativeHookRelayPermissionApprovalRequester =
  requestNativeHookRelayPermissionApproval;
let nativeHookRelayDeferredToolApprovalRequester: NativeHookRelayDeferredToolApprovalRequester =
  requestDeferredPluginToolApproval;

function nativeHookRelayPreToolUseApprovalKey(params: {
  relayId: string;
  toolUseId?: string;
}): string | undefined {
  const toolUseId = params.toolUseId?.trim();
  return toolUseId ? JSON.stringify([params.relayId, toolUseId]) : undefined;
}

export function setNativeHookRelayPreToolUseApproval(params: {
  relayId: string;
  toolUseId?: string;
  deferredApproval: DeferredPluginToolApproval;
  originalParamsFingerprint: string;
}): boolean {
  const key = nativeHookRelayPreToolUseApprovalKey(params);
  if (!key) {
    return false;
  }
  const previousApproval = pendingPreToolUseApprovals.get(key);
  pendingPreToolUseApprovals.set(key, {
    relayId: params.relayId,
    deferredApproval: params.deferredApproval,
    originalParamsFingerprint: params.originalParamsFingerprint,
  });
  let evictedApproval: NativeHookRelayPreToolUseApproval | undefined;
  if (pendingPreToolUseApprovals.size > MAX_NATIVE_HOOK_RELAY_INVOCATIONS) {
    const oldestKey = pendingPreToolUseApprovals.keys().next().value;
    if (oldestKey) {
      evictedApproval = pendingPreToolUseApprovals.get(oldestKey);
      pendingPreToolUseApprovals.delete(oldestKey);
    }
  }
  if (previousApproval) {
    cancelDeferredPluginToolApproval(previousApproval.deferredApproval);
  }
  if (evictedApproval) {
    cancelDeferredPluginToolApproval(evictedApproval.deferredApproval);
  }
  return true;
}

export function detachNativeHookRelayApprovalState(relayId: string): () => void {
  const preToolUseApprovals: NativeHookRelayPreToolUseApproval[] = [];
  for (const [key, approval] of pendingPreToolUseApprovals) {
    if (approval.relayId === relayId) {
      pendingPreToolUseApprovals.delete(key);
      preToolUseApprovals.push(approval);
    }
  }
  const permissionApprovals = detachNativeHookRelayPermissionState(relayId);
  return () => {
    for (const approval of preToolUseApprovals) {
      cancelDeferredPluginToolApproval(approval.deferredApproval);
    }
    for (const approval of permissionApprovals) {
      approval.controller.abort();
    }
  };
}

export async function resolveNativeHookRelayDeferredToolApproval(params: {
  relayId: string;
  toolUseId?: string;
  signal?: AbortSignal;
}): Promise<NativeHookRelayDeferredApprovalOutcome | undefined> {
  const pendingApprovalKey = nativeHookRelayPreToolUseApprovalKey(params);
  if (!pendingApprovalKey) {
    return undefined;
  }
  const pendingApproval = pendingPreToolUseApprovals.get(pendingApprovalKey);
  if (!pendingApproval) {
    return undefined;
  }
  pendingApproval.resolutionPromise ??= resolveNativeHookRelayPreToolUseApproval(
    pendingApproval,
    params.signal,
  ).finally(() => {
    if (pendingPreToolUseApprovals.get(pendingApprovalKey) === pendingApproval) {
      pendingPreToolUseApprovals.delete(pendingApprovalKey);
    }
  });
  return pendingApproval.resolutionPromise;
}

async function resolveNativeHookRelayPreToolUseApproval(
  pendingApproval: NativeHookRelayPreToolUseApproval,
  signal?: AbortSignal,
): Promise<NativeHookRelayDeferredApprovalOutcome> {
  const deferred = pendingApproval.deferredApproval;
  const candidate = mergeParamsWithApprovalOverrides(deferred.baseParams, deferred.overrideParams);
  if (nativeHookRelayParamsWereRewritten(pendingApproval.originalParamsFingerprint, candidate)) {
    cancelDeferredPluginToolApproval(deferred);
    return {
      handled: true,
      outcome: "denied",
      reason:
        "OpenClaw tool policy rewrote Codex app-server approval params; refusing original request.",
    };
  }
  const outcome = await nativeHookRelayDeferredToolApprovalRequester({
    deferredApproval: deferred,
    signal,
  });
  if (outcome.blocked) {
    return {
      handled: true,
      outcome: "denied",
      reason: outcome.reason,
      ...(outcome.kind === "failure" && outcome.disposition !== "blocked"
        ? { failureDisposition: outcome.disposition }
        : {}),
    };
  }
  if (
    nativeHookRelayParamsWereRewritten(pendingApproval.originalParamsFingerprint, outcome.params)
  ) {
    return {
      handled: true,
      outcome: "denied",
      reason:
        "OpenClaw tool policy rewrote Codex app-server approval params; refusing original request.",
    };
  }
  return { handled: true, outcome: "approved-once" };
}

export async function runNativeHookRelayPermissionRequest(params: {
  registration: NativeHookRelayRegistration;
  invocation: NativeHookRelayInvocation;
  toolName: string;
}): Promise<NativeHookRelayProcessResponse> {
  const mcpToolName = params.invocation.toolName?.startsWith("mcp__")
    ? params.invocation.toolName
    : undefined;
  if (mcpToolName && params.registration.deferMcpToolApprovals) {
    return codexResponses.renderNoopResponse();
  }
  const request: NativeHookRelayPermissionApprovalRequest = {
    provider: params.registration.provider,
    ...(params.registration.agentId ? { agentId: params.registration.agentId } : {}),
    sessionId: params.registration.sessionId,
    ...(params.registration.sessionKey ? { sessionKey: params.registration.sessionKey } : {}),
    runId: params.registration.runId,
    toolName: mcpToolName ?? params.toolName,
    ...(params.invocation.toolUseId ? { toolCallId: params.invocation.toolUseId } : {}),
    ...(params.invocation.cwd ? { cwd: params.invocation.cwd } : {}),
    ...(params.invocation.model ? { model: params.invocation.model } : {}),
    toolInput: readCodexToolInput(params.invocation.rawPayload, params.toolName),
    inexactNumbers: readCodexInexactNumberSources(params.invocation.rawPayload),
    ...(params.registration.signal ? { signal: params.registration.signal } : {}),
  };
  const mcpServerName = /^mcp__(.+?)__/.exec(request.toolName)?.[1];
  const mutableFileBinding = await prepareNativeHookMutableFileBinding(request);
  params.registration.assertActive?.();
  if (!mutableFileBinding.ok) {
    const recovery = formatSystemRunBindingRecovery(mutableFileBinding.message);
    return codexResponses.renderPermissionDecisionResponse(
      "deny",
      recovery ? `${mutableFileBinding.message}. ${recovery}` : mutableFileBinding.message,
    );
  }
  const approvalKey = nativeHookRelayPermissionApprovalKey({
    registration: params.registration,
    request,
    binding: mutableFileBinding.binding,
  });
  const allowAlwaysKey = nativeHookRelayPermissionAllowAlwaysKey({
    registration: params.registration,
    request,
    binding: mutableFileBinding.binding,
  });
  if (hasNativeHookRelayPermissionAllowAlways(allowAlwaysKey)) {
    params.registration.assertActive?.();
    if (mutableFileBinding.binding) {
      const current = await revalidateSystemRunMutableFileBinding({
        binding: mutableFileBinding.binding,
        cwd: request.cwd,
      });
      params.registration.assertActive?.();
      if (!current.ok) {
        return codexResponses.renderPermissionDecisionResponse("deny", current.message);
      }
    }
    return codexResponses.renderPermissionDecisionResponse("allow");
  }
  try {
    const decision = await waitForNativeHookRelayPermissionApproval({
      registration: params.registration,
      approvalKey,
      request,
    });
    params.registration.assertActive?.();
    if ((decision === "allow" || decision === "allow-always") && mutableFileBinding.binding) {
      const current = await revalidateSystemRunMutableFileBinding({
        binding: mutableFileBinding.binding,
        cwd: request.cwd,
      });
      params.registration.assertActive?.();
      if (!current.ok) {
        return codexResponses.renderPermissionDecisionResponse("deny", current.message);
      }
    }
    if (decision === "allow") {
      return codexResponses.renderPermissionDecisionResponse("allow");
    }
    if (decision === "allow-always") {
      rememberNativeHookRelayPermissionAllowAlways({
        key: allowAlwaysKey,
        relayId: params.registration.relayId,
        mcpTool: mcpToolName !== undefined,
      });
      return codexResponses.renderPermissionDecisionResponse("allow");
    }
    if (decision === "unavailable" && mcpToolName) {
      return codexResponses.renderPermissionDecisionResponse(
        "deny",
        `MCP tool approval unavailable. ${formatMcpCodexApprovalRemedy(mcpServerName)}`,
      );
    }
    if (decision === "deny" || decision === "timed-out") {
      const timeoutReason = mcpToolName
        ? "MCP tool approval timed out"
        : "Permission approval timed out";
      const reason = decision === "deny" ? "Denied by user" : timeoutReason;
      return codexResponses.renderPermissionDecisionResponse(
        "deny",
        mcpToolName ? `${reason}. ${formatMcpCodexApprovalRemedy(mcpServerName)}` : reason,
      );
    }
  } catch (error) {
    params.registration.assertActive?.();
    log.warn(
      `native hook permission approval failed; deferring to provider approval path: ${String(error)}`,
    );
  }
  return codexResponses.renderNoopResponse();
}

async function waitForNativeHookRelayPermissionApproval(params: {
  registration: NativeHookRelayRegistration;
  approvalKey: string;
  request: NativeHookRelayPermissionApprovalRequest;
}): Promise<NativeHookRelayPermissionApprovalResult> {
  let approval = pendingPermissionApprovals.get(params.approvalKey);
  if (!approval) {
    if (!consumeNativeHookRelayPermissionBudget(params.registration.relayId)) {
      log.warn(
        `native hook permission approval rate limit exceeded; deferring to provider approval path: relay=${params.registration.relayId} run=${params.registration.runId}`,
      );
      return "defer";
    }
    const controller = new AbortController();
    const pending: NativeHookRelayPendingPermissionApproval = {
      relayId: params.registration.relayId,
      controller,
      waiters: 0,
      cancelWhenUnobserved: params.registration.approvalHost !== undefined,
      promise: racePromiseWithAbortSignal(
        Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          const request = {
            ...params.request,
            signal: controller.signal,
          };
          return params.registration.approvalHost
            ? requestNativeHookRelayPermissionApproval(request, params.registration.approvalHost)
            : nativeHookRelayPermissionApprovalRequester(request);
        }),
        controller.signal,
      ).finally(() => {
        if (pendingPermissionApprovals.get(params.approvalKey) === pending) {
          pendingPermissionApprovals.delete(params.approvalKey);
        }
      }),
    };
    pendingPermissionApprovals.set(params.approvalKey, pending);
    approval = pending;
  }
  approval.waiters++;
  try {
    return await racePromiseWithAbortSignal(approval.promise, params.registration.signal);
  } finally {
    approval.waiters--;
    if (
      approval.cancelWhenUnobserved &&
      approval.waiters === 0 &&
      pendingPermissionApprovals.get(params.approvalKey) === approval
    ) {
      pendingPermissionApprovals.delete(params.approvalKey);
      approval.controller.abort();
    }
  }
}

function nativeHookRelayPermissionApprovalKey(params: {
  registration: NativeHookRelayRegistration;
  request: NativeHookRelayPermissionApprovalRequest;
  binding?: SystemRunMutableFileBinding;
}): string {
  return JSON.stringify([
    params.registration.relayId,
    params.registration.runId,
    params.request.toolCallId ?? [randomUUID()],
    permissionRequestContentFingerprint(params.request),
    params.binding ? permissionRequestBindingFingerprint(params.binding) : "no-file-binding",
  ]);
}

async function prepareNativeHookMutableFileBinding(
  request: NativeHookRelayPermissionApprovalRequest,
): Promise<{ ok: true; binding?: SystemRunMutableFileBinding } | { ok: false; message: string }> {
  if (!NATIVE_SHELL_APPROVAL_TOOLS.has(request.toolName.trim().toLowerCase())) {
    return { ok: true };
  }
  const command = readOptionalNonEmptyString(request.toolInput.command);
  const prepared = await prepareSystemRunMutableFileBinding({
    command: { kind: "shell", text: command ?? "" },
    cwd: request.cwd,
  });
  if (!prepared.ok) {
    return { ok: false, message: prepared.message };
  }
  return prepared.binding.operands.length > 0
    ? { ok: true, binding: prepared.binding }
    : { ok: true };
}

function permissionRequestBindingFingerprint(binding: SystemRunMutableFileBinding): string {
  const hash = createHash("sha256");
  for (const { argv, snapshot } of binding.operands) {
    hash.update(JSON.stringify([argv, snapshot.argvIndex, snapshot.path, snapshot.sha256]));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function nativeHookRelayPermissionAllowAlwaysKey(params: {
  registration: NativeHookRelayRegistration;
  request: NativeHookRelayPermissionApprovalRequest;
  binding?: SystemRunMutableFileBinding;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        params.registration.relayId,
        params.request.provider,
        params.request.agentId,
        params.request.sessionKey ?? params.request.sessionId,
        params.request.toolName.startsWith("mcp__")
          ? params.request.toolName
          : permissionRequestContentFingerprint(params.request),
        params.binding ? permissionRequestBindingFingerprint(params.binding) : undefined,
      ]),
    )
    .digest("hex");
}

export { permissionRequestContentFingerprint as permissionRequestContentFingerprintForTests };

function permissionRequestContentFingerprint(
  request: NativeHookRelayPermissionApprovalRequest,
): string {
  const hash = createHash("sha256");
  hash.update(request.toolName);
  hash.update("\0");
  hash.update(request.cwd ?? "");
  hash.update("\0");
  writeStableStringify(request.toolInput, (chunk) => hash.update(chunk));
  return hash.digest("hex");
}

function consumeNativeHookRelayPermissionBudget(relayId: string, now = Date.now()): boolean {
  const windowStart = now - PERMISSION_APPROVAL_WINDOW_MS;
  const timestamps = (permissionApprovalWindows.get(relayId) ?? []).filter(
    (timestamp) => timestamp >= windowStart,
  );
  if (timestamps.length >= MAX_PERMISSION_APPROVALS_PER_WINDOW) {
    permissionApprovalWindows.set(relayId, timestamps);
    return false;
  }
  timestamps.push(now);
  permissionApprovalWindows.set(relayId, timestamps);
  return true;
}

function hasNativeHookRelayPermissionAllowAlways(key: string, now = Date.now()): boolean {
  const entry = permissionAllowAlwaysApprovals.get(key);
  if (!entry) {
    return false;
  }
  if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= now) {
    permissionAllowAlwaysApprovals.delete(key);
    return false;
  }
  return true;
}

function rememberNativeHookRelayPermissionAllowAlways(
  params: { key: string; relayId: string; mcpTool: boolean },
  now = Date.now(),
): void {
  pruneNativeHookRelayPermissionAllowAlways(now);
  const expiresAtMs = params.mcpTool
    ? undefined
    : resolveExpiresAtMsFromDurationMs(PERMISSION_ALLOW_ALWAYS_TTL_MS, { nowMs: now });
  if (!params.mcpTool && expiresAtMs === undefined) {
    return;
  }
  permissionAllowAlwaysApprovals.set(params.key, { relayId: params.relayId, expiresAtMs });
  pruneMapToMaxSize(permissionAllowAlwaysApprovals, MAX_PERMISSION_ALLOW_ALWAYS_ENTRIES);
}

export function hasHostPermissionAllowAlways(scope: readonly unknown[]): boolean {
  return hasNativeHookRelayPermissionAllowAlways(hostPermissionAllowAlwaysKey(scope));
}

export function rememberHostPermissionAllowAlways(params: {
  scopeId: string;
  scope: readonly unknown[];
}): void {
  rememberNativeHookRelayPermissionAllowAlways({
    key: hostPermissionAllowAlwaysKey(params.scope),
    relayId: params.scopeId,
    mcpTool: false,
  });
}

export function forgetHostPermissionAllowAlways(scopeId: string): void {
  for (const [key, entry] of permissionAllowAlwaysApprovals) {
    if (entry.relayId === scopeId) {
      permissionAllowAlwaysApprovals.delete(key);
    }
  }
}

function hostPermissionAllowAlwaysKey(scope: readonly unknown[]): string {
  return createHash("sha256")
    .update(JSON.stringify(["host", ...scope]))
    .digest("hex");
}

export function pruneNativeHookRelayPermissionAllowAlways(now = Date.now()): void {
  for (const [key, entry] of permissionAllowAlwaysApprovals) {
    if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= now) {
      permissionAllowAlwaysApprovals.delete(key);
    }
  }
}

function detachNativeHookRelayPermissionState(
  relayId: string,
): NativeHookRelayPendingPermissionApproval[] {
  const approvals: NativeHookRelayPendingPermissionApproval[] = [];
  permissionApprovalWindows.delete(relayId);
  for (const [key, entry] of permissionAllowAlwaysApprovals) {
    if (entry.relayId === relayId) {
      permissionAllowAlwaysApprovals.delete(key);
    }
  }
  for (const [key, approval] of pendingPermissionApprovals) {
    if (approval.relayId === relayId) {
      pendingPermissionApprovals.delete(key);
      approvals.push(approval);
    }
  }
  return approvals;
}

export function removeNativeHookRelayPermissionState(relayId: string): void {
  for (const approval of detachNativeHookRelayPermissionState(relayId)) {
    approval.controller.abort();
  }
}

async function requestNativeHookRelayPermissionApproval(
  request: NativeHookRelayPermissionApprovalRequest,
  approvalHost?: NativeHookRelayRegistration["approvalHost"],
): Promise<NativeHookRelayPermissionApprovalResult> {
  const timeoutMs = DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS;
  const transportTimeoutMs = timeoutMs + PLUGIN_APPROVAL_RESPONSE_GRACE_MS;
  const approvalRequest = {
    ...formatNativeHookRelayApprovalPresentation(request),
    severity: "warning" as const,
    toolName: request.toolName,
    toolCallId: request.toolCallId,
    allowedDecisions: [
      PluginApprovalResolutions.ALLOW_ONCE,
      PluginApprovalResolutions.ALLOW_ALWAYS,
      PluginApprovalResolutions.DENY,
    ],
    timeoutMs,
  };
  const requestResult = approvalHost
    ? await approvalHost.requestApproval({
        ...approvalRequest,
        transportTimeoutMs,
        signal: request.signal,
      })
    : await callGatewayTool<{ id?: string; decision?: string | null }>(
        "plugin.approval.request",
        { timeoutMs: transportTimeoutMs },
        {
          ...approvalRequest,
          pluginId: `openclaw-native-hook-relay-${request.provider}`,
          agentId: request.agentId,
          sessionKey: request.sessionKey,
          twoPhase: true,
        },
        { expectFinal: false, signal: request.signal },
      );
  request.signal?.throwIfAborted();
  const approvalId = requestResult?.id;
  if (!approvalId) {
    return "defer";
  }
  let decision: string | null | undefined;
  if (Object.hasOwn(requestResult ?? {}, "decision")) {
    decision = requestResult.decision;
  } else {
    const waitResult = await waitForNativeHookRelayApprovalDecision({
      approvalId,
      signal: request.signal,
      timeoutMs,
      approvalHost,
    });
    if (!waitResult || waitResult.id !== approvalId) {
      return "defer";
    }
    if (waitResult.decision == null && waitResult.terminalReason === "timeout") {
      return "timed-out";
    }
    decision = waitResult.decision;
  }
  if (decision === PluginApprovalResolutions.ALLOW_ONCE) {
    return "allow";
  }
  if (decision === PluginApprovalResolutions.ALLOW_ALWAYS) {
    return "allow-always";
  }
  if (decision === PluginApprovalResolutions.DENY) {
    return "deny";
  }
  // A two-phase request can return a null decision immediately when there is no route.
  return decision == null ? "unavailable" : "defer";
}

async function waitForNativeHookRelayApprovalDecision(params: {
  approvalId: string;
  signal?: AbortSignal;
  timeoutMs: number;
  approvalHost?: NativeHookRelayRegistration["approvalHost"];
}): Promise<PermissionWaitResult | undefined> {
  const transportTimeoutMs = params.timeoutMs + PLUGIN_APPROVAL_RESPONSE_GRACE_MS;
  const pending = params.approvalHost
    ? params.approvalHost
        .waitForApproval({
          approvalId: params.approvalId,
          timeoutMs: params.timeoutMs,
          transportTimeoutMs,
          signal: params.signal,
        })
        .then((result) => (result ? { ...result, id: params.approvalId } : undefined))
    : callGatewayTool<PermissionWaitResult>(
        "plugin.approval.waitDecision",
        { timeoutMs: transportTimeoutMs },
        { id: params.approvalId },
        { signal: params.signal },
      );
  return pending.catch((error: unknown) => {
    if (isApprovalNotFoundError(error)) {
      return undefined;
    }
    throw error;
  });
}

export function setNativeHookRelayPermissionApprovalRequesterForTests(
  requester: NativeHookRelayPermissionApprovalRequester,
): void {
  nativeHookRelayPermissionApprovalRequester = requester;
}

export function setNativeHookRelayDeferredToolApprovalRequesterForTests(
  requester: NativeHookRelayDeferredToolApprovalRequester,
): void {
  nativeHookRelayDeferredToolApprovalRequester = requester;
}

export function clearNativeHookRelayPermissionsForTests(): void {
  for (const approval of pendingPermissionApprovals.values()) {
    approval.controller.abort();
  }
  pendingPermissionApprovals.clear();
  for (const pendingApproval of pendingPreToolUseApprovals.values()) {
    cancelDeferredPluginToolApproval(pendingApproval.deferredApproval);
  }
  pendingPreToolUseApprovals.clear();
  permissionApprovalWindows.clear();
  permissionAllowAlwaysApprovals.clear();
  nativeHookRelayPermissionApprovalRequester = requestNativeHookRelayPermissionApproval;
  nativeHookRelayDeferredToolApprovalRequester = requestDeferredPluginToolApproval;
}
