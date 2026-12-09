import { isDeepStrictEqual } from "node:util";
import { readAcpSessionMetaForEntryAsync } from "../acp/runtime/session-meta-readonly.js";
import {
  assertOperatorModelAllowed,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../agents/agent-runtime-id.js";
import { resolveLocalModelPolicy } from "../agents/local-model-policy.js";
import { hasSyntheticLocalProviderAuthConfig } from "../agents/model-auth-provider-config.js";
import { resolveHealthUrl } from "../agents/provider-local-service-target.js";
import {
  createConfiguredProviderLocalServiceAcquirer,
  DEFAULT_READY_TIMEOUT_MS,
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
import { readCurrentHostPowerSource } from "../infra/host-power.js";
import { fetchConfiguredLocalOriginWithSsrFGuard } from "../infra/net/fetch-guard.js";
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
  /** Read when the chat's preload starts, so a queued chat follows the settings of that moment. */
  getConfig: () => OpenClawConfig;
  agentId: string;
  sessionKey?: string;
  /** The model a New chat page picked, as its client names it. */
  model?: string;
  /** The harness the New chat page picked with that model. */
  agentRuntime?: string;
  /** The caller's admitted operator role: the preload loads only a model the role may use. */
  operator?: AdmittedRunOperatorAuthority;
  /** Whether a client still shows the chat; read again when its preload starts. */
  isShown?: () => boolean;
  /** Aborts when the Gateway starts to close. */
  signal?: AbortSignal;
};

type QueuedChat = ShownChat & { releaseOperator: () => void };

// One preload runs at a time. The newest chat shown meanwhile waits in `next` and runs after it.
let running: Promise<void> | undefined;
let next: QueuedChat | undefined;

/**
 * Loads a shown chat's local model in the background. Call it during the caller's request: like a
 * turn, the preload holds the caller's operator role from then until it ends.
 */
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
  // In the same step that found no queued chat, so a chat queued later starts a new run.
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
  signal,
}: ShownChat): Promise<void> {
  const skip = (reason: string) => log.debug(`Local model preload skipped: ${reason}`);
  // A chat queued behind another preload can leave the screen while it waits.
  if (isShown && !isShown()) {
    return skip("the chat is no longer on screen");
  }
  const cfg = getConfig();
  if (!(await isPreloadOn(cfg))) {
    return skip("preloadOnChatOpen is off");
  }
  if (cfg.cloudWorkers) {
    return skip("cloud workers are configured");
  }
  const pick = picked ? readPickedModel(cfg, agentId, picked, agentRuntime) : undefined;
  let model = picked ? pick : resolveSessionConfiguredDefault(cfg, agentId);
  // A turn's channel model route replaces the agent's default model, never a model the chat
  // stores. A new chat's first Send comes from the app itself.
  let routeChannel: string | undefined = picked ? undefined : INTERNAL_MESSAGE_CHANNEL;
  let sessionEntry: SessionEntry | undefined;
  if (sessionKey) {
    const { entry, canonicalKey } = await loadGatewaySessionEntryReadOnlyAsync(
      sessionKey,
      { agentId },
      cfg,
    );
    sessionEntry = entry;
    // As chat admission asks: ACP's own records can own a chat whose row says nothing of it.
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
    // The chat's own pick, else its parent's, else the agent's default: as its next turn reads it.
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
    // A Send from an app runs on the chat's delivery channel, else on the app's own channel.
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
  // A turn checks the caller's role before it holds its model, and never runs one it refuses.
  if (!isAllowedForOperator(operator, model)) {
    return skip("the caller's operator role cannot use the model");
  }
  const runtime = resolveCandidateAgentRuntime({
    cfg,
    provider: model.provider,
    modelId: model.model,
    agentId,
    sessionKey,
    // A new chat keeps the harness its page picked with the model; its turns run there.
    sessionEntry: sessionEntry ?? pick?.entry,
  });
  if (runtime !== OPENCLAW_AGENT_RUNTIME_ID) {
    return skip(`the chat's turns run in the ${runtime} harness`);
  }
  // Turns use the provider as its config entries merge, and the model's row as its ids normalize.
  const effective = resolveMergedModelProviderConfig(cfg, model.provider);
  if (
    !effective ||
    effective.baseUrl !== provider.baseUrl ||
    !isDeepStrictEqual(effective.localService, provider.localService)
  ) {
    return skip("another entry for the provider changes its server");
  }
  // The health check Send's start runs: the configured healthUrl, else the server's /models.
  if (!isLoopbackGatewayUrl(resolveHealthUrl(provider.localService, provider.baseUrl))) {
    return skip("the local server's health check is not on this computer");
  }
  // Send's model requests then trust no local origin, so the chat cannot use this server.
  if (effective.request?.allowPrivateNetwork === false) {
    return skip("the provider's requests may not reach this computer");
  }
  const row = findConfiguredProviderModel(effective, model.provider, model.model);
  if (
    !hasSyntheticLocalProviderAuthConfig({ cfg, provider: model.provider }) ||
    effective.apiKey ||
    effective.headers ||
    // Request headers, auth, client TLS or a proxy; allowPrivateNetwork changes no request.
    Object.keys(effective.request ?? {}).some((option) => option !== "allowPrivateNetwork") ||
    row?.headers
  ) {
    return skip("the provider sets credentials, headers or request options");
  }
  // A model row's own baseUrl takes precedence over the provider's, and a lease admits only that.
  if (row?.baseUrl && row.baseUrl !== provider.baseUrl) {
    return skip("the model has its own endpoint");
  }
  if (signal?.aborted) {
    return skip("the Gateway is closing");
  }
  const acquire = createConfiguredProviderLocalServiceAcquirer(() => cfg, { forChatPreload: true });
  const lease = await acquire({ providerId: model.provider, baseUrl: provider.baseUrl }, signal);
  if (!lease) {
    return skip("the local server did not pass its health check");
  }
  try {
    // The llama.cpp router (--models-preset) starts without a model; it loads one on request.
    const router = provider.localService.args?.some(
      (arg) => arg.split("=")[0] === "--models-preset",
    );
    // The lease is held until the model is loaded, so its unload time starts after the load.
    if (
      router &&
      isLoopbackGatewayUrl(provider.baseUrl) &&
      !(await loadRouterModel(provider, model.model, signal))
    ) {
      // A preload never edits the router's preset: the model's first message adds it and loads it.
      return skip(`the router does not list ${model.model} yet; it loads with its first message`);
    }
  } finally {
    lease.release();
  }
  log.debug(`Local model preload finished: ${model.provider}/${model.model}`);
}

/** The setting for the power source this computer is on now. */
async function isPreloadOn(cfg: OpenClawConfig): Promise<boolean> {
  const pluggedIn = resolveLocalModelPolicy(cfg, "ac").preloadOnChatOpen;
  if (pluggedIn === resolveLocalModelPolicy(cfg, "battery").preloadOnChatOpen) {
    return pluggedIn;
  }
  // Read now: on macOS and Windows the cached reading is "ac" until their command returns.
  return resolveLocalModelPolicy(cfg, await readCurrentHostPowerSource()).preloadOnChatOpen;
}

/**
 * The model and harness sessions.create would give a new chat for this pick; undefined when it
 * can't use the pick.
 */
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

/** Whether the caller's admitted operator role may run the model, as a turn asks it. */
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

/**
 * Asks a llama.cpp router to load a model, then waits until the router reports it loaded. False
 * when the router does not list the model; rejects when the load fails or takes longer than the
 * server's start may take.
 */
async function loadRouterModel(
  provider: ModelProviderConfig,
  modelId: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  // One budget, the start's, from the load request to the model loaded: a router that never
  // answers cannot hold the lease or later preloads longer than that.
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
    // llama.cpp's router answers 404 (not_found_error) for a model its preset has no section for.
    if (load.status === 404) {
      return false;
    }
    // 400: the model is already running, loaded or still loading.
    if (!load.ok && load.status !== 400) {
      throw new Error(`the router answered HTTP ${load.status} to load ${modelId}`);
    }
    // The router answers once the model is loaded, and with an error when its load fails.
    const ready = await call(`/props?model=${encodeURIComponent(modelId)}`);
    if (!ready.ok) {
      throw new Error(`the router answered HTTP ${ready.status} while ${modelId} loaded`);
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}
