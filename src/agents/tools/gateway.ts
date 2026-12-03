import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { SYSTEM_RUN_EXECUTION_CONTEXT_CAPABILITY } from "../../../packages/gateway-protocol/src/system-run-execution-context.js";
import { getRuntimeConfig, resolveGatewayPort } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createAgentRuntimeAutomaticChangePolicyHandoff } from "../../gateway/agent-runtime-automatic-change-policy.js";
import {
  createAgentRuntimeExecutionLineageHandoff,
  readAgentRuntimeExecutionLineage,
} from "../../gateway/agent-runtime-execution-lineage.js";
import {
  createAgentRuntimeIdentity,
  mintAgentRuntimeIdentityToken,
  verifyAgentRuntimeIdentityToken,
  type AgentRuntimeIdentity,
  type AgentRuntimeIdentityTokenParams,
} from "../../gateway/agent-runtime-identity-token.js";
import { callGateway, type CallGatewayOptions } from "../../gateway/call.js";
import { resolveGatewayCredentialsFromConfig, trimToUndefined } from "../../gateway/credentials.js";
import { resolveMessageActionTurnCapability } from "../../gateway/message-action-turn-capability.js";
import {
  resolveLeastPrivilegeOperatorScopesForMethod,
  type OperatorScope,
} from "../../gateway/method-scopes.js";
import { getOperatorApprovalRuntimeToken } from "../../gateway/operator-approval-runtime-token.js";
import {
  claimAgentRunApprovalAuthority,
  getActiveAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import {
  loadDeviceIdentityIfPresentAsync,
  loadOrCreateDeviceIdentityAsync,
} from "../../infra/device-identity-async.js";
import type { DeviceIdentity } from "../../infra/device-identity.js";
import { prepareQuestionGatewayDispatch } from "../harness/host-private-capabilities.js";
import { readPositiveIntegerParam, readToolStringParam } from "./common.js";
import { hasInProcessGatewayToolCaller } from "./gateway-caller-availability.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { getGatewaySessionSpawnContext } from "./gateway-session-spawn-context.js";
import { getGatewaySessionSpawnParentExecutionIdentityToken } from "./gateway-session-spawn-execution-identity.js";
import {
  isStaleGatewayAgentRuntimeIdentityRejection,
  isStaleGatewayNodeInvokeTurnSourceRejection,
  staleGatewayAgentRuntimeIdentityError,
} from "./gateway-transport-errors.js";
import { canonicalizeToolGatewayWsUrl } from "./gateway-url.js";

export type GatewayCallOptions = {
  gatewayUrl?: string;
  gatewayToken?: string;
  timeoutMs?: number;
};

/** Presentation hint from the admitted operator source; RPC admission remains authoritative. */
export function readGatewayToolOperatorScopes(): readonly string[] | undefined {
  const authority = getGatewayToolCallerIdentity()?.operatorAuthority;
  return authority ? [...authority.scopes] : undefined;
}

type GatewayOverrideTarget = "local" | "remote";

export function readGatewayCallOptions(params: Record<string, unknown>): GatewayCallOptions {
  return {
    gatewayUrl: readToolStringParam(params, "gatewayUrl", { trim: false }),
    gatewayToken: readToolStringParam(params, "gatewayToken", { trim: false }),
    timeoutMs: readPositiveIntegerParam(params, "timeoutMs"),
  };
}

function resolveLocalGatewayUrlKeys(cfg: OpenClawConfig): Set<string> {
  const port = resolveGatewayPort(cfg);
  return new Set<string>([
    `ws://127.0.0.1:${port}`,
    `wss://127.0.0.1:${port}`,
    `ws://localhost:${port}`,
    `wss://localhost:${port}`,
    `ws://[::1]:${port}`,
    `wss://[::1]:${port}`,
  ]);
}

function resolveConfiguredRemoteGatewayKey(cfg: OpenClawConfig): string | undefined {
  const remoteUrl = normalizeOptionalString(cfg.gateway?.remote?.url) ?? "";
  if (remoteUrl) {
    try {
      return canonicalizeToolGatewayWsUrl(remoteUrl).key;
    } catch {
      // Misconfigured remote URL should not make ordinary tool calls fail; only explicit
      // gatewayUrl overrides need strict validation.
    }
  }
  return undefined;
}

function resolveDefaultGatewayTarget(params: {
  cfg: OpenClawConfig;
  envGatewayUrl?: string;
}): GatewayOverrideTarget {
  if (params.envGatewayUrl) {
    // Match operator-approvals-client: env-selected URLs may be tunnels or other gateways,
    // so loopback alone must not grant local approval-runtime authority.
    return "remote";
  }
  if (
    params.cfg.gateway?.mode === "remote" &&
    normalizeOptionalString(params.cfg.gateway.remote?.url)
  ) {
    return "remote";
  }
  return "local";
}

function validateGatewayUrlOverrideForAgentTools(params: {
  cfg: OpenClawConfig;
  urlOverride: string;
}): { url: string; target: GatewayOverrideTarget } {
  const { cfg } = params;
  const localAllowed = resolveLocalGatewayUrlKeys(cfg);
  const remoteKey = resolveConfiguredRemoteGatewayKey(cfg);

  const parsed = canonicalizeToolGatewayWsUrl(params.urlOverride);
  if (localAllowed.has(parsed.key)) {
    return { url: parsed.origin, target: "local" };
  }
  if (remoteKey && parsed.key === remoteKey) {
    return { url: parsed.origin, target: "remote" };
  }
  const port = resolveGatewayPort(cfg);
  throw new Error(
    [
      "gatewayUrl override rejected.",
      `Allowed: ws(s) loopback on port ${port} (127.0.0.1/localhost/[::1])`,
      "Or: configure gateway.remote.url and omit gatewayUrl to use the configured remote gateway.",
    ].join(" "),
  );
}

function resolveGatewayOverrideToken(params: {
  cfg: OpenClawConfig;
  target: GatewayOverrideTarget;
  explicitToken?: string;
}): string | undefined {
  if (params.explicitToken) {
    return params.explicitToken;
  }
  return resolveGatewayCredentialsFromConfig({
    cfg: params.cfg,
    env: process.env,
    modeOverride: params.target,
    remoteTokenFallback: params.target === "remote" ? "remote-only" : "remote-env-local",
    remotePasswordFallback: params.target === "remote" ? "remote-only" : "remote-env-local",
  }).token;
}

export function resolveGatewayOptions(opts?: GatewayCallOptions) {
  const cfg = getRuntimeConfig();
  const validatedOverride =
    trimToUndefined(opts?.gatewayUrl) !== undefined
      ? validateGatewayUrlOverrideForAgentTools({
          cfg,
          urlOverride: String(opts?.gatewayUrl),
        })
      : undefined;
  const explicitToken = trimToUndefined(opts?.gatewayToken);
  // An override naming the configured remote Gateway in remote mode resolves like no override,
  // so URL, credentials and TLS pin come from the configured remote connection.
  const configuredRemoteOverride =
    validatedOverride?.target === "remote" && cfg.gateway?.mode === "remote";
  const resolveGatewayContext = getGatewayToolCallerIdentity()?.gatewayContextResolver;
  const context =
    cfg.gateway?.mode === "remote" && !validatedOverride && !explicitToken && resolveGatewayContext
      ? resolveGatewayContext()
      : undefined;
  const localConfig =
    context && context.localEmbedded !== true ? context.getRuntimeConfig() : undefined;
  const token =
    validatedOverride && !configuredRemoteOverride
      ? resolveGatewayOverrideToken({
          cfg,
          target: validatedOverride.target,
          explicitToken,
        })
      : explicitToken;
  const timeoutMs = resolveIntegerOption(opts?.timeoutMs, 30_000, { min: 1 });
  const envGatewayUrl = trimToUndefined(process.env.OPENCLAW_GATEWAY_URL);
  const target: GatewayOverrideTarget = localConfig
    ? "local"
    : (validatedOverride?.target ?? resolveDefaultGatewayTarget({ cfg, envGatewayUrl }));
  return {
    url: configuredRemoteOverride ? undefined : validatedOverride?.url,
    token,
    timeoutMs,
    target,
    ignoreEnvUrlOverride: localConfig !== undefined || configuredRemoteOverride,
    ...(localConfig
      ? {
          config: localConfig,
          localPortOverride: resolveGatewayPort(localConfig),
          tlsFingerprint: context?.gatewayTlsFingerprint,
        }
      : {}),
  };
}

const APPROVAL_RUNTIME_METHODS = new Set<string>([
  "exec.approval.request",
  "exec.approval.resolve",
  "exec.approval.waitDecision",
  "plugin.approval.request",
  "plugin.approval.waitDecision",
]);

const AGENT_RUNTIME_IDENTITY_METHODS = new Set<string>([
  "exec.approval.request",
  "plugin.approval.request",
  "openclaw.chat",
  "wake",
  "cron.list",
  "cron.get",
  "cron.scratch.get",
  "cron.scratch.set",
  "cron.add",
  "cron.update",
  "cron.remove",
  "cron.bind",
  "cron.run",
  "cron.runs",
  "secrets.store.delete",
]);

const OPTIONAL_LOCAL_AGENT_RUNTIME_IDENTITY_METHODS = new Set<string>([
  "exec.approval.waitDecision",
  "ui.command",
  "node.invoke",
  "computer.invoke",
  "question.request",
]);

async function resolveApprovalRuntimeTokenForGatewayTool(params: {
  method: string;
  opts: GatewayCallOptions;
  target: GatewayOverrideTarget;
}): Promise<string | undefined> {
  if (!APPROVAL_RUNTIME_METHODS.has(params.method)) {
    return undefined;
  }
  if (trimToUndefined(params.opts.gatewayUrl) !== undefined) {
    // Runtime approval tokens are scoped to the local approval bridge, not arbitrary
    // caller-supplied gateway URLs.
    return undefined;
  }
  if (params.target !== "local") {
    return undefined;
  }
  return getOperatorApprovalRuntimeToken();
}

function isApprovalReplayNodeSystemRun(method: string, callParams: unknown): boolean {
  const invoke = method === "node.invoke" ? asNullableRecord(callParams) : null;
  const run = invoke?.command === "system.run" ? asNullableRecord(invoke.params) : null;
  const decision = normalizeOptionalString(run?.approvalDecision);
  return run?.approved === true || decision === "allow-once" || decision === "allow-always";
}

function attachNodeInvokeTurnSource(method: string, params: unknown): unknown {
  if (method !== "node.invoke") {
    return params;
  }
  const invoke = asNullableRecord(params);
  const caller = getGatewayToolCallerIdentity();
  if (!invoke || !caller) {
    return params;
  }
  return {
    ...omitNodeInvokeTurnSource(invoke),
    ...(caller.turnSourceChannel ? { turnSourceChannel: caller.turnSourceChannel } : {}),
    ...(caller.turnSourceTo ? { turnSourceTo: caller.turnSourceTo } : {}),
    ...(caller.turnSourceAccountId ? { turnSourceAccountId: caller.turnSourceAccountId } : {}),
    ...(caller.turnSourceThreadId !== undefined
      ? { turnSourceThreadId: caller.turnSourceThreadId }
      : {}),
  };
}

function omitNodeInvokeTurnSource(invoke: Record<string, unknown>): Record<string, unknown> {
  const legacyParams = { ...invoke };
  delete legacyParams.turnSourceChannel;
  delete legacyParams.turnSourceTo;
  delete legacyParams.turnSourceAccountId;
  delete legacyParams.turnSourceThreadId;
  return legacyParams;
}

function stripNodeInvokeTurnSource(params: unknown): unknown {
  const invoke = asNullableRecord(params);
  return invoke ? omitNodeInvokeTurnSource(invoke) : params;
}

async function resolveApprovalRequesterDeviceIdentityForGatewayTool(params: {
  method: string;
  callParams: unknown;
  opts: GatewayCallOptions;
  approvalRuntimeToken: string | undefined;
}): Promise<DeviceIdentity | undefined> {
  const isApprovalRuntimeMethod = APPROVAL_RUNTIME_METHODS.has(params.method);
  const isNodeApprovalReplay = isApprovalReplayNodeSystemRun(params.method, params.callParams);
  if (!isApprovalRuntimeMethod && !isNodeApprovalReplay) {
    return undefined;
  }
  if (isApprovalRuntimeMethod && trimToUndefined(params.opts.gatewayUrl) !== undefined) {
    return undefined;
  }
  if (params.approvalRuntimeToken !== undefined) {
    // The approval-runtime token already proves this is the local approval bridge, and
    // the gateway grants record visibility from it. Sending the shared device identity
    // too would put the connect back under that device's paired role/scope baseline,
    // so an operator paired before operator.approvals existed can never reach the
    // prompt that would re-pair it. Same rule as the operator approvals client.
    return undefined;
  }
  try {
    if (isNodeApprovalReplay) {
      // Replay must reuse the identity present when the approval was registered.
      // Creating one here could turn a device-less record into a different identity.
      const identity = await loadDeviceIdentityIfPresentAsync();
      if (!identity) {
        throw new Error("device identity is not persisted");
      }
      return identity;
    }
    return await loadOrCreateDeviceIdentityAsync();
  } catch (error) {
    if (isNodeApprovalReplay) {
      throw new Error(
        [
          "approved node gateway calls require a stable device identity.",
          "Fix the OpenClaw state directory permissions and retry the approval.",
        ].join(" "),
        { cause: error },
      );
    }
    throw new Error(
      [
        "remote approval gateway calls require a stable device identity.",
        "Fix the OpenClaw state directory permissions or use the local approval-runtime gateway.",
      ].join(" "),
      { cause: error },
    );
  }
}

async function resolveAgentRuntimeIdentityForGatewayTool(params: {
  method: string;
  opts: GatewayCallOptions;
  target: GatewayOverrideTarget;
  required?: boolean;
  signal?: AbortSignal;
  inProcess: boolean;
  nodeInvokeToolCallId?: string;
}): Promise<string | AgentRuntimeIdentity | undefined> {
  const optionalLocalIdentity = OPTIONAL_LOCAL_AGENT_RUNTIME_IDENTITY_METHODS.has(params.method);
  if (
    !params.required &&
    !AGENT_RUNTIME_IDENTITY_METHODS.has(params.method) &&
    !optionalLocalIdentity
  ) {
    return undefined;
  }
  const identity = getGatewayToolCallerIdentity();
  if (!identity) {
    if (params.required) {
      throw new Error("trusted agent runtime identity required for this gateway call");
    }
    return undefined;
  }
  const hasGatewayUrlOverride = trimToUndefined(params.opts.gatewayUrl) !== undefined;
  const hasGatewayTokenOverride = trimToUndefined(params.opts.gatewayToken) !== undefined;
  const nodeInvokeToolCallId = normalizeOptionalString(params.nodeInvokeToolCallId);
  if (hasGatewayUrlOverride || hasGatewayTokenOverride || params.target !== "local") {
    // Optional provenance must never turn a supported remote call into an auth failure.
    if (optionalLocalIdentity && !params.required) {
      return undefined;
    }
    throw new Error("agent gateway calls require the trusted local gateway context");
  }
  if (identity.signedAgentRuntimeIdentityToken) {
    if (!params.inProcess) {
      return identity.signedAgentRuntimeIdentityToken;
    }
    const verified = await verifyAgentRuntimeIdentityToken(
      identity.signedAgentRuntimeIdentityToken,
    );
    if (!verified) {
      throw new Error("invalid agent runtime identity token");
    }
    // The current host knows this exact invocation. A worker's opaque run token
    // cannot attest to a specific call and is never rewritten for a wire request.
    return nodeInvokeToolCallId ? { ...verified, nodeInvokeToolCallId } : verified;
  }
  // Independent CLI runs have local claims, not authority in the target Gateway.
  if (optionalLocalIdentity && !params.required && !identity.gatewayContextResolver) {
    return undefined;
  }
  if (!identity.operationalRunInstance) {
    if (optionalLocalIdentity && !params.required) {
      return undefined;
    }
    throw new Error("trusted operational run instance required for this gateway call");
  }
  let lineageHandoff: ReturnType<typeof createAgentRuntimeExecutionLineageHandoff>;
  let automaticChangePolicyHandoff: ReturnType<
    typeof createAgentRuntimeAutomaticChangePolicyHandoff
  >;
  try {
    const sessionSpawnContext = getGatewaySessionSpawnContext();
    const parentExecutionIdentityToken = getGatewaySessionSpawnParentExecutionIdentityToken();
    const activeAuthority =
      identity.approvalAuthority ??
      getActiveAgentRunDelegatedAuthority(identity.operationalRunInstance);
    const executionLineage = readAgentRuntimeExecutionLineage(sessionSpawnContext);
    if (executionLineage && !activeAuthority) {
      throw new Error("execution lineage handoff requires active parent authority");
    }
    lineageHandoff =
      sessionSpawnContext && executionLineage && activeAuthority
        ? createAgentRuntimeExecutionLineageHandoff({
            agentId: identity.agentId,
            sessionKey: identity.sessionKey,
            operationalRunInstance: identity.operationalRunInstance,
            delegatedAuthority: activeAuthority,
            ...(parentExecutionIdentityToken
              ? { executionIdentity: parentExecutionIdentityToken }
              : {}),
            sessionSpawnContext,
          })
        : undefined;
    if (executionLineage && !lineageHandoff) {
      throw new Error("execution lineage handoff could not bind the parent admission");
    }
    // A request lifetime narrows inherited tool lifetimes; neither may replace the other.
    const approvalSignals =
      params.method === "exec.approval.request" ||
      params.method === "plugin.approval.request" ||
      params.method === "openclaw.chat"
        ? [...(identity.approvalSignals ?? []), ...(params.signal ? [params.signal] : [])]
        : undefined;
    const approvalAuthority =
      activeAuthority && approvalSignals?.length
        ? claimAgentRunApprovalAuthority(activeAuthority, approvalSignals)
        : activeAuthority;
    // Hand the current-policy closure to the target Gateway for a signed wire Full Access
    // grant. The token carries only this opaque id; the closure itself never leaves the
    // process as data, and a missing closure still routes the change to a human.
    automaticChangePolicyHandoff =
      params.method === "openclaw.chat" &&
      identity.fullPermission === true &&
      identity.assertAutoApproveChangesCurrent &&
      approvalAuthority
        ? createAgentRuntimeAutomaticChangePolicyHandoff({
            agentId: identity.agentId,
            sessionKey: identity.sessionKey,
            operationalRunInstance: identity.operationalRunInstance,
            delegatedAuthority: approvalAuthority,
            assertion: identity.assertAutoApproveChangesCurrent,
          })
        : undefined;
    const prepared: AgentRuntimeIdentityTokenParams = {
      ...identity,
      operationalRunInstance: identity.operationalRunInstance,
      ...(nodeInvokeToolCallId ? { nodeInvokeToolCallId } : {}),
      approvalAuthority,
      fullPermission: params.method === "openclaw.chat" && identity.fullPermission === true,
      ...(lineageHandoff ? { executionIdentityToken: undefined } : {}),
      ...(automaticChangePolicyHandoff
        ? { automaticChangePolicyHandoffId: automaticChangePolicyHandoff.id }
        : {}),
      ...(lineageHandoff
        ? { executionLineageHandoffId: lineageHandoff.id }
        : sessionSpawnContext
          ? { executionIdentityToken: parentExecutionIdentityToken, sessionSpawnContext }
          : {}),
    };
    if (!params.inProcess) {
      return await mintAgentRuntimeIdentityToken(prepared);
    }
    const runtimeIdentity = await createAgentRuntimeIdentity(prepared);
    if (!runtimeIdentity) {
      throw new Error("invalid agent runtime identity");
    }
    return runtimeIdentity;
  } catch (error) {
    lineageHandoff?.revoke();
    automaticChangePolicyHandoff?.revoke();
    if (optionalLocalIdentity && !params.required) {
      return undefined;
    }
    throw error;
  }
}

type MessageActionAgentRuntimeIdentityParams = {
  opts: GatewayCallOptions;
  target: "local" | "remote";
  turnCapability?: string;
  turnCapabilitySessionKey?: string;
  runId?: string;
  sessionId?: string;
  sourceReplyFinal?: boolean;
  sourceReplyToolCallId?: string;
};

async function resolveMessageActionIdentity<T>(
  params: MessageActionAgentRuntimeIdentityParams,
  createIdentity: (params: AgentRuntimeIdentityTokenParams) => Promise<T | undefined>,
): Promise<T | undefined> {
  const terminalSourceReply = params.sourceReplyFinal === true;
  const sourceReplyToolCallId = normalizeOptionalString(params.sourceReplyToolCallId);
  if (terminalSourceReply && !sourceReplyToolCallId) {
    throw new Error("terminal source reply requires tool-call correlation");
  }
  const identity = getGatewayToolCallerIdentity();
  if (!identity) {
    if (terminalSourceReply) {
      throw new Error("terminal source reply requires trusted agent runtime identity");
    }
    return undefined;
  }
  const hasGatewayUrlOverride = trimToUndefined(params.opts.gatewayUrl) !== undefined;
  const hasGatewayTokenOverride = trimToUndefined(params.opts.gatewayToken) !== undefined;
  const usesUntrustedGatewayContext =
    hasGatewayUrlOverride || hasGatewayTokenOverride || params.target !== "local";
  if (usesUntrustedGatewayContext && !terminalSourceReply) {
    return undefined;
  }
  const turnCapabilitySessionKey =
    normalizeOptionalString(params.turnCapabilitySessionKey) ?? identity.sessionKey;
  const messageActionContext = resolveMessageActionTurnCapability({
    token: params.turnCapability,
    agentId: identity.agentId,
    runId: params.runId,
    sessionKey: turnCapabilitySessionKey,
    sessionId: params.sessionId,
  });
  if (!messageActionContext) {
    if (terminalSourceReply) {
      throw new Error(
        "terminal source reply requires an active turn capability. This run has no live source turn to finish (it ended, or this is a heartbeat or background run), so changing channel or target will not help. To deliver the message anyway, send it again with final=false.",
      );
    }
    return undefined;
  }
  if (
    terminalSourceReply &&
    !normalizeOptionalString(messageActionContext.toolContext?.currentSourceTurnId)
  ) {
    throw new Error("terminal source reply requires source-turn correlation");
  }
  if (usesUntrustedGatewayContext) {
    // Remote gateways cannot trust caller-supplied turn metadata. Keep source
    // completion authority in the originating agent process.
    return undefined;
  }
  if (!identity.operationalRunInstance) {
    if (terminalSourceReply) {
      throw new Error("terminal source reply requires a trusted operational run instance");
    }
    return undefined;
  }
  const resolvedMessageActionContext = {
    ...messageActionContext,
    turnCapability: params.turnCapability,
    ...(terminalSourceReply
      ? { sourceReplyFinal: true as const, sourceReplyToolCallId: sourceReplyToolCallId! }
      : {
          ...(params.sourceReplyFinal === false ? { sourceReplyFinal: false as const } : {}),
          ...(sourceReplyToolCallId ? { sourceReplyToolCallId } : {}),
        }),
  };
  return await createIdentity({
    ...identity,
    sessionKey: turnCapabilitySessionKey,
    operationalRunInstance: identity.operationalRunInstance,
    messageActionContext: resolvedMessageActionContext,
  });
}

export async function resolveMessageActionAgentRuntimeIdentityToken(
  params: MessageActionAgentRuntimeIdentityParams,
): Promise<string | undefined> {
  return await resolveMessageActionIdentity(params, mintAgentRuntimeIdentityToken);
}

export async function resolveMessageActionAgentRuntimeIdentity(
  params: MessageActionAgentRuntimeIdentityParams,
): Promise<AgentRuntimeIdentity | undefined> {
  return await resolveMessageActionIdentity(params, async (prepared) => {
    const identity = await createAgentRuntimeIdentity(prepared);
    if (!identity) {
      throw new Error("invalid agent runtime identity");
    }
    return identity;
  });
}

/** Explicit destinations remain transport calls; retired hosted bindings must reject locally. */
export function shouldUseInProcessGatewayTool(opts: GatewayCallOptions): boolean {
  return (
    !trimToUndefined(opts.gatewayUrl) &&
    !trimToUndefined(opts.gatewayToken) &&
    hasInProcessGatewayToolCaller()
  );
}

export async function callGatewayTool<T = Record<string, unknown>>(
  method: string,
  opts: GatewayCallOptions,
  params?: unknown,
  extra?: {
    expectFinal?: boolean;
    scopes?: OperatorScope[];
    requireAgentRuntimeIdentity?: boolean;
    /** Host-owned provenance. Never copy this value from node.invoke params. */
    nodeInvokeToolCallId?: string;
    signal?: AbortSignal;
    onHelloOk?: CallGatewayOptions["onHelloOk"];
    dispatchAuthority?: Parameters<typeof prepareQuestionGatewayDispatch>[0];
  },
) {
  const dispatchAuthority = extra?.dispatchAuthority;
  if (
    dispatchAuthority &&
    (dispatchAuthority.version !== 2 || typeof dispatchAuthority.assertCurrent !== "function")
  ) {
    throw new Error("Gateway dispatch authority requires version 2 and a synchronous assertion");
  }
  const inProcess = shouldUseInProcessGatewayTool(opts);
  const gateway = resolveGatewayOptions(opts);
  const resolveGatewayContext = getGatewayToolCallerIdentity()?.gatewayContextResolver;
  const callParams = attachNodeInvokeTurnSource(method, params);
  const nodeInvoke = method === "node.invoke" ? asNullableRecord(callParams) : null;
  const scopes = Array.isArray(extra?.scopes)
    ? extra.scopes
    : resolveLeastPrivilegeOperatorScopesForMethod(method, callParams);
  const runtimeIdentity = await resolveAgentRuntimeIdentityForGatewayTool({
    method,
    opts,
    target: inProcess ? "local" : gateway.target,
    required: extra?.requireAgentRuntimeIdentity,
    nodeInvokeToolCallId: method === "node.invoke" ? extra?.nodeInvokeToolCallId : undefined,
    signal: extra?.signal,
    inProcess,
  });
  if (inProcess) {
    if (typeof runtimeIdentity === "string") {
      throw new Error("in-process Gateway requests require an internal runtime identity");
    }
    const { callAgentToolGatewayRequest, withAgentToolGatewayRuntimeIdentity } =
      await import("./in-process-gateway.js");
    return await callAgentToolGatewayRequest<T>(
      withAgentToolGatewayRuntimeIdentity(
        {
          method,
          params: callParams,
          timeoutMs: gateway.timeoutMs,
          signal: extra?.signal,
          expectFinal: extra?.expectFinal,
          ...prepareQuestionGatewayDispatch(dispatchAuthority, true),
          ...(Array.isArray(extra?.scopes) ? { scopes } : {}),
        },
        runtimeIdentity,
      ),
    );
  }
  const agentRuntimeIdentityToken =
    typeof runtimeIdentity === "string" ? runtimeIdentity : undefined;
  const approvalRuntimeToken = await resolveApprovalRuntimeTokenForGatewayTool({
    method,
    opts,
    target: gateway.target,
  });
  const deviceIdentity = await resolveApprovalRequesterDeviceIdentityForGatewayTool({
    method,
    callParams,
    opts,
    approvalRuntimeToken,
  });
  const callOptions = {
    ...(gateway.localPortOverride !== undefined
      ? {
          config: gateway.config,
          localPortOverride: gateway.localPortOverride,
          tlsFingerprint: gateway.tlsFingerprint,
        }
      : {}),
    ignoreEnvUrlOverride: gateway.ignoreEnvUrlOverride,
    url: gateway.url,
    token: gateway.token,
    method,
    params: callParams,
    timeoutMs: gateway.timeoutMs,
    signal: extra?.signal,
    expectFinal: extra?.expectFinal,
    onHelloOk: extra?.onHelloOk,
    requiredCapabilities:
      (nodeInvoke?.command === "system.run" || nodeInvoke?.command === "system.run.prepare") &&
      asNullableRecord(nodeInvoke.params)?.executionContext !== undefined
        ? [SYSTEM_RUN_EXECUTION_CONTEXT_CAPABILITY]
        : undefined,
    ...prepareQuestionGatewayDispatch(dispatchAuthority),
    clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
    clientDisplayName: "agent",
    mode: GATEWAY_CLIENT_MODES.BACKEND,
    ...(approvalRuntimeToken ? { approvalRuntimeToken } : {}),
    ...(agentRuntimeIdentityToken ? { agentRuntimeIdentityToken } : {}),
    ...(deviceIdentity ? { deviceIdentity } : {}),
    scopes,
  };
  const dispatch = (options: typeof callOptions) => {
    // Token minting and a prior RPC may await; never downgrade a retired owner.
    if (resolveGatewayContext && !resolveGatewayContext()) {
      throw new Error("The admitting Gateway is no longer available. Retry from a new agent run.");
    }
    return callGateway<T>(options);
  };
  try {
    return await dispatch(callOptions);
  } catch (error) {
    if (method === "node.invoke" && isStaleGatewayNodeInvokeTurnSourceRejection(error)) {
      return await dispatch({
        ...callOptions,
        params: stripNodeInvokeTurnSource(callOptions.params),
      });
    }
    if (agentRuntimeIdentityToken && isStaleGatewayAgentRuntimeIdentityRejection(error)) {
      if (method === "node.invoke" && extra?.requireAgentRuntimeIdentity !== true) {
        return await dispatch({
          ...callOptions,
          params: stripNodeInvokeTurnSource(callOptions.params),
          agentRuntimeIdentityToken: undefined,
        });
      }
      throw staleGatewayAgentRuntimeIdentityError(error);
    }
    throw error;
  }
}
