import { parseStrictNonNegativeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { GatewayProtocolRequestError } from "../../packages/gateway-client/src/protocol-request.js";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { AgentsListResult } from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import {
  AgentSelectionRequiredError,
  listAgentIds,
  tryResolveAgentOperationAgentId,
  tryResolveSoleAgentId,
} from "../agents/agent-scope-config.js";
import { resolveAgentTimeoutMs } from "../agents/timeout.js";
import { formatCliCommand } from "../cli/command-format.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { readCliGatewayRunFailure, recordCliGatewayRunFailure } from "../cli/failure-output.js";
import { prepareCliGatewayStateAccess } from "../cli/gateway-rpc.runtime.js";
import { withProgress } from "../cli/progress.js";
import {
  readGatewayDispatchConfig,
  readGatewayDispatchConfigWithShellEnvFallback,
} from "../config/gateway-dispatch-config.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GatewayFeatureUnsupportedError } from "../gateway/call-required-features.js";
import {
  callGateway,
  isGatewayCredentialsRequiredError,
  isGatewayExplicitAuthRequiredError,
  isGatewayTransportError,
  randomIdempotencyKey,
  type GatewayRequestFunction,
} from "../gateway/call.js";
import { cliGatewayTraceOptions } from "../gateway/cli-trace.js";
import { isGatewaySecretRefUnavailableError } from "../gateway/credentials.js";
import { READ_SCOPE } from "../gateway/operator-scopes.js";
import { isGatewayRpcUnavailableError } from "../gateway/transport-error.js";
import { createProcessSignalBridge, type ProcessSignal } from "../infra/process-signal-bridge.js";
import { findStartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import { routeLogsToStderr } from "../logging/console.js";
import {
  buildAgentMainSessionKey,
  classifySessionKeyShape,
  isUnscopedSessionKeySentinel,
  normalizeAgentId,
  normalizeAgentIdSelectorStrict,
  resolveAgentIdFromSessionKey,
  scopeLegacySessionKeyToAgent,
} from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
import { normalizeMessageChannel } from "../utils/message-channel-normalize.js";
import { sleep } from "../utils/sleep.js";
import { resolveAgentGatewayIdentity } from "./agent-gateway-identity.js";
import {
  createYieldFollower,
  formatGatewayAgentJsonEnvelope,
  printAgentReplyPayloads,
  printGatewayAgentReply,
  readAcceptedRunContext,
  type GatewayAgentResponse,
} from "./agent-gateway-reply.js";
import { markAgentRunExitCode, runLocalAgentCliTurn } from "./agent-local-turn.js";
import { readAgentMessageFile } from "./agent-message-input.js";

const GATEWAY_TRANSIENT_CONNECT_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 15_000] as const;
// Retries after 1, 2, 5 and 10 s cover a Gateway that is down for about 18 s, such as an update restart.
const GATEWAY_UNAVAILABLE_CONNECT_RETRIES = 4;
const GATEWAY_RETURN_WAIT_SECONDS = 600;
const GATEWAY_RETURN_NOTICE_MS = 60_000;

class GatewayTurnRestartedError extends Error {
  constructor(readonly turnWasRunning: boolean) {
    super("The Gateway restarted before this turn finished.");
    this.name = "GatewayTurnRestartedError";
  }
}

type AgentCliOpts = {
  message?: string;
  messageFile?: string;
  agent?: string;
  model?: string;
  to?: string;
  sessionId?: string;
  sessionKey?: string;
  thinking?: string;
  verbose?: string;
  json?: boolean;
  timeout?: string;
  deliver?: boolean;
  channel?: string;
  replyTo?: string;
  replyChannel?: string;
  replyAccount?: string;
  bestEffortDeliver?: boolean;
  lane?: string;
  runId?: string;
  extraSystemPrompt?: string;
  local?: boolean;
};
type RemoteGatewayRoster = {
  agentIds: string[];
  defaultId: string;
  ownership?: AgentsListResult["ownership"];
  selectionRequired: boolean;
  mainKey: string;
  scope: AgentsListResult["scope"];
};
type AgentDispatchOpts = Omit<AgentCliOpts, "messageFile"> & {
  message: string;
  gatewayDispatchConfig?: OpenClawConfig;
  remoteGatewayRoster?: RemoteGatewayRoster;
  localGatewayCompatibilityAgentId?: string;
};

type GatewayAbortRequest = (...args: Parameters<GatewayRequestFunction>) => Promise<unknown>;

function usesImplicitRemoteCompatibilityDefault(roster: RemoteGatewayRoster): boolean {
  return (
    !roster.selectionRequired &&
    (roster.ownership === "legacy" || (!roster.ownership && roster.agentIds.length > 1))
  );
}

function resolveImplicitCliAgentId(cfg: OpenClawConfig, remote?: RemoteGatewayRoster): string {
  const selected = remote
    ? remote.selectionRequired
      ? undefined
      : remote.defaultId
    : tryResolveAgentOperationAgentId(cfg);
  if (selected) {
    return selected;
  }
  const agentIds = remote?.agentIds ?? listAgentIds(cfg);
  throw new AgentSelectionRequiredError(agentIds, {
    surface: "agent turn",
    hint: `Pass --agent <id> to select one of: ${agentIds.join(", ")}.`,
  });
}

const GATEWAY_ABORT_RETRY_DELAYS_MS = [50, 150, 300, 600] as const;
const GATEWAY_ABORT_REQUEST_TIMEOUT_MS = 2_000;
const AGENT_CLI_SIGNAL_EXIT_CODES: Record<ProcessSignal, number> = {
  SIGINT: 130,
  SIGTERM: 143,
};

async function loadRuntimeConfig(): Promise<OpenClawConfig> {
  const { captureRuntimeConfigAsyncReader } = await import("../config/io.js");
  return await captureRuntimeConfigAsyncReader()();
}

function usesRemoteGateway(cfg: OpenClawConfig): boolean {
  return Boolean(
    cfg.gateway?.mode === "remote" || normalizeOptionalString(process.env.OPENCLAW_GATEWAY_URL),
  );
}

async function loadRemoteGatewayRoster(cfg: OpenClawConfig): Promise<RemoteGatewayRoster> {
  const result = await callGateway<AgentsListResult>({
    method: "agents.list",
    beforeDeviceIdentityLoad: prepareCliGatewayStateAccess,
    params: {},
    config: cfg,
    clientName: GATEWAY_CLIENT_NAMES.CLI,
    mode: GATEWAY_CLIENT_MODES.CLI,
    scopes: [READ_SCOPE],
  });
  const agentIds = result.agents
    .filter((entry) => entry.kind !== "system")
    .map((entry) => normalizeAgentId(entry.id));
  return {
    agentIds,
    defaultId: normalizeAgentId(result.defaultId),
    ownership: result.ownership,
    selectionRequired: result.selectionRequired ?? result.ownership === "explicit",
    mainKey: result.mainKey,
    scope: result.scope,
  };
}

async function loadRemoteGatewayRosterWithShellEnvFallback(
  cfg: OpenClawConfig,
): Promise<{ config: OpenClawConfig; roster: RemoteGatewayRoster }> {
  try {
    return { config: cfg, roster: await loadRemoteGatewayRoster(cfg) };
  } catch (error) {
    if (!shouldRetryGatewayDispatchWithShellEnvFallback(error)) {
      throw error;
    }
    const fallbackConfig = await readGatewayDispatchConfigWithShellEnvFallback();
    return {
      config: fallbackConfig,
      roster: await loadRemoteGatewayRoster(fallbackConfig),
    };
  }
}

function parseTimeoutSeconds(timeout: string | undefined) {
  if (timeout === undefined) {
    return undefined;
  }
  const raw = parseStrictNonNegativeInteger(timeout);
  if (raw === undefined) {
    throwExpectedCliError(
      `Invalid --timeout. Use seconds as a non-negative integer, for example --timeout 600. Use --timeout 0 to disable the timeout.`,
    );
  }
  return raw;
}

function isCompactControlCommand(message: string): boolean {
  return /^\/compact(?:\s|:|$)/iu.test(message.trim());
}

function isSessionResetCommand(message: string): boolean {
  return /^\/(?:new|reset)(?:\s|$)/i.test(message.trim());
}

function shouldRetryGatewayDispatchWithShellEnvFallback(err: unknown): boolean {
  return (
    isGatewayCredentialsRequiredError(err) ||
    isGatewayExplicitAuthRequiredError(err) ||
    isGatewaySecretRefUnavailableError(err) ||
    Boolean(findStartupMaintenanceRequiredError(err))
  );
}

function isTransientGatewayAgentConnectClose(err: unknown): boolean {
  if (!isGatewayTransportError(err) || err.kind !== "closed") {
    return false;
  }
  const reason = normalizeOptionalString(err.reason);
  return [1000, 1005].includes(err.code ?? 0) && (!reason || reason === "no close reason");
}

function isRefusedGatewayAgentConnect(err: unknown): boolean {
  return isGatewayTransportError(err) && err.socketCode === "ECONNREFUSED";
}

function isRestartingGatewayAgentUpgrade(err: unknown): boolean {
  const details =
    err instanceof GatewayProtocolRequestError ? asOptionalRecord(err.details) : undefined;
  return details?.reason === "websocket-upgrade-rejected" && details.httpStatus === 503;
}

function validateExplicitSessionKeyForDispatch(
  opts: Pick<AgentCliOpts, "agent" | "sessionKey">,
): void {
  const sessionKey = opts.sessionKey?.trim();
  if (!sessionKey) {
    return;
  }

  if (classifySessionKeyShape(sessionKey) === "malformed_agent") {
    throwExpectedCliError(
      `Invalid --session-key "${sessionKey}". Agent-prefixed session keys must use agent:<agent-id>:<session-key>.`,
    );
  }

  const agentIdRaw = opts.agent?.trim() || undefined;
  if (!agentIdRaw || classifySessionKeyShape(sessionKey) !== "agent") {
    return;
  }
  const agentId = normalizeAgentId(agentIdRaw);
  const sessionAgentId = resolveAgentIdFromSessionKey(sessionKey);
  if (sessionAgentId !== agentId) {
    throwExpectedCliError(
      `Agent id "${agentIdRaw}" does not match session key agent "${sessionAgentId}".`,
    );
  }
}

async function normalizeSessionKeyOptsForDispatch(
  opts: AgentDispatchOpts,
): Promise<AgentDispatchOpts> {
  let normalizedOpts = opts;
  const rawSessionKey = opts.sessionKey?.trim();
  const rawTo = opts.to?.trim();
  if (!rawSessionKey && !opts.sessionId?.trim() && classifySessionKeyShape(rawTo) === "agent") {
    return normalizeSessionKeyOptsForDispatch({ ...opts, to: undefined, sessionKey: rawTo });
  }
  const isLegacySessionKey =
    rawSessionKey && classifySessionKeyShape(rawSessionKey) === "legacy_or_alias";
  const explicitAgentIdRaw = opts.agent?.trim();
  let agentIdRaw = explicitAgentIdRaw;
  const hasExplicitSessionTarget =
    Boolean(opts.sessionId?.trim()) ||
    [rawSessionKey, rawTo].some((value) => classifySessionKeyShape(value) === "agent");
  let selectionCfg: OpenClawConfig | undefined;
  let remoteGatewayRoster: RemoteGatewayRoster | undefined;
  if (opts.local !== true) {
    const cfg = readGatewayDispatchConfig();
    normalizedOpts = { ...normalizedOpts, gatewayDispatchConfig: cfg };
    selectionCfg = cfg;
    if (
      rawSessionKey &&
      usesRemoteGateway(cfg) &&
      classifySessionKeyShape(rawSessionKey) !== "agent"
    ) {
      return normalizedOpts;
    }
  }
  if (!agentIdRaw && !hasExplicitSessionTarget && !(opts.local === true && rawTo)) {
    let cfg =
      opts.local === true
        ? await loadRuntimeConfig()
        : (selectionCfg ?? readGatewayDispatchConfig());
    if (opts.local !== true && usesRemoteGateway(cfg)) {
      const loaded = await loadRemoteGatewayRosterWithShellEnvFallback(cfg);
      cfg = loaded.config;
      remoteGatewayRoster = loaded.roster;
      normalizedOpts = { ...normalizedOpts, gatewayDispatchConfig: cfg, remoteGatewayRoster };
    }
    selectionCfg = cfg;
    const effectiveOwnerSessionKey =
      rawSessionKey ?? (cfg.session?.scope === "global" ? "global" : undefined);
    const persistedKeyOwner = remoteGatewayRoster
      ? ({ kind: "none" } as const)
      : resolvePersistedSessionStoreOwnerForKey(cfg, effectiveOwnerSessionKey);
    if (persistedKeyOwner.kind === "retired") {
      throw new AgentSelectionRequiredError(listAgentIds(cfg), {
        surface: `session key "${rawSessionKey}"`,
        hint: `The shared fixed-store row belongs to retired agent "${persistedKeyOwner.agentId}".`,
      });
    }
    if (
      persistedKeyOwner.kind === "configured" &&
      rawSessionKey === undefined &&
      effectiveOwnerSessionKey === "global"
    ) {
      normalizedOpts = { ...normalizedOpts, sessionKey: "global" };
    }
    const selectedAgentId =
      persistedKeyOwner.kind === "configured"
        ? persistedKeyOwner.agentId
        : resolveImplicitCliAgentId(cfg, remoteGatewayRoster);
    const implicitSoleAgent = remoteGatewayRoster
      ? remoteGatewayRoster.ownership === "sole" ||
        (!remoteGatewayRoster.ownership && remoteGatewayRoster.agentIds.length === 1)
      : tryResolveSoleAgentId(cfg) === selectedAgentId;
    const implicitCompatibilityDefault = remoteGatewayRoster
      ? usesImplicitRemoteCompatibilityDefault(remoteGatewayRoster)
      : !implicitSoleAgent;
    const implicitGlobalSession =
      !explicitAgentIdRaw &&
      rawSessionKey === undefined &&
      (remoteGatewayRoster
        ? remoteGatewayRoster.scope === "global"
        : (opts.local === true || !usesRemoteGateway(cfg)) && cfg.session?.scope === "global");
    const unscopedSession = isUnscopedSessionKeySentinel(rawSessionKey) || implicitGlobalSession;
    const implicitAgentSelection = implicitSoleAgent || implicitCompatibilityDefault;
    agentIdRaw = implicitAgentSelection && unscopedSession ? undefined : selectedAgentId;
    if (!remoteGatewayRoster && implicitCompatibilityDefault) {
      normalizedOpts = {
        ...normalizedOpts,
        localGatewayCompatibilityAgentId: selectedAgentId,
      };
    }
    if (agentIdRaw && implicitCompatibilityDefault && !rawSessionKey && !rawTo) {
      normalizedOpts = {
        ...normalizedOpts,
        sessionKey: buildAgentMainSessionKey({
          agentId: selectedAgentId,
          mainKey: remoteGatewayRoster?.mainKey ?? cfg.session?.mainKey,
        }),
      };
    } else if (agentIdRaw && !implicitCompatibilityDefault) {
      normalizedOpts = {
        ...normalizedOpts,
        agent: selectedAgentId,
      };
    }
  }
  const cfg =
    isLegacySessionKey && (agentIdRaw || !isUnscopedSessionKeySentinel(rawSessionKey))
      ? normalizedOpts.local === true
        ? await loadRuntimeConfig()
        : (selectionCfg ?? readGatewayDispatchConfig())
      : undefined;
  const persistedBareOwner =
    cfg && rawSessionKey && isLegacySessionKey && !isUnscopedSessionKeySentinel(rawSessionKey)
      ? resolvePersistedSessionStoreOwnerForKey(cfg, rawSessionKey)
      : undefined;
  if (persistedBareOwner?.kind === "configured" || isUnscopedSessionKeySentinel(rawSessionKey)) {
    return normalizedOpts;
  }
  const sessionKey = scopeLegacySessionKeyToAgent({
    agentId: agentIdRaw,
    sessionKey: normalizedOpts.sessionKey,
    mainKey: remoteGatewayRoster?.mainKey ?? cfg?.session?.mainKey,
  });
  if (sessionKey === normalizedOpts.sessionKey) {
    return normalizedOpts;
  }
  return {
    ...normalizedOpts,
    sessionKey,
  };
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function isConfirmedChatAbortResponseForRun(value: unknown, runId: string): boolean {
  const response = asOptionalRecord(value);
  if (response?.aborted !== true) {
    return false;
  }
  if (response.runIds === undefined) {
    return true;
  }
  return Array.isArray(response.runIds) && response.runIds.includes(runId);
}

function exitForReceivedSignal(signal: ProcessSignal | undefined, runtime: RuntimeEnv): boolean {
  if (!signal) {
    return false;
  }
  runtime.exit(AGENT_CLI_SIGNAL_EXIT_CODES[signal]);
  return true;
}

function returnAfterSignalExit<T>(
  value: T,
  signal: ProcessSignal | undefined,
  runtime: RuntimeEnv,
): T | undefined {
  return exitForReceivedSignal(signal, runtime) ? undefined : value;
}

type AgentRunContext = {
  requestSent?: boolean;
  accepted?: ReturnType<typeof readAcceptedRunContext>;
  config?: OpenClawConfig;
  resendUntil?: number;
};

async function agentViaGatewayCommand(
  opts: AgentDispatchOpts,
  runtime: RuntimeEnv,
  signalBridge: ReturnType<typeof createProcessSignalBridge>,
  runContext: AgentRunContext,
) {
  const body = opts.message;
  const explicitSessionKey = opts.sessionKey?.trim();
  let cfg: OpenClawConfig =
    runContext.config ?? opts.gatewayDispatchConfig ?? readGatewayDispatchConfig();
  runContext.config = cfg;
  const remoteGateway = usesRemoteGateway(cfg);
  const remoteRosterIsSole =
    opts.remoteGatewayRoster?.ownership === "sole" ||
    (!opts.remoteGatewayRoster?.ownership && opts.remoteGatewayRoster?.agentIds.length === 1);
  const remoteRosterUsesCompatibilityDefault = Boolean(
    opts.remoteGatewayRoster && usesImplicitRemoteCompatibilityDefault(opts.remoteGatewayRoster),
  );
  const hasImplicitGlobalTarget =
    (opts.remoteGatewayRoster?.scope ?? cfg.session?.scope) === "global" &&
    (opts.remoteGatewayRoster
      ? !opts.remoteGatewayRoster.selectionRequired &&
        (remoteRosterIsSole || remoteRosterUsesCompatibilityDefault)
      : !remoteGateway &&
        (tryResolveSoleAgentId(cfg) !== undefined ||
          opts.localGatewayCompatibilityAgentId !== undefined));
  if (
    !opts.to &&
    !opts.sessionId &&
    !opts.agent &&
    !explicitSessionKey &&
    !hasImplicitGlobalTarget
  ) {
    throwExpectedCliError(
      `No target session selected. Use --agent <id>, --session-key <key>, --session-id <id>, or --to <E.164>. Run ${formatCliCommand("openclaw agents list")} to see agents.`,
    );
  }

  const agentIdRaw = opts.agent?.trim();
  const agentId = agentIdRaw ? normalizeAgentId(agentIdRaw) : undefined;
  if (agentId) {
    const knownAgents =
      opts.remoteGatewayRoster?.agentIds ?? (remoteGateway ? undefined : listAgentIds(cfg));
    if (knownAgents && !knownAgents.includes(agentId)) {
      throwExpectedCliError(
        `Unknown agent id "${agentIdRaw}". Use "${formatCliCommand("openclaw agents list")}" to see configured agents.`,
      );
    }
  }
  const timeoutSeconds = parseTimeoutSeconds(opts.timeout);
  const channel = normalizeMessageChannel(opts.channel);
  const deferExplicitRecipientSession = Boolean(
    !explicitSessionKey &&
    !opts.sessionId?.trim() &&
    agentId &&
    channel &&
    channel !== "last" &&
    opts.to?.trim() &&
    classifySessionKeyShape(opts.to) !== "agent",
  );
  const deferSessionId = Boolean(opts.sessionId?.trim() && !explicitSessionKey);
  const deferRemoteBareSessionKey = Boolean(
    remoteGateway && explicitSessionKey && classifySessionKeyShape(explicitSessionKey) !== "agent",
  );
  const deferAgentDefaultSession = Boolean(
    agentId && !explicitSessionKey && !opts.sessionId?.trim() && !opts.to?.trim(),
  );
  const preserveImplicitCompatibilitySession =
    (remoteRosterIsSole || remoteRosterUsesCompatibilityDefault) &&
    !agentId &&
    (isUnscopedSessionKeySentinel(explicitSessionKey) || hasImplicitGlobalTarget);

  const sessionKey =
    preserveImplicitCompatibilitySession || deferRemoteBareSessionKey
      ? explicitSessionKey
      : deferAgentDefaultSession || deferExplicitRecipientSession || deferSessionId
        ? undefined
        : classifySessionKeyShape(explicitSessionKey) === "agent"
          ? explicitSessionKey
          : (
              await (
                await import("./agent/session.runtime.js")
              ).resolveSessionKeyForRequest({
                cfg,
                agentId,
                to: opts.to,
                sessionId: opts.sessionId,
                sessionKey: explicitSessionKey,
              })
            ).sessionKey;
  const abortSessionKey = deferSessionId
    ? undefined
    : deferExplicitRecipientSession
      ? (
          await (
            await import("./agent/session.runtime.js")
          ).resolveSessionKeyForRequest({ cfg, agentId })
        ).sessionKey
      : sessionKey;

  const idempotencyKey = normalizeOptionalString(opts.runId) || randomIdempotencyKey();
  const modelOverride = normalizeOptionalString(opts.model);
  const needsAdminGatewayIdentity = Boolean(modelOverride) || isSessionResetCommand(body);
  const gatewayOptions = {
    ...resolveAgentGatewayIdentity(needsAdminGatewayIdentity, remoteGateway),
    ...cliGatewayTraceOptions(),
  };

  let activeConnectionAbortAttempted = false;
  let activeConnectionAbortSucceeded = false;
  let response: GatewayAgentResponse | undefined;
  const abortGatewayRun = async (
    request: GatewayAbortRequest,
    shouldLogFailure = true,
  ): Promise<boolean> => {
    const abortRunId = runContext.accepted?.runId ?? idempotencyKey;
    const abortSessionKeyForRun = runContext.accepted?.sessionKey ?? abortSessionKey;
    const abortAgentId = runContext.accepted?.agentId;
    const abortSignal = signalBridge.getReceivedSignal();
    if (!abortSessionKeyForRun) {
      if (shouldLogFailure) {
        runtime.error?.(
          `Interrupted by ${abortSignal}; the Gateway has not confirmed run ${abortRunId}, so it may still be running.`,
        );
      }
      return false;
    }
    for (const [attempt, retryDelayMs] of [...GATEWAY_ABORT_RETRY_DELAYS_MS, 0].entries()) {
      const isFinalAttempt = attempt === GATEWAY_ABORT_RETRY_DELAYS_MS.length;
      const logFailure = shouldLogFailure && isFinalAttempt;
      if (abortSignal && abortRunId) {
        try {
          const abortResponse = await request(
            "chat.abort",
            {
              sessionKey: abortSessionKeyForRun,
              runId: abortRunId,
              ...(abortAgentId ? { agentId: abortAgentId } : {}),
            },
            { timeoutMs: GATEWAY_ABORT_REQUEST_TIMEOUT_MS },
          );
          if (isConfirmedChatAbortResponseForRun(abortResponse, abortRunId)) {
            return true;
          }
          if (logFailure) {
            runtime.error?.(
              `Interrupted by ${abortSignal}; Gateway run ${abortRunId} was not confirmed aborted.`,
            );
          }
        } catch (err) {
          const unreachable = shouldLogFailure && isGatewayRpcUnavailableError(err);
          if (unreachable) {
            runtime.error?.(
              `Interrupted by ${abortSignal}; the Gateway is not reachable, so run ${abortRunId} may still be running.`,
            );
            return false;
          }
          if (logFailure) {
            runtime.error?.(
              `Interrupted by ${abortSignal}; failed to abort Gateway run ${abortRunId}: ${String(
                err,
              )}`,
            );
          }
        }
      }
      if (isFinalAttempt) {
        return false;
      }
      await sleep(retryDelayMs);
    }
    return false;
  };
  const follower = createYieldFollower({ json: opts.json, timeoutSeconds, runtime });
  let followedResponse: GatewayAgentResponse | undefined;
  const deliveryChannel = normalizeOptionalString(opts.replyChannel) ?? channel;
  let turnWasRunning = false;
  const accepted = runContext.requestSent ? runContext.accepted : undefined;
  const turnParams = {
    message: body,
    agentId: accepted?.agentId ?? agentId,
    model: modelOverride,
    to: opts.to,
    replyTo: opts.replyTo,
    sessionId: opts.sessionId,
    sessionKey: accepted?.sessionKey ?? sessionKey,
    createSessionIfMissing: runContext.requestSent ? false : deferSessionId || undefined,
    thinking: opts.thinking,
    deliver: Boolean(opts.deliver),
    channel,
    replyChannel: opts.replyChannel,
    replyAccountId: opts.replyAccount,
    bestEffortDeliver: opts.bestEffortDeliver,
    timeout: timeoutSeconds,
    lane: opts.lane,
    extraSystemPrompt: opts.extraSystemPrompt,
    idempotencyKey,
  };
  const dispatchGatewayAgentCall = async (activeCfg: OpenClawConfig) =>
    await withProgress(
      {
        label: "Waiting for agent reply…",
        indeterminate: true,
        enabled: opts.json !== true,
      },
      async (progress) =>
        await callGateway({
          method: "agent",
          caps: [
            GATEWAY_CLIENT_CAPS.CHAT_ONLY_ASSISTANT_TEXT,
            ...(opts.deliver ? [] : [GATEWAY_CLIENT_CAPS.QUESTIONS_IN_CHAT_ONLY]),
          ],
          beforeDeviceIdentityLoad: prepareCliGatewayStateAccess,
          requiredCapabilities: [
            ...(deferSessionId ? [GATEWAY_SERVER_CAPS.AGENT_SESSION_ID_CREATE] : []),
            ...(runContext.requestSent ? [GATEWAY_SERVER_CAPS.AGENT_RESEND_REPLY] : []),
          ],
          params: turnParams,
          expectFinal: true,
          timeoutMs: null,
          startupDeadlineMs: runContext.resendUntil,
          config: activeCfg,
          signal: signalBridge.signal,
          onAccepted: (payload) => {
            runContext.accepted = readAcceptedRunContext(payload);
            turnWasRunning = true;
          },
          onSignalAbort: async (request) => {
            if (follower.following) {
              return;
            }
            activeConnectionAbortAttempted = true;
            activeConnectionAbortSucceeded = await abortGatewayRun(request, false);
          },
          onEvent: (event) => follower.onEvent(event, runContext.accepted?.runId),
          onResponse: async (request, connection, result) => {
            // SAFETY: the same final `agent` response this call returns as `response` below.
            let turn = result as GatewayAgentResponse;
            turnWasRunning ||= turn.status === "in_flight";
            for (let asks = 0; turn.status === "in_flight"; asks += 1) {
              if (isSessionResetCommand(body)) {
                break;
              }
              if (!runContext.accepted?.sessionKey) {
                runContext.accepted = readAcceptedRunContext(turn);
              }
              const sessionResolved = Boolean(runContext.accepted?.sessionKey);
              if (asks > 0 || !sessionResolved) {
                await sleep(1_000, connection);
              }
              if (sessionResolved) {
                const params = { runId: turn.runId ?? idempotencyKey };
                await request("agent.wait", params, { timeoutMs: null });
              }
              turn = await request("agent", turnParams, { expectFinal: true, timeoutMs: null });
            }
            followedResponse = turn;
            await follower.follow({
              turn: turn.result ?? {},
              envelope: formatGatewayAgentJsonEnvelope(turn),
              gatewayRunId: turn.runId,
              sessionKey: runContext.accepted?.sessionKey,
              connection,
              readRun: async (params) => await request("agent.wait", params, { timeoutMs: null }),
              printTurnReply: async () =>
                await printGatewayAgentReply(turn, { channel: deliveryChannel }, runtime),
              progress,
            });
          },
          ...gatewayOptions,
        }),
    );

  let shellEnvFallbackRetriesRemaining = 1;
  const consumeShellEnvFallbackRetry = () => shellEnvFallbackRetriesRemaining-- > 0;
  for (;;) {
    try {
      response = await dispatchGatewayAgentCall(cfg);
      response = followedResponse ?? response;
      break;
    } catch (err) {
      if (follower.following) {
        response = followedResponse;
        break;
      }
      if (
        !runContext.accepted &&
        shouldRetryGatewayDispatchWithShellEnvFallback(err) &&
        consumeShellEnvFallbackRetry()
      ) {
        cfg = await readGatewayDispatchConfigWithShellEnvFallback();
        runContext.config = cfg;
        continue;
      }
      if (
        isAbortError(err) &&
        !activeConnectionAbortSucceeded &&
        (runContext.requestSent || runContext.accepted || activeConnectionAbortAttempted)
      ) {
        await abortGatewayRun((method, params, requestOpts) =>
          callGateway({
            method,
            beforeDeviceIdentityLoad: prepareCliGatewayStateAccess,
            params,
            timeoutMs: requestOpts?.timeoutMs,
            expectFinal: requestOpts?.expectFinal,
            config: cfg,
            ...gatewayOptions,
          }),
        );
      }
      const payload =
        err instanceof GatewayProtocolRequestError
          ? asOptionalRecord(err.responsePayload)
          : undefined;
      if (
        payload?.reason === "input_withdrawn_before_turn" &&
        typeof payload.pendingInputId === "string"
      ) {
        response = { ...payload, status: "cancelled" };
        break;
      }
      recordCliGatewayRunFailure(
        err,
        normalizeOptionalString(payload?.runId) ?? runContext.accepted?.runId,
      );
      throw err;
    }
  }
  if (!response) {
    throw new Error("gateway agent call did not return a response");
  }
  if (!follower.following && response.status === "timeout" && response.stopReason === "restart") {
    const restarted = new GatewayTurnRestartedError(turnWasRunning);
    recordCliGatewayRunFailure(restarted, response.runId);
    throw restarted;
  }
  markAgentRunExitCode(response.status);
  if (follower.following) {
    const payloads = follower.finish(runContext.accepted?.sessionKey);
    if (payloads?.length) {
      await printAgentReplyPayloads(payloads, runtime);
    }
  } else {
    await printGatewayAgentReply(response, { json: opts.json, channel: deliveryChannel }, runtime);
  }
  return response;
}

function reportUncertainTurn(runtime: RuntimeEnv, err: unknown) {
  const timedOut = isGatewayTransportError(err) && err.kind === "timeout";
  const failureHint = timedOut ? "timed out" : "connection closed";
  const acceptedRun = readCliGatewayRunFailure(err);
  const acceptedNote = acceptedRun ? ` (accepted run ${acceptedRun.runId})` : "";
  runtime.error?.(
    `Gateway agent call ${failureHint}; the Gateway may still be running this turn${acceptedNote}. ` +
      "Check `openclaw gateway status` and the session transcript before retrying or rerunning with --local, so the turn does not execute twice.",
  );
}

async function agentViaGatewayCommandWithTransientRetries(
  opts: AgentDispatchOpts,
  runtime: RuntimeEnv,
  signalBridge: ReturnType<typeof createProcessSignalBridge>,
) {
  const runContext: AgentRunContext = {};
  let nextNoticeAt = 0;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await agentViaGatewayCommand(opts, runtime, signalBridge, runContext);
    } catch (err) {
      if (isAbortError(err)) {
        throw err;
      }
      const dispatched = isGatewayTransportError(err) && err.requestDispatched === true;
      const restarted = err instanceof GatewayTurnRestartedError;
      runContext.requestSent ||= Boolean(runContext.accepted) || dispatched || restarted;
      const connectionLost =
        isGatewayRpcUnavailableError(err) || isTransientGatewayAgentConnectClose(err);
      if (
        (runContext.accepted &&
          dispatched &&
          connectionLost &&
          isGatewayTransportError(err) &&
          err.code) ||
        (restarted && (err.turnWasRunning || !runContext.resendUntil))
      ) {
        runContext.resendUntil =
          Date.now() +
          resolveAgentTimeoutMs({
            cfg: runContext.config,
            overrideSeconds: parseTimeoutSeconds(opts.timeout) ?? GATEWAY_RETURN_WAIT_SECONDS,
          });
        nextNoticeAt = 0;
      }
      const resendWaitMs = (runContext.resendUntil ?? 0) - Date.now();
      const unavailableRetry =
        resendWaitMs > 0 ||
        (attempt < GATEWAY_UNAVAILABLE_CONNECT_RETRIES && !runContext.requestSent);
      const failure =
        !runContext.resendUntil && isTransientGatewayAgentConnectClose(err)
          ? "Gateway agent connection closed during handshake"
          : unavailableRetry && isRefusedGatewayAgentConnect(err)
            ? "Gateway refused the connection"
            : restarted || (unavailableRetry && isRestartingGatewayAgentUpgrade(err))
              ? "Gateway is restarting"
              : resendWaitMs > 0 && connectionLost
                ? "Lost the connection to the Gateway"
                : undefined;
      const retriesLeft = runContext.resendUntil
        ? resendWaitMs > 0
        : !runContext.requestSent && attempt < GATEWAY_TRANSIENT_CONNECT_RETRY_DELAYS_MS.length;
      if (!retriesLeft || !failure) {
        const unavailable =
          isRefusedGatewayAgentConnect(err) || isRestartingGatewayAgentUpgrade(err);
        if (
          restarted ||
          ((isGatewayTransportError(err) || unavailable) &&
            (runContext.requestSent || !unavailable)) ||
          (runContext.requestSent && err instanceof GatewayFeatureUnsupportedError)
        ) {
          reportUncertainTurn(runtime, err);
        }
        throw err;
      }
      const delayMs = GATEWAY_TRANSIENT_CONNECT_RETRY_DELAYS_MS[attempt] ?? 15_000;
      const retryDelayMs = runContext.resendUntil ? Math.min(delayMs, resendWaitMs) : delayMs;
      if (!runContext.resendUntil) {
        runtime.error?.(`${failure}; retrying in ${retryDelayMs}ms before failing.`);
      } else if (Date.now() >= nextNoticeAt) {
        runtime.error?.(
          `${failure}; waiting up to ${Math.ceil(resendWaitMs / 1_000)}s for it to come back to get the reply.`,
        );
        nextNoticeAt = Date.now() + GATEWAY_RETURN_NOTICE_MS;
      }
      await sleep(retryDelayMs, signalBridge.signal).catch((cause: unknown) => {
        if (!runContext.requestSent) {
          throw cause;
        }
      });
      if (
        runContext.resendUntil &&
        Date.now() >= runContext.resendUntil &&
        !signalBridge.signal.aborted
      ) {
        reportUncertainTurn(runtime, err);
        throw err;
      }
    }
  }
}

export async function agentCliCommand(opts: AgentCliOpts, runtime: RuntimeEnv) {
  for (const [flag, value] of [
    ["--agent", opts.agent],
    ["--session-id", opts.sessionId],
    ["--session-key", opts.sessionKey],
    ["--to", opts.to],
  ]) {
    if (value !== undefined && !value.trim()) {
      throwExpectedCliError(`${flag} must not be blank`);
    }
  }
  if (opts.agent !== undefined && !normalizeAgentIdSelectorStrict(opts.agent).ok) {
    throwExpectedCliError(
      `Invalid --agent id. Use "${formatCliCommand("openclaw agents list")}" to see configured agents.`,
    );
  }
  if (opts.json === true) {
    routeLogsToStderr();
  }
  const { messageFile: rawMessageFile, ...rest } = opts;
  const messageFile = readNonBlankString(rawMessageFile);
  if (opts.message !== undefined && messageFile) {
    throwExpectedCliError("Use either --message or --message-file, not both.");
  }
  if (rawMessageFile !== undefined && !messageFile) {
    throwExpectedCliError("--message-file must not be empty.");
  }
  const message = messageFile ? await readAgentMessageFile(messageFile) : (opts.message ?? "");
  if (!messageFile && !message.trim()) {
    throwExpectedCliError(
      `Missing message. Use ${formatCliCommand('openclaw agent --message "..." --agent <id>')} or ${formatCliCommand("openclaw agent --message-file <path> --agent <id>")}.`,
    );
  }
  if (isCompactControlCommand(message)) {
    throwExpectedCliError(
      "Slash commands cannot be executed via --message from the CLI. Use: openclaw sessions compact <key>",
    );
  }
  const dispatchOpts = await normalizeSessionKeyOptsForDispatch({ ...rest, message });
  validateExplicitSessionKeyForDispatch(dispatchOpts);
  const gatewayDispatchOpts = dispatchOpts.runId
    ? dispatchOpts
    : { ...dispatchOpts, runId: randomIdempotencyKey() };
  const signalBridge = createProcessSignalBridge();
  try {
    if (dispatchOpts.local === true) {
      parseTimeoutSeconds(dispatchOpts.timeout);
      const { runWithLocalStateOwner } = await import("../cli/local-state-owner.js");
      const result = await runWithLocalStateOwner({
        method: "agent --local",
        params: {},
        target: "agent state",
        onForeignOwner: "refuse",
        onlineAlternative: "Omit --local to run it through the Gateway.",
        signal: signalBridge.signal,
        runLocal: () =>
          runLocalAgentCliTurn(
            {
              ...gatewayDispatchOpts,
              agentId:
                gatewayDispatchOpts.agent ?? gatewayDispatchOpts.localGatewayCompatibilityAgentId,
              replyAccountId: gatewayDispatchOpts.replyAccount,
              cleanupBundleMcpOnRunEnd: true,
              cleanupCliLiveSessionOnRunEnd: true,
              oneShotCliRun: true,
              abortSignal: signalBridge.signal,
            },
            runtime,
          ),
      });
      return returnAfterSignalExit(result, signalBridge.getReceivedSignal(), runtime);
    }

    const result = await agentViaGatewayCommandWithTransientRetries(
      gatewayDispatchOpts,
      runtime,
      signalBridge,
    );
    return returnAfterSignalExit(result, signalBridge.getReceivedSignal(), runtime);
  } catch (err) {
    if (isAbortError(err) && exitForReceivedSignal(signalBridge.getReceivedSignal(), runtime)) {
      return undefined;
    }
    throw err;
  } finally {
    signalBridge.dispose();
  }
}
