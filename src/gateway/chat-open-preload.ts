import { isDeepStrictEqual } from "node:util";
import { readAcpSessionMetaForEntryAsync } from "../acp/runtime/session-meta-readonly.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../agents/agent-runtime-id.js";
import { resolveLocalModelPolicy } from "../agents/local-model-policy.js";
import { hasSyntheticLocalProviderAuthConfig } from "../agents/model-auth-provider-config.js";
import {
  createConfiguredProviderLocalServiceAcquirer,
  DEFAULT_READY_TIMEOUT_MS,
} from "../agents/provider-local-service.js";
import { resolveSessionConfiguredDefault } from "../agents/session-model-ref.js";
import { resolveCandidateAgentRuntime } from "../agents/thinking-runtime.js";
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
import {
  isDashboardSessionKey,
  resolveSessionDispatchKind,
} from "../sessions/session-key-utils.js";
import { sessionDeliveryChannel } from "../utils/delivery-context.read.js";
import { isLoopbackGatewayUrl } from "./net.js";
import { sessionClassificationForRow } from "./session-classification.js";
import { resolveSessionSelectedModelRef } from "./session-utils-model-selection.js";
import { prepareGatewaySessionEntryReader } from "./session-utils-store-lineage.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";

const log = createSubsystemLogger("gateway/local-model-preload");
let preloading = false;

type ShownChat = {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey?: string;
  /** Aborts when the Gateway starts to close. */
  signal?: AbortSignal;
};

export function preloadShownChatModel(chat: ShownChat): Promise<void> {
  if (preloading) {
    log.debug("Local model preload skipped: another preload is starting");
    return Promise.resolve();
  }
  preloading = true;
  return preload(chat)
    .catch((error: unknown) => {
      log.debug(`Local model preload failed: ${formatErrorMessage(error)}`);
    })
    .finally(() => {
      preloading = false;
    });
}

async function preload({ cfg, agentId, sessionKey, signal }: ShownChat): Promise<void> {
  const skip = (reason: string) => log.debug(`Local model preload skipped: ${reason}`);
  if (!(await isPreloadOn(cfg))) {
    return skip("preloadOnChatOpen is off");
  }
  if (cfg.cloudWorkers) {
    return skip("cloud workers are configured");
  }
  if (cfg.channels?.modelByChannel) {
    return skip("channel model routes are configured");
  }
  let model = resolveSessionConfiguredDefault(cfg, agentId);
  let sessionEntry: SessionEntry | undefined;
  if (sessionKey) {
    const { entry, canonicalKey } = await loadGatewaySessionEntryReadOnlyAsync(
      sessionKey,
      { agentId },
      cfg,
    );
    sessionEntry = entry;
    const { classification } = sessionClassificationForRow(cfg, canonicalKey, agentId, entry);
    // sessions.create records Control UI and app chats as direct chats under a dashboard key.
    const dashboardChat = classification === "direct" && isDashboardSessionKey(canonicalKey);
    if (classification !== "main" && classification !== "dashboard" && !dashboardChat) {
      return skip(`${classification} sessions are not preloaded`);
    }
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
    if (sessionDeliveryChannel(entry)) {
      return skip("the chat is routed to a channel");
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
    if (selected?.storedOverrideSource === "parent") {
      return skip("the chat inherits its model from another session");
    }
    if (
      selected?.storedOverrideSource === "session" &&
      resolveSessionModelOverrideSource(entry) !== "user"
    ) {
      return skip("the chat's model was chosen automatically");
    }
    model = selected;
  }
  const provider = model && cfg.models?.providers?.[model.provider];
  if (!model || !provider?.localService) {
    return skip("the model has no managed local server");
  }
  const runtime = resolveCandidateAgentRuntime({
    cfg,
    provider: model.provider,
    modelId: model.model,
    agentId,
    sessionKey,
    sessionEntry,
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
  const { healthUrl } = provider.localService;
  if (!healthUrl || !isLoopbackGatewayUrl(healthUrl)) {
    return skip("the local server has no healthUrl on this computer");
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
    if (router && isLoopbackGatewayUrl(provider.baseUrl)) {
      if (!(await loadRouterModel(provider, model.model, signal))) {
        return;
      }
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
 * Asks the router to load a model. It answers once the model's process starts. False when the
 * router's preset has no section for the model yet: the llama.cpp plugin writes that section, and
 * reloads the router, when the chat's first message goes out.
 */
async function loadRouterModel(
  provider: ModelProviderConfig,
  modelId: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const url = new URL("/models/load", provider.baseUrl);
  const { response, release } = await fetchConfiguredLocalOriginWithSsrFGuard({
    url: url.href,
    configuredLocalOriginBaseUrl: provider.baseUrl,
    policy: { allowedOrigins: [url.origin] },
    maxRedirects: 0,
    signal,
    // The start's budget: a router that never answers cannot hold the lease or later preloads.
    timeoutMs: provider.localService?.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
    capture: false,
    auditContext: "local-model-preload",
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: modelId }),
    },
  });
  await release();
  if (response.status === 404) {
    log.debug(`Local model not preloaded: the router's preset has no ${modelId} yet`);
    return false;
  }
  log.debug(`Local model preload: the router answered HTTP ${response.status} to load ${modelId}`);
  return true;
}
