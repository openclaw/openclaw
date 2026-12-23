import {
  createExactToolMatcher,
  type ToolGrantOptions,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerConnectionClass } from "./config-contracts.js";
import { normalizeCodexDynamicToolName } from "./dynamic-tool-profile.js";
import {
  DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS,
  listCodexThreadModels,
  type CodexAppServerModel,
  type CodexAudioRestriction,
  type CodexModelListObserver,
} from "./models.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import type { CodexAppServerThreadBinding } from "./session-binding.js";
import type {
  CodexPluginThreadConfigProvider,
  CodexStartOrResumeThreadParams,
} from "./thread-lifecycle-types.js";

export function shouldRotateCodexAppServerBindingForRuntime(params: {
  connectionClass: CodexAppServerConnectionClass;
  current?: string;
  binding?: string;
}): boolean {
  if (!params.current || params.binding === params.current) {
    return false;
  }
  return params.connectionClass === "remote" || Boolean(params.binding);
}

type CodexMultiAgentVersion = NonNullable<CodexAppServerModel["multiAgentVersion"]>;
type CodexMultiAgentVersions = ReadonlyMap<string, CodexMultiAgentVersion>;

type CodexMultiAgentSnapshot = {
  versions: CodexMultiAgentVersions;
  excludesAudio: CodexAudioRestriction;
};

const multiAgentVersionSnapshots = new WeakMap<
  CodexAppServerClient,
  Promise<CodexMultiAgentSnapshot> | CodexMultiAgentSnapshot
>();

const cachedAudioRestriction: CodexAudioRestriction = (client, model) => {
  const snapshot = multiAgentVersionSnapshots.get(client);
  return Boolean(snapshot && "excludesAudio" in snapshot && snapshot.excludesAudio(client, model));
};

async function loadCodexMultiAgentSnapshot(
  client: CodexAppServerClient,
  signal: AbortSignal | undefined,
): Promise<CodexMultiAgentSnapshot> {
  const { models, excludesAudio } = await listCodexThreadModels(
    client,
    <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
      client.request<T>(method, requestParams, {
        signal,
        timeoutMs: DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS,
      }),
  );
  const versions = new Map<string, CodexMultiAgentVersion>();
  for (const model of models) {
    if (model.multiAgentVersion) {
      versions.set(model.id.toLowerCase(), model.multiAgentVersion);
      versions.set(model.model.toLowerCase(), model.multiAgentVersion);
    }
  }
  return { versions, excludesAudio };
}

async function readCodexMultiAgentVersions(
  client: CodexAppServerClient,
  signal: AbortSignal | undefined,
): Promise<CodexMultiAgentVersions> {
  let lookup = multiAgentVersionSnapshots.get(client);
  if (!lookup) {
    lookup = loadCodexMultiAgentSnapshot(client, signal);
    multiAgentVersionSnapshots.set(client, lookup);
  }
  let snapshot: CodexMultiAgentSnapshot;
  try {
    snapshot = await lookup;
  } catch {
    if (multiAgentVersionSnapshots.get(client) === lookup) {
      multiAgentVersionSnapshots.delete(client);
    }
    signal?.throwIfAborted();
    return new Map();
  }
  if (snapshot !== lookup) {
    multiAgentVersionSnapshots.set(client, snapshot);
  }
  return snapshot.versions;
}

function resolveCodexMultiAgentVersion(versions: CodexMultiAgentVersions, modelRef: string) {
  let modelId = modelRef.trim().toLowerCase();
  const slashIndex = modelId.indexOf("/");
  if (slashIndex > 0) {
    const provider = modelId.slice(0, slashIndex);
    if (provider !== "openai" && provider !== "codex") {
      return undefined;
    }
    modelId = modelId.slice(slashIndex + 1);
  }
  return versions.get(modelId);
}

export async function shouldRotateCodexMultiAgentBinding(params: {
  client: CodexAppServerClient;
  signal: AbortSignal | undefined;
  binding: CodexAppServerThreadBinding;
  requestedModel: string;
  observeModels?: CodexModelListObserver;
}): Promise<boolean> {
  params.observeModels?.(cachedAudioRestriction);
  const bindingModel = params.binding.model;
  if (
    !bindingModel ||
    bindingModel === params.requestedModel ||
    params.binding.connectionScope === "supervision"
  ) {
    return false;
  }
  const versions = await readCodexMultiAgentVersions(params.client, params.signal);
  const bindingVersion = resolveCodexMultiAgentVersion(versions, bindingModel);
  const requestedVersion = resolveCodexMultiAgentVersion(versions, params.requestedModel);
  return Boolean(bindingVersion && requestedVersion && bindingVersion !== requestedVersion);
}

export function isTransientWebSearchRestriction(
  params: Pick<
    CodexStartOrResumeThreadParams,
    "params" | "nativeProviderWebSearchSupport" | "persistentWebSearchAllowed" | "webSearchAllowed"
  >,
): boolean {
  if (params.nativeProviderWebSearchSupport === "unknown") {
    return true;
  }
  if (params.params.config?.tools?.web?.search?.enabled === false) {
    return false;
  }
  if (params.params.disableTools === true) {
    return true;
  }
  if (params.webSearchAllowed !== false) {
    return false;
  }
  if (params.persistentWebSearchAllowed !== undefined) {
    return params.persistentWebSearchAllowed;
  }
  const { exactToolGrant, toolsAllow: names }: ToolGrantOptions = params.params;
  if (exactToolGrant) {
    return !createExactToolMatcher(exactToolGrant)("web_search");
  }
  if (names === undefined) {
    return false;
  }
  return !names.some((name) => {
    const normalized = normalizeCodexDynamicToolName(name);
    return normalized === "*" || normalized === "web_search";
  });
}
export function shouldRecheckRecoverablePluginBinding(params: {
  binding: CodexAppServerThreadBinding;
  pluginThreadConfig?: CodexPluginThreadConfigProvider;
}): boolean {
  if (!params.pluginThreadConfig?.enabled) {
    return false;
  }
  if (
    !params.binding.pluginAppsFingerprint ||
    !params.binding.pluginAppsInputFingerprint ||
    params.binding.pluginAppsInputFingerprint !== params.pluginThreadConfig.inputFingerprint
  ) {
    return false;
  }
  const policyContext = params.binding.pluginAppPolicyContext;
  if (!policyContext) {
    return false;
  }
  const enabledPluginConfigKeys = params.pluginThreadConfig.enabledPluginConfigKeys ?? [];
  const recoverablePluginConfigKeys =
    params.pluginThreadConfig.recoverablePluginConfigKeys ?? enabledPluginConfigKeys;
  const recoverablePluginConfigKeySet = new Set(recoverablePluginConfigKeys);
  const bindingContainsSettledPlugin = enabledPluginConfigKeys.some(
    (configKey) =>
      !recoverablePluginConfigKeySet.has(configKey) &&
      ((policyContext.pluginAppIds[configKey]?.length ?? 0) > 0 ||
        Object.values(policyContext.apps).some(
          (app) => app.source !== "account" && app.configKey === configKey,
        )),
  );
  const accountAppRecoveryEnabled =
    params.pluginThreadConfig.accountAppRecoveryEnabled ?? enabledPluginConfigKeys.length === 0;
  return (
    bindingContainsSettledPlugin ||
    (accountAppRecoveryEnabled && Object.keys(policyContext.apps).length === 0) ||
    recoverablePluginConfigKeys.length > 0
  );
}
