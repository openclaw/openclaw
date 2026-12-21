import { isDeepStrictEqual } from "node:util";
import { readAcpSessionMetaForEntryAsync } from "../acp/runtime/session-meta-readonly.js";
import {
  assertOperatorModelAllowed,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../agents/agent-runtime-id.js";
import { resolveLocalModelPreloadOnChatOpen } from "../agents/local-model-policy.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "../agents/model-auth-markers.js";
import {
  hasSyntheticLocalProviderAuthConfig,
  resolveProviderAuthOverride,
} from "../agents/model-auth-provider-config.js";
import {
  createConfiguredProviderLocalServiceAcquirer,
  DEFAULT_READY_TIMEOUT_MS,
  resolveHealthUrl,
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
import { fetchConfiguredLocalOriginWithSsrFGuard } from "../infra/net/fetch-guard.js";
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
  /** Called once the model is loaded, while `operator` is still retained. */
  onLoaded?: (loaded: { provider: string; model: string }) => void;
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
  onLoaded,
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
  if (!model || !provider?.localService) {
    return skip("the model has no managed local server");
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
  if (!isLoopbackGatewayUrl(resolveHealthUrl(provider.localService, provider.baseUrl))) {
    return skip("the local server's health check is not on this computer");
  }
  if (effective.request?.allowPrivateNetwork === false) {
    return skip("the provider's requests may not reach this computer");
  }
  const row = findConfiguredProviderModel(effective, model.provider, model.model);
  if (
    !sendsNoKey(cfg, model.provider, effective) ||
    effective.headers ||
    Object.keys(effective.request ?? {}).some((option) => option !== "allowPrivateNetwork") ||
    row?.headers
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
  const acquire = createConfiguredProviderLocalServiceAcquirer(() => cfg, { forChatPreload: true });
  const lease = await acquire({ providerId: model.provider, baseUrl: provider.baseUrl }, signal);
  if (!lease) {
    return skip("the local server did not pass its health check");
  }
  try {
    const router = provider.localService.args?.some(
      (arg) => arg.split("=")[0] === "--models-preset",
    );
    if (
      router &&
      isLoopbackGatewayUrl(provider.baseUrl) &&
      !(await loadRouterModel(provider, model.model, signal))
    ) {
      return skip(`the router does not list ${model.model} yet; it loads with its first message`);
    }
  } finally {
    lease.release();
  }
  log.debug(`Local model preload finished: ${model.provider}/${model.model}`);
  if (!isShown || isShown()) {
    onLoaded?.({ provider: model.provider, model: model.model });
  }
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

async function loadRouterModel(
  provider: ModelProviderConfig,
  modelId: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const budgetMs = provider.localService?.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(new Error(`the router did not load ${modelId} within ${budgetMs} ms`));
  }, budgetMs);
  const stop = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const call = async (route: string, init?: RequestInit) => {
    const url = new URL(route, provider.baseUrl);
    const { response, release } = await fetchConfiguredLocalOriginWithSsrFGuard({
      url: url.href,
      configuredLocalOriginBaseUrl: provider.baseUrl,
      policy: { allowedOrigins: [url.origin] },
      maxRedirects: 0,
      requireDirectLoopback: true,
      signal: stop,
      capture: false,
      auditContext: "local-model-preload",
      init,
    });
    await release();
    return response;
  };
  try {
    const load = await call("/models/load", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: modelId }),
    });
    if (load.status === 404) {
      return false;
    }
    if (!load.ok && load.status !== 400) {
      throw new Error(`the router answered HTTP ${load.status} to load ${modelId}`);
    }
    const ready = await call(`/props?model=${encodeURIComponent(modelId)}`);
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
