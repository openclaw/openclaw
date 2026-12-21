import { isDeepStrictEqual } from "node:util";
import { readAcpSessionMetaForEntryAsync } from "../acp/runtime/session-meta-readonly.js";
import {
  assertOperatorModelAllowed,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../agents/agent-runtime-id.js";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import {
  prepareLocalAiRouterCall,
  resolveLocalAiModel,
  sendLocalAiRouterCall,
  type LocalAiModel,
} from "../agents/llama-cpp-router.js";
import { resolveLocalModelPreloadOnChatOpen } from "../agents/local-model-policy.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "../agents/model-auth-markers.js";
import {
  hasSyntheticLocalProviderAuthConfig,
  resolveProviderAuthOverride,
} from "../agents/model-auth-provider-config.js";
import {
  createConfiguredProviderLocalServiceAcquirer,
  DEFAULT_READY_TIMEOUT_MS,
  leaseHealthyLocalAiModel,
  resolveHealthUrl,
  type LocalAiLease,
} from "../agents/provider-local-service.js";
import { resolveSessionConfiguredDefault } from "../agents/session-model-ref.js";
import { resolveCandidateAgentRuntime } from "../agents/thinking-runtime.js";
import { hasChannelModelRoutes } from "../channels/model-overrides.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import { resolveSessionModelOverrideSource } from "../config/sessions/model-override-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  fetchConfiguredLocalOriginWithSsrFGuard,
  GuardedFetchRedirectError,
  type GuardedFetchResult,
} from "../infra/net/fetch-guard.js";
import { getActiveManagedProxyLoopbackMode } from "../infra/net/proxy/active-proxy-state.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveSessionDispatchKind } from "../sessions/session-key-utils.js";
import { sessionDeliveryChannel } from "../utils/delivery-context.read.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { isLoopbackGatewayUrl } from "./net.js";
import { prepareSessionCreateModelSelection } from "./session-create-model-selection.js";
import { resolveSessionSelectedModelRef } from "./session-utils-model-selection.js";
import { prepareGatewaySessionEntryReader } from "./session-utils-store-lineage.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";

const log = createSubsystemLogger("gateway/local-model-preload");

type ShownChat = {
  getConfig: () => OpenClawConfig;
  agentId: string;
  sessionKey?: string;
  model?: string;
  agentRuntime?: string;
  operator?: AdmittedRunOperatorAuthority;
  isShown?: () => boolean;
  signal?: AbortSignal;
  callerSignal?: AbortSignal;
};

type QueuedChat = ShownChat & { releaseOperator: () => void };

let running: Promise<void> | undefined;
let next: QueuedChat | undefined;

export function preloadShownChatModel(chat: ShownChat): Promise<void> {
  let queued: QueuedChat;
  try {
    queued = { ...chat, releaseOperator: chat.operator?.retain?.() ?? (() => {}) };
  } catch (error) {
    log.debug(`Local model preload skipped: ${formatErrorMessage(error)}`);
    return Promise.resolve();
  }
  if (running) {
    next?.releaseOperator();
    next = queued;
    log.debug("Local model preload queued: another preload is running");
    return running;
  }
  running = runPreloads(queued);
  return running;
}

async function runPreloads(chat: QueuedChat): Promise<void> {
  for (let current: QueuedChat | undefined = chat; current;) {
    try {
      await preload(current);
    } catch (error) {
      log.debug(`Local model preload failed: ${formatErrorMessage(error)}`);
    } finally {
      current.releaseOperator();
    }
    current = next;
    next = undefined;
  }
  running = undefined;
}

async function preload({
  getConfig,
  agentId,
  sessionKey,
  model: picked,
  agentRuntime,
  operator,
  isShown,
  signal: gatewaySignal,
  callerSignal,
}: ShownChat): Promise<void> {
  const signals = [operator?.signal, callerSignal, gatewaySignal].filter(
    (stop): stop is AbortSignal => stop !== undefined,
  );
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  const skip = (reason: string) => log.debug(`Local model preload skipped: ${reason}`);
  if (isShown && !isShown()) {
    return skip(
      sessionKey ? "the chat is no longer on screen" : "the New chat page is no longer on screen",
    );
  }
  const cfg = getConfig();
  if (!resolveLocalModelPreloadOnChatOpen(cfg)) {
    return skip("preloadOnChatOpen is off");
  }
  if (cfg.cloudWorkers) {
    return skip("cloud workers are configured");
  }
  const pick = picked ? readPickedModel(cfg, agentId, picked, agentRuntime) : undefined;
  let model = picked ? pick : resolveSessionConfiguredDefault(cfg, agentId);
  let routeChannel: string | undefined = picked ? undefined : INTERNAL_MESSAGE_CHANNEL;
  let sessionEntry: SessionEntry | undefined;
  if (sessionKey) {
    const { entry, canonicalKey } = await loadGatewaySessionEntryReadOnlyAsync(
      sessionKey,
      { agentId },
      cfg,
    );
    sessionEntry = entry;
    if (
      resolveSessionDispatchKind(canonicalKey, entry) === "acp" ||
      (await readAcpSessionMetaForEntryAsync({ cfg, agentId, sessionKey: canonicalKey, entry }))
    ) {
      return skip("the chat is owned by ACP");
    }
    if (entry?.deviceFolder || entry?.repositoryWorkspaceId) {
      return skip("the chat runs in a device folder or repository workspace");
    }
    const readSourceEntry = await prepareGatewaySessionEntryReader({
      cfg,
      agentId,
      sessionKey: canonicalKey,
      entry,
      store: {},
    });
    const selected = resolveSessionSelectedModelRef({
      cfg,
      agentId,
      sessionKey: canonicalKey,
      source: { entry, readSourceEntry },
      preparedRuntimeOwnership: null,
    });
    if (
      selected?.storedOverrideSource === "session" &&
      resolveSessionModelOverrideSource(entry) !== "user"
    ) {
      return skip("the chat's model was chosen automatically");
    }
    routeChannel = selected?.storedOverrideSource
      ? undefined
      : (sessionDeliveryChannel(entry) ?? INTERNAL_MESSAGE_CHANNEL);
    model = selected;
  }
  if (routeChannel && hasChannelModelRoutes(cfg, routeChannel)) {
    return skip("a channel model route can choose the chat's model");
  }
  const provider = model && cfg.models?.providers?.[model.provider];
  const localAi =
    model && !provider?.localService
      ? resolveLocalAiModel(cfg, model.provider, model.model)
      : undefined;
  if (!model || !provider || (!provider.localService && !localAi)) {
    return skip("the model has no managed local server");
  }
  if (localAi && (sessionEntry?.authProfileOverride || pick?.authProfile)) {
    return skip("the chat uses an auth profile of its own");
  }
  if (!isAllowedForOperator(operator, model)) {
    return skip("the caller's operator role cannot use the model");
  }
  const runtime = resolveCandidateAgentRuntime({
    cfg,
    provider: model.provider,
    modelId: model.model,
    agentId,
    sessionKey,
    sessionEntry: sessionEntry ?? pick?.entry,
  });
  if (runtime !== OPENCLAW_AGENT_RUNTIME_ID) {
    return skip(`the chat's turns run in the ${runtime} harness`);
  }
  const effective = resolveMergedModelProviderConfig(cfg, model.provider);
  if (
    !effective ||
    effective.baseUrl !== provider.baseUrl ||
    !isDeepStrictEqual(effective.localService, provider.localService)
  ) {
    return skip("another entry for the provider changes its server");
  }
  const healthUrl =
    provider.localService && resolveHealthUrl(provider.localService, provider.baseUrl);
  if (!localAi && (!healthUrl || !isLoopbackGatewayUrl(healthUrl))) {
    return skip("the local server's health check is not on this computer");
  }
  if (effective.request?.allowPrivateNetwork === false) {
    return skip("the provider's requests may not reach this computer");
  }
  const row = findConfiguredProviderModel(effective, model.provider, model.model);
  if (
    !localAi &&
    (!sendsNoKey(cfg, model.provider, effective) ||
      effective.headers ||
      Object.keys(effective.request ?? {}).some((option) => option !== "allowPrivateNetwork") ||
      row?.headers)
  ) {
    return skip("the provider sets credentials, headers or request options");
  }
  if (row?.baseUrl && row.baseUrl !== provider.baseUrl) {
    return skip("the model has its own endpoint");
  }
  const loopbackMode = getActiveManagedProxyLoopbackMode();
  if (loopbackMode === "proxy" || loopbackMode === "block") {
    return skip(`the managed proxy's loopbackMode is ${loopbackMode}`);
  }
  if (signal?.aborted) {
    return skip(gatewaySignal?.aborted ? "the Gateway is closing" : "the caller's access ended");
  }
  const prepareAppRouterCall = localAi && appRouterCalls(getConfig, localAi, agentId);
  let appLease: LocalAiLease | undefined;
  let lease: Pick<LocalAiLease, "release"> | undefined;
  if (localAi && prepareAppRouterCall) {
    const leased = await leaseHealthyLocalAiModel(localAi, prepareAppRouterCall, signal);
    if ("skip" in leased) {
      return skip(leased.skip);
    }
    lease = appLease = leased.lease;
  } else {
    const acquire = createConfiguredProviderLocalServiceAcquirer(() => cfg, {
      forChatPreload: true,
    });
    lease = await acquire({ providerId: model.provider, baseUrl: provider.baseUrl }, signal);
    if (!lease) {
      return skip("the local server did not pass its health check");
    }
  }
  let refused = false;
  try {
    const managedRouter =
      provider.localService?.args?.some((arg) => arg.split("=")[0] === "--models-preset") &&
      isLoopbackGatewayUrl(provider.baseUrl)
        ? managedRouterRequests(
            provider.baseUrl,
            provider.localService.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
          )
        : undefined;
    const readRouter = prepareAppRouterCall
      ? async (preparation?: AbortSignal): Promise<RouterRequests> => {
          const prepared = await prepareAppRouterCall(preparation);
          if ("skip" in prepared) {
            throw new Error(prepared.skip);
          }
          const { call } = prepared;
          return {
            timeoutMs: call.timeoutMs,
            send: (route, init, stop) =>
              sendLocalAiRouterCall(call, route, {
                init,
                signal: stop,
                auditContext: "local-model-preload",
                requireDirectLoopback: true,
                onDispatch: () => appLease?.sent(call.authorization),
              }),
          };
        }
      : managedRouter && (async () => managedRouter);
    if (readRouter && !(await loadRouterModel(readRouter, model.model, signal))) {
      refused = true;
      return skip(`the router does not list ${model.model} yet; it loads with its first message`);
    }
  } catch (error) {
    refused = error instanceof RouterRefusedLoadError;
    throw error;
  } finally {
    lease.release(refused);
  }
  log.debug(`Local model preload finished: ${model.provider}/${model.model}`);
}

function readPickedModel(
  cfg: OpenClawConfig,
  agentId: string,
  picked: string,
  agentRuntime: string | undefined,
) {
  const prepared = prepareSessionCreateModelSelection({
    cfg,
    agentId,
    input: { model: picked, ...(agentRuntime ? { agentRuntime } : {}) },
  });
  const selection = prepared.ok ? prepared.selection : null;
  return selection?.providerOverride && selection.modelOverride
    ? {
        provider: selection.providerOverride,
        model: selection.modelOverride,
        entry: selection.agentRuntimeOverride
          ? { agentRuntimeOverride: selection.agentRuntimeOverride }
          : undefined,
        authProfile: selection.authProfileOverride,
      }
    : undefined;
}

function isAllowedForOperator(
  operator: AdmittedRunOperatorAuthority | undefined,
  model: { provider: string; model: string },
): boolean {
  try {
    assertOperatorModelAllowed(operator, { provider: model.provider, model: model.model });
    return true;
  } catch {
    return false;
  }
}

class RouterRefusedLoadError extends Error {}

type RouterRequests = {
  timeoutMs: number;
  send: (
    route: string,
    init: RequestInit | undefined,
    stop: AbortSignal,
  ) => Promise<GuardedFetchResult>;
};

function appRouterCalls(getConfig: () => OpenClawConfig, localAi: LocalAiModel, agentId: string) {
  return (signal?: AbortSignal) => {
    const now = getConfig();
    return prepareLocalAiRouterCall(now, localAi, resolveAgentDir(now, agentId), signal);
  };
}

function managedRouterRequests(baseUrl: string, timeoutMs: number): RouterRequests {
  return {
    timeoutMs,
    send: (route, init, stop) => {
      const url = new URL(route, baseUrl);
      return fetchConfiguredLocalOriginWithSsrFGuard({
        url: url.href,
        configuredLocalOriginBaseUrl: baseUrl,
        policy: { allowedOrigins: [url.origin] },
        maxRedirects: 0,
        requireDirectLoopback: true,
        signal: stop,
        capture: false,
        auditContext: "local-model-preload",
        init,
      });
    },
  };
}

async function loadRouterModel(
  readRouter: (signal?: AbortSignal) => Promise<RouterRequests>,
  modelId: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const router = await readRouter(signal);
  const budgetMs = router.timeoutMs;
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(new Error(`the router did not load ${modelId} within ${budgetMs} ms`));
  }, budgetMs);
  const stop = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const call = async (requests: RouterRequests, route: string, init?: RequestInit) => {
    const { response, release } = await requests.send(route, init, stop);
    await release();
    return response;
  };
  try {
    const load = await call(router, "/models/load", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: modelId }),
    }).catch((error: unknown) => {
      throw error instanceof GuardedFetchRedirectError
        ? new RouterRefusedLoadError(error.message, { cause: error })
        : error;
    });
    if (load.status === 404) {
      return false;
    }
    if (!load.ok && load.status !== 400) {
      throw new RouterRefusedLoadError(
        `the router answered HTTP ${load.status} to load ${modelId}`,
      );
    }
    const ready = await call(await readRouter(stop), `/props?model=${encodeURIComponent(modelId)}`);
    if (!ready.ok) {
      throw new Error(`the router answered HTTP ${ready.status} while ${modelId} loaded`);
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}

// The documented no-auth marker sends no key, like a provider without one.
function sendsNoKey(cfg: OpenClawConfig, provider: string, config: ModelProviderConfig): boolean {
  if (config.apiKey === undefined) {
    return hasSyntheticLocalProviderAuthConfig({ cfg, provider });
  }
  const auth = resolveProviderAuthOverride(cfg, provider);
  return (
    config.apiKey === CUSTOM_LOCAL_AUTH_MARKER &&
    (auth === undefined || auth === "api-key") &&
    config.api === "openai-completions"
  );
}
