import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { parseModelRef } from "openclaw/plugin-sdk/model-ref-parse";
import type { ProviderAuthMethod, ProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawConfig } from "openclaw/plugin-sdk/provider-auth";
import { LiveModelCatalogHttpError } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { readProviderJsonObjectResponse } from "openclaw/plugin-sdk/provider-http";
import { applyAgentDefaultModelPrimary } from "openclaw/plugin-sdk/provider-onboard";
import { isTransientNetworkError } from "openclaw/plugin-sdk/retry-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import { WizardCancelledError, type WizardPrompter } from "openclaw/plugin-sdk/setup";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  isHostedOllamaCloud,
  OLLAMA_CLOUD_DEFAULT_MODELS,
  OLLAMA_DEFAULT_BASE_URL,
  OLLAMA_DEFAULT_MODEL,
  resolveOllamaSetupDefaultBaseUrl,
} from "./defaults.js";
import { OLLAMA_DEFAULT_API_KEY } from "./discovery-shared.js";
import { getOllamaLatestDedupeKey } from "./model-id.js";
import { readProviderBaseUrl } from "./provider-base-url.js";
import {
  buildOllamaBaseUrlSsrFPolicy,
  buildOllamaProvider,
  enrichOllamaModelsWithContext,
  fetchOllamaModels,
  isOllamaCloudModel,
  isOllamaNonChatModel,
  isOllamaRemoteModel,
  queryOllamaModelShowInfo,
  queryOllamaModelShowInfoCached,
  resolveOllamaApiBase,
  type OllamaModelWithContext,
  type OllamaTagModel,
} from "./provider-models.js";
import {
  applyOllamaSetupLimits,
  buildOllamaModelsConfig,
  createOllamaModelLookup,
  findAvailableOllamaModelName,
  inspectOllamaModelsForSetup,
  mergeUniqueModelNames,
  normalizeOllamaModelName,
  scanOllamaModelsForSetup,
  selectAppGuidedOllamaModelFromDiscovery,
} from "./setup-model-selection.js";
import { pullOllamaModel, pullOllamaModelNonInteractive } from "./setup-pull.js";
import { resolveOllamaConfiguredNumCtx } from "./stream-compat.js";

export { buildOllamaProvider, resolveOllamaSetupDefaultBaseUrl };

const OLLAMA_SETUP_MIN_CONTEXT_TOKENS = 4_000;
const OLLAMA_SUGGESTED_MODELS_LOCAL = [OLLAMA_DEFAULT_MODEL];
const OLLAMA_SUGGESTED_MODELS_LOCAL_CLOUD = OLLAMA_CLOUD_DEFAULT_MODELS.map(
  (model) => `${model.id}:cloud`,
);
const OLLAMA_RECOMMENDED_TOOLS_MODEL = "gemma4:e4b";
const OLLAMA_RECOMMENDED_TOOLS_MODEL_SIZE = "about 9.6 GB";
const OLLAMA_HOSTED_BASE_URL_MESSAGE =
  "ollama.com is served by the Ollama Cloud provider. Choose Ollama Cloud during setup, or run `openclaw onboard --auth-choice ollama-cloud`.";

type OllamaSetupOptions = {
  customBaseUrl?: string;
  customModelId?: string;
  reset?: boolean;
};

type OllamaInteractiveMode = "cloud-local" | "local-only";

function buildOllamaUnreachableLines(baseUrl: string): string[] {
  return [
    `Ollama could not be reached at ${baseUrl}.`,
    "Start or restart the Ollama server for this address.",
    "If Ollama is not installed on that machine, download it at https://ollama.com/download",
  ];
}

function formatOllamaInventoryFailure(baseUrl: string, error: unknown): string {
  const host = URL.parse(baseUrl)?.origin ?? "the configured address";
  const status = error instanceof LiveModelCatalogHttpError ? ` (HTTP ${error.status})` : "";
  return `Could not list installed Ollama models on ${host}: GET /api/tags${status}.`;
}

function buildOllamaCloudSigninLines(signinUrl?: string): string[] {
  return [
    "Cloud models on this Ollama host need `ollama signin`.",
    signinUrl ?? "Run `ollama signin` on the configured Ollama host.",
    "",
    "Continuing with local models only for now.",
  ];
}

export const OLLAMA_CLOUD_AUTH_UNAVAILABLE =
  "Ollama could not verify cloud sign-in. Try again later.";

type OllamaCloudAuth =
  | { status: "signed-in" | "unavailable" }
  | { status: "signed-out"; signinUrl?: string };

export async function checkOllamaCloudAuth(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<OllamaCloudAuth> {
  try {
    const apiBase = resolveOllamaApiBase(baseUrl);
    const { response, release } = await fetchWithSsrFGuard({
      url: `${apiBase}/api/me`,
      init: {
        method: "POST",
      },
      timeoutMs: 5000,
      policy: buildOllamaBaseUrlSsrFPolicy(apiBase),
      auditContext: "ollama-setup.me",
      signal,
    });
    try {
      if (response.status === 401) {
        const data = await readProviderJsonObjectResponse(response, "ollama.cloud-auth").catch(
          () => undefined,
        );
        return {
          status: "signed-out",
          signinUrl: typeof data?.signin_url === "string" ? data.signin_url : undefined,
        };
      }
      return { status: response.ok ? "signed-in" : "unavailable" };
    } finally {
      void response.body?.cancel().catch(() => undefined);
      await release();
    }
  } catch {
    signal?.throwIfAborted();
    return { status: "unavailable" };
  }
}

function applyOllamaProviderConfig(
  cfg: OpenClawConfig,
  baseUrl: string,
  modelNames: string[],
  discoveredModelsByName?: Map<string, OllamaModelWithContext>,
): OpenClawConfig {
  // A different server can reuse the same tag for a different model.
  const existing = cfg.models?.providers?.ollama;
  const current =
    existing && resolveOllamaApiBase(readProviderBaseUrl(existing)) === baseUrl
      ? existing
      : undefined;
  const providerMaxTokens = current?.maxTokens;
  const configuredModel = createOllamaModelLookup(current?.models ?? [], baseUrl);
  return {
    ...cfg,
    models: {
      ...cfg.models,
      mode: cfg.models?.mode ?? "merge",
      providers: {
        ...cfg.models?.providers,
        ollama: {
          baseUrl,
          api: "ollama",
          apiKey: OLLAMA_DEFAULT_API_KEY,
          // Auth patches keep omitted fields. Clear the old default explicitly
          // when setup connects to a different server.
          ...(existing?.maxTokens !== undefined ? { maxTokens: providerMaxTokens } : {}),
          models: buildOllamaModelsConfig(modelNames, discoveredModelsByName).map((model) => {
            if (
              OLLAMA_SUGGESTED_MODELS_LOCAL.includes(model.id) &&
              !discoveredModelsByName?.has(model.id)
            ) {
              const saved = existing?.models?.find((row) => row.id === model.id);
              model.input = saved?.input ?? model.input;
            }
            return applyOllamaSetupLimits(model, baseUrl, {
              configuredModel: configuredModel(model.id),
              providerApi: current?.api,
              providerMaxTokens,
            });
          }),
        },
      },
    },
  };
}

function applyOllamaNonInteractiveConfig(
  cfg: OpenClawConfig,
  baseUrl: string,
  modelNames: string[],
  discoveredModelsByName: Map<string, OllamaModelWithContext>,
  defaultModelId: string,
): OpenClawConfig {
  return applyAgentDefaultModelPrimary(
    applyOllamaProviderConfig(cfg, baseUrl, modelNames, discoveredModelsByName),
    `ollama/${defaultModelId}`,
  );
}

function normalizeOllamaSetupBaseUrl(value: string): string {
  const trimmed = value.trim();
  return trimmed && !/^[a-z][a-z\d+.-]*:\/\//iu.test(trimmed) ? `http://${trimmed}` : trimmed;
}

async function promptForOllamaBaseUrl(
  prompter: WizardPrompter,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const defaultBaseUrl = resolveOllamaSetupDefaultBaseUrl(env);
  const baseUrlRaw = await prompter.text({
    message: "Ollama base URL",
    placeholder: defaultBaseUrl,
    validate: (value) =>
      isHostedOllamaCloud(normalizeOllamaSetupBaseUrl(value))
        ? OLLAMA_HOSTED_BASE_URL_MESSAGE
        : undefined,
  });
  return resolveOllamaApiBase(normalizeOllamaSetupBaseUrl(baseUrlRaw) || defaultBaseUrl);
}

export async function promptAndConfigureOllama(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  prompter: WizardPrompter;
  signal?: AbortSignal;
}) {
  const mode = (await params.prompter.select({
    message: "Ollama mode",
    options: [
      {
        value: "cloud-local",
        label: "Cloud + Local",
        hint: "Route cloud and local models through your Ollama host",
      },
      { value: "local-only", label: "Local only", hint: "Local models only" },
    ],
  })) as OllamaInteractiveMode;
  const { cfg, prompter, env, signal } = params;
  const baseUrl = await promptForOllamaBaseUrl(prompter, env);
  let listing;
  for (let attempt = 0; ; attempt++) {
    try {
      listing = await fetchOllamaModels(baseUrl, { signal, discoveryMode: "strict" });
      break;
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      const message = formatOllamaInventoryFailure(baseUrl, error);
      if (attempt > 0) {
        throw new WizardCancelledError(message);
      }
      await prompter.note(
        `${message}\nCheck that Ollama is running at this address. To enter a different URL, cancel and run setup again.`,
        "Ollama",
      );
      const shouldRetry = await prompter.confirm({
        message: "Retry this Ollama address now?",
        initialValue: true,
      });
      if (!shouldRetry) {
        throw new WizardCancelledError("Ollama setup cancelled");
      }
      signal?.throwIfAborted();
    }
  }

  const cloudAuth =
    mode === "cloud-local" ? await checkOllamaCloudAuth(baseUrl, signal) : undefined;
  signal?.throwIfAborted();
  if (cloudAuth?.status === "signed-out") {
    await prompter.note(
      buildOllamaCloudSigninLines(cloudAuth.signinUrl).join("\n"),
      "Ollama Cloud + Local",
    );
  }
  const localOnly = mode === "local-only" || cloudAuth?.status === "signed-out";
  const models: OllamaTagModel[] = [];
  const excludedRemoteNames: string[] = [];
  for (const model of listing.models) {
    if (localOnly && isOllamaRemoteModel(model)) {
      excludedRemoteNames.push(model.name);
    } else {
      models.push(model);
    }
  }
  const { inspectedModels, discoveredModelsByName, inspectionFailures, hasToolsCapableModel } =
    await scanOllamaModelsForSetup({ baseUrl, models, inspectTools: true, signal });

  if (inspectionFailures.length > 0) {
    await prompter.note(
      [
        "Some installed models could not be inspected and were skipped:",
        ...inspectionFailures.slice(0, 5).map((line) => `- ${line}`),
        ...(inspectionFailures.length > 5 ? [`…and ${inspectionFailures.length - 5} more`] : []),
      ].join("\n"),
      "Ollama",
    );
  }
  let discoveredModelNames = models.map((model) => model.name);
  const inspectionUsable =
    inspectedModels.length === 0 || inspectionFailures.length < inspectedModels.length;
  let pulledRecommendedModel = false;
  if (!hasToolsCapableModel && inspectionUsable) {
    const shouldPullRecommended = await prompter.confirm({
      message: `No tools-capable Ollama model is installed. Pull ${OLLAMA_RECOMMENDED_TOOLS_MODEL} (${OLLAMA_RECOMMENDED_TOOLS_MODEL_SIZE})?`,
      initialValue: false,
    });
    if (shouldPullRecommended) {
      if (!(await pullOllamaModel(baseUrl, OLLAMA_RECOMMENDED_TOOLS_MODEL, prompter, signal))) {
        throw new WizardCancelledError("Failed to download recommended Ollama model");
      }
      signal?.throwIfAborted();
      const recommendedScan = await inspectOllamaModelsForSetup(
        baseUrl,
        [{ name: OLLAMA_RECOMMENDED_TOOLS_MODEL }],
        signal,
      );
      if (recommendedScan.inspectionFailures.length > 0) {
        throw new WizardCancelledError(
          `Failed to verify pulled Ollama model: ${recommendedScan.inspectionFailures[0]}`,
        );
      }
      const [recommendedModel] = recommendedScan.inspected;
      if (recommendedModel) {
        discoveredModelsByName.set(recommendedModel.name, recommendedModel);
      }
      discoveredModelNames = mergeUniqueModelNames(discoveredModelNames, [
        OLLAMA_RECOMMENDED_TOOLS_MODEL,
      ]);
      pulledRecommendedModel = true;
    }
  }
  const offerSuggestedDownloads = !hasToolsCapableModel && !pulledRecommendedModel;
  const suggestedModelNames =
    cloudAuth?.status === "signed-in"
      ? mergeUniqueModelNames(OLLAMA_SUGGESTED_MODELS_LOCAL, OLLAMA_SUGGESTED_MODELS_LOCAL_CLOUD)
      : OLLAMA_SUGGESTED_MODELS_LOCAL.filter(
          (name) =>
            !findAvailableOllamaModelName(name, excludedRemoteNames) &&
            (offerSuggestedDownloads ||
              findAvailableOllamaModelName(name, discoveredModelNames) !== undefined),
        );
  const cloudDefaultModelId = suggestedModelNames.find(isOllamaCloudModel);
  const defaultModelId =
    selectAppGuidedOllamaModelFromDiscovery(discoveredModelsByName.values()) ?? cloudDefaultModelId;

  return {
    ...(defaultModelId ? { defaultModel: `ollama/${defaultModelId}` } : {}),
    config: applyOllamaProviderConfig(
      cfg,
      baseUrl,
      mergeUniqueModelNames(suggestedModelNames, discoveredModelNames),
      discoveredModelsByName,
    ),
  };
}

async function filterSignedOutOllamaCloudModels(
  baseUrl: string,
  models: OllamaTagModel[],
): Promise<OllamaTagModel[]> {
  const needsCloud = (model: OllamaTagModel) =>
    isOllamaCloudModel(model.name) || isHostedOllamaCloud(model.remote_host);
  if (models.some(needsCloud) && (await checkOllamaCloudAuth(baseUrl)).status === "signed-out") {
    return models.filter((model) => !needsCloud(model));
  }
  return models;
}

async function resolveNonInteractiveOllamaModels(
  baseUrl: string,
  name: string | undefined,
  models: OllamaTagModel[],
): Promise<{ models: OllamaTagModel[]; requestedCloudAuth?: OllamaCloudAuth }> {
  if (name) {
    const key = getOllamaLatestDedupeKey(name);
    const requestedNeedsCloud =
      isOllamaCloudModel(name) ||
      models.some(
        (model) =>
          getOllamaLatestDedupeKey(model.name) === key && isHostedOllamaCloud(model.remote_host),
      );
    return {
      models,
      requestedCloudAuth: requestedNeedsCloud ? await checkOllamaCloudAuth(baseUrl) : undefined,
    };
  }
  const available = await filterSignedOutOllamaCloudModels(baseUrl, models);
  if (available.length !== models.length) {
    for (const model of available) {
      const capabilities =
        model.capabilities ?? (await queryOllamaModelShowInfoCached(baseUrl, model)).capabilities;
      if (!isOllamaNonChatModel({ name: model.name, capabilities })) {
        return { models: available };
      }
    }
    throw new Error(
      "No Ollama chat models are available while this host is signed out. Run `ollama signin` or pull a local chat model on the configured Ollama host and retry.",
    );
  }
  return { models };
}

function requireOllamaChatModel(model: OllamaTagModel): void {
  if (isOllamaNonChatModel(model)) {
    const reason = model.capabilities?.includes("embedding")
      ? "only supports embeddings"
      : "does not support chat";
    throw new Error(`Ollama model ${model.name} ${reason}. Choose a chat model instead.`);
  }
}

function resolveOllamaFallbackRejection(
  cfg: OpenClawConfig,
  baseUrl: string,
  model: OllamaModelWithContext,
  requireInspection = false,
): string | undefined {
  if (isOllamaNonChatModel(model)) {
    return `Ollama model ${model.name} does not support chat`;
  }
  if (
    requireInspection &&
    (model.showInspectionFailed || typeof model.contextWindow !== "number")
  ) {
    return `Ollama could not check ${model.name}`;
  }
  const projected = applyOllamaNonInteractiveConfig(
    cfg,
    baseUrl,
    [model.name],
    new Map([[model.name, model]]),
    model.name,
  );
  const configured = projected.models?.providers?.ollama?.models[0];
  if (typeof configured?.contextWindow !== "number") {
    return `Ollama model ${model.name} does not report a usable chat limit`;
  }
  const native = (configured.api ?? "ollama") === "ollama";
  const defaults = projected.agents?.defaults;
  const primary = defaults?.model;
  const modelRef = typeof primary === "string" ? primary : primary?.primary;
  const defaultModelParams = native
    ? (() => {
        if (!modelRef) {
          return undefined;
        }
        const direct = asOptionalRecord(defaults?.models?.[modelRef]?.params);
        if (direct) {
          return direct;
        }
        const selected = parseModelRef(modelRef, "ollama", { allowPluginNormalization: false });
        for (const [key, entry] of Object.entries(defaults?.models ?? {})) {
          if (key.indexOf("/") <= 0) {
            continue;
          }
          const candidate = parseModelRef(key, "ollama", { allowPluginNormalization: false });
          if (
            candidate?.provider === "ollama" &&
            candidate.model.toLowerCase() === selected?.model.toLowerCase()
          ) {
            return asOptionalRecord(entry.params);
          }
        }
        return undefined;
      })()
    : undefined;
  const contextTokens = Math.min(
    configured.contextWindow,
    configured.contextTokens ?? configured.contextWindow,
    (native
      ? resolveOllamaConfiguredNumCtx({
          params: {
            ...defaultModelParams,
            ...configured.params,
          },
        })
      : undefined) ?? configured.contextWindow,
  );
  return contextTokens >= OLLAMA_SETUP_MIN_CONTEXT_TOKENS
    ? undefined
    : `Ollama model ${model.name} has too little room for a chat (${contextTokens} available; ${OLLAMA_SETUP_MIN_CONTEXT_TOKENS} required)`;
}

function createOllamaFallbackError(baseUrl: string, rejection?: string): Error {
  return new Error(
    [
      `No usable Ollama chat models are available at ${baseUrl}.`,
      ...(rejection ? [`${rejection}.`] : []),
      "Review the model's configured limit or download another chat model, then re-run setup.",
      "Learn more: https://docs.openclaw.ai/providers/ollama/setup",
    ].join("\n"),
  );
}

export async function validateOllamaNonInteractive(
  ctx: Parameters<NonNullable<ProviderAuthMethod["validateNonInteractive"]>>[0],
): Promise<boolean> {
  const configuredBaseUrl =
    typeof ctx.opts.customBaseUrl === "string"
      ? normalizeOllamaSetupBaseUrl(ctx.opts.customBaseUrl)
      : undefined;
  const baseUrl = resolveOllamaApiBase(configuredBaseUrl || resolveOllamaSetupDefaultBaseUrl());
  if (isHostedOllamaCloud(baseUrl)) {
    throw new Error(OLLAMA_HOSTED_BASE_URL_MESSAGE);
  }
  const discovery = await fetchOllamaModels(baseUrl);
  if (!discovery.reachable) {
    throw new Error(
      `Ollama could not be reached at ${baseUrl}.\nDownload it at https://ollama.com/download`,
    );
  }

  const requestedModel = normalizeOllamaModelName(
    typeof ctx.opts.customModelId === "string" ? ctx.opts.customModelId : undefined,
  );
  const { models, requestedCloudAuth: cloudAuth } = await resolveNonInteractiveOllamaModels(
    baseUrl,
    requestedModel,
    discovery.models,
  );
  const availableModelNames = models.map((model) => model.name);
  if (cloudAuth?.status === "unavailable") {
    throw new Error(OLLAMA_CLOUD_AUTH_UNAVAILABLE);
  }
  if (cloudAuth?.status === "signed-out") {
    throw new Error(
      `Cloud models on this Ollama host need \`ollama signin\`.\n${
        cloudAuth.signinUrl ?? "Run `ollama signin` on the configured Ollama host."
      }`,
    );
  }
  if (requestedModel && isOllamaCloudModel(requestedModel)) {
    const showInfo = await queryOllamaModelShowInfo(baseUrl, requestedModel);
    if (typeof showInfo.contextWindow !== "number" && (showInfo.capabilities?.length ?? 0) === 0) {
      throw new Error(
        `Ollama model ${requestedModel} was not found at ${baseUrl}.\nAvailable models: ${
          availableModelNames.join(", ") || "(none)"
        }`,
      );
    }
    requireOllamaChatModel({
      name: requestedModel,
      capabilities:
        showInfo.capabilities ??
        models.find((model) => model.name === requestedModel)?.capabilities,
    });
    return true;
  }
  if (availableModelNames.length === 0) {
    throw new Error(
      `No Ollama models are available at ${baseUrl}.\nPull a model first, then re-run setup.`,
    );
  }
  if (requestedModel) {
    const availableName = findAvailableOllamaModelName(requestedModel, availableModelNames);
    if (!availableName) {
      throw new Error(
        `Ollama model ${requestedModel} was not found at ${baseUrl}.\nAvailable models: ${availableModelNames.join(", ")}`,
      );
    }
    const listedModel = models.find((model) => model.name === availableName);
    const inspectedModel = await queryOllamaModelShowInfo(baseUrl, availableName);
    requireOllamaChatModel({
      name: availableName,
      capabilities: inspectedModel.capabilities ?? listedModel?.capabilities,
    });
  } else {
    const { discoveredModelsByName } = await scanOllamaModelsForSetup({ baseUrl, models });
    if (
      models.every((model) => isOllamaNonChatModel(discoveredModelsByName.get(model.name) ?? model))
    ) {
      const firstModel = discoveredModelsByName.values().next().value;
      throw createOllamaFallbackError(
        baseUrl,
        firstModel && resolveOllamaFallbackRejection(ctx.config, baseUrl, firstModel),
      );
    }
    await prepareOllamaNonInteractiveConfig(
      {
        nextConfig: ctx.config,
        baseConfig: ctx.baseConfig,
        opts: { customBaseUrl: configuredBaseUrl, reset: true },
        runtime: ctx.runtime,
        agentDir: ctx.agentDir,
      },
      { listedModels: discovery.models, models, discoveredModelsByName },
    );
  }
  return true;
}

export async function configureOllamaNonInteractive(params: {
  nextConfig: OpenClawConfig;
  baseConfig?: OpenClawConfig;
  opts: OllamaSetupOptions;
  runtime: RuntimeEnv;
  agentDir?: string;
}): Promise<OpenClawConfig> {
  const { config, model } = await prepareOllamaNonInteractiveConfig(params);
  params.runtime.log(`Default Ollama model: ${model.name}`);
  return config;
}

async function prepareOllamaNonInteractiveConfig(
  params: Parameters<typeof configureOllamaNonInteractive>[0],
  resetDiscovery?: {
    listedModels: OllamaTagModel[];
    models: OllamaTagModel[];
    discoveredModelsByName: Map<string, OllamaModelWithContext>;
  },
) {
  const baseUrl = resolveOllamaApiBase(
    normalizeOllamaSetupBaseUrl(params.opts.customBaseUrl ?? "") ||
      resolveOllamaSetupDefaultBaseUrl(),
  );
  if (isHostedOllamaCloud(baseUrl)) {
    throw new Error(OLLAMA_HOSTED_BASE_URL_MESSAGE);
  }
  const listedModels =
    resetDiscovery?.listedModels ??
    (
      await fetchOllamaModels(baseUrl, {
        discoveryMode: "strict",
      }).catch((error: unknown) => {
        if (isTransientNetworkError(error)) {
          const host = URL.parse(baseUrl)?.origin ?? "the configured address";
          throw new Error(buildOllamaUnreachableLines(host).join("\n"), { cause: error });
        }
        throw new Error(formatOllamaInventoryFailure(baseUrl, error), { cause: error });
      })
    ).models;

  const explicitModel = normalizeOllamaModelName(params.opts.customModelId);
  const preparingReset = params.opts.reset === true && !explicitModel;
  const { models, requestedCloudAuth: cloudAuth } = resetDiscovery
    ? { models: resetDiscovery.models, requestedCloudAuth: undefined }
    : await resolveNonInteractiveOllamaModels(baseUrl, explicitModel, listedModels);
  if (cloudAuth?.status === "signed-out") {
    throw new Error(
      `Ollama cannot use ${explicitModel} while signed out. Run \`ollama signin\` on the configured Ollama host and retry.`,
    );
  }
  const { discoveredModelsByName } =
    resetDiscovery ?? (await scanOllamaModelsForSetup({ baseUrl, models }));
  const modelNames = models.map((model) => model.name);
  const orderedModelNames = mergeUniqueModelNames(
    OLLAMA_SUGGESTED_MODELS_LOCAL.filter(
      (modelName) => findAvailableOllamaModelName(modelName, modelNames) !== undefined,
    ),
    modelNames,
  );

  const requestedDefaultModelId =
    explicitModel ??
    selectAppGuidedOllamaModelFromDiscovery(discoveredModelsByName.values()) ??
    OLLAMA_DEFAULT_MODEL;
  const availableModelNames = new Set(modelNames);
  const availableDefaultModelId = findAvailableOllamaModelName(
    requestedDefaultModelId,
    availableModelNames,
  );
  const requestedCloudModel = isOllamaCloudModel(requestedDefaultModelId);
  const inspectAvailableModel = async (name: string): Promise<OllamaModelWithContext> => {
    const model =
      discoveredModelsByName.get(name) ??
      expectDefined(
        (
          await enrichOllamaModelsWithContext(baseUrl, [
            models.find((candidate) => candidate.name === name) ?? { name },
          ])
        )[0],
        "selected Ollama setup model",
      );
    if (!model.showInspectionFailed || !requestedCloudModel || availableDefaultModelId) {
      discoveredModelsByName.set(name, model);
    }
    return model;
  };

  const fallbackConfig =
    params.nextConfig.agents?.ownership === "explicit" && params.baseConfig
      ? { ...params.nextConfig, agents: params.baseConfig.agents }
      : params.nextConfig;
  const selectFallback = async () => {
    const fallbackModels = explicitModel
      ? await filterSignedOutOllamaCloudModels(baseUrl, models)
      : models;
    const fallbackModelNames = fallbackModels.map((model) => model.name);
    let fallbackRejection: string | undefined;
    let fallbackModelId: string | undefined;
    for (const name of orderedModelNames) {
      const availableName = findAvailableOllamaModelName(name, fallbackModelNames);
      if (!availableName) {
        continue;
      }
      const rejection = resolveOllamaFallbackRejection(
        fallbackConfig,
        baseUrl,
        await inspectAvailableModel(availableName),
        preparingReset,
      );
      if (rejection) {
        fallbackRejection ??= rejection;
        continue;
      }
      fallbackModelId = availableName;
      break;
    }
    return { fallbackModelId, fallbackRejection };
  };
  const resetFallback =
    preparingReset && !availableDefaultModelId ? await selectFallback() : undefined;
  let pulledRequestedModel = false;
  let defaultModelId =
    availableDefaultModelId ?? resetFallback?.fallbackModelId ?? requestedDefaultModelId;

  if (requestedCloudModel) {
    availableModelNames.add(requestedDefaultModelId);
  } else if (
    !findAvailableOllamaModelName(defaultModelId, availableModelNames) &&
    !findAvailableOllamaModelName(
      requestedDefaultModelId,
      listedModels.map((model) => model.name),
    )
  ) {
    pulledRequestedModel = await pullOllamaModelNonInteractive(
      baseUrl,
      requestedDefaultModelId,
      params.runtime,
    );
    if (pulledRequestedModel) {
      availableModelNames.add(requestedDefaultModelId);
    }
  }

  let allModelNames = orderedModelNames;
  if (
    (pulledRequestedModel || requestedCloudModel) &&
    !allModelNames.includes(requestedDefaultModelId)
  ) {
    allModelNames = [...allModelNames, requestedDefaultModelId];
  }

  if (!findAvailableOllamaModelName(defaultModelId, availableModelNames)) {
    const { fallbackModelId, fallbackRejection } = resetFallback ?? (await selectFallback());
    if (!fallbackModelId) {
      throw createOllamaFallbackError(baseUrl, fallbackRejection);
    }

    defaultModelId = fallbackModelId;
    params.runtime.log(
      `${fallbackRejection ?? `Ollama model ${requestedDefaultModelId} was not available`}; using ${defaultModelId} instead.${
        fallbackRejection ? "\nLearn more: https://docs.openclaw.ai/providers/ollama/setup" : ""
      }`,
    );
  }

  const model = await inspectAvailableModel(defaultModelId);
  requireOllamaChatModel(model);
  if (preparingReset) {
    const rejection = resolveOllamaFallbackRejection(fallbackConfig, baseUrl, model, true);
    if (rejection) {
      throw new Error(
        [
          `${rejection}.`,
          "Choose another installed chat model with --custom-model-id before resetting.",
          "Learn more: https://docs.openclaw.ai/providers/ollama/setup",
        ].join("\n"),
      );
    }
  }

  const config = applyOllamaNonInteractiveConfig(
    params.nextConfig,
    baseUrl,
    allModelNames,
    discoveredModelsByName,
    defaultModelId,
  );
  return { config, model };
}

export async function ensureOllamaModelPulled(
  params: Parameters<NonNullable<ProviderPlugin["onModelSelected"]>>[0],
): Promise<void> {
  if (!params.model.startsWith("ollama/")) {
    return;
  }
  const provider = params.config.models?.providers?.ollama;
  const modelName = params.model.slice("ollama/".length);
  const row = provider?.models?.find((entry) => entry.id === modelName);
  const baseUrl = row?.baseUrl?.trim() || readProviderBaseUrl(provider) || OLLAMA_DEFAULT_BASE_URL;
  if (isOllamaCloudModel(modelName)) {
    return;
  }
  const { models } = await fetchOllamaModels(baseUrl);
  if (
    findAvailableOllamaModelName(
      modelName,
      models.map((model) => model.name),
    )
  ) {
    return;
  }
  if (!(await pullOllamaModel(baseUrl, modelName, params.prompter))) {
    throw new WizardCancelledError("Failed to download selected Ollama model");
  }
  if (
    !params.modelIdsBeforeSetup ||
    !row ||
    (row.api ?? provider?.api) !== "ollama" ||
    row.baseUrl
  ) {
    return;
  }
  const existing = params.modelIdsBeforeSetup.includes(modelName);
  if (
    existing &&
    (!OLLAMA_SUGGESTED_MODELS_LOCAL.includes(modelName) || !row.input?.includes("image"))
  ) {
    return;
  }
  const { capabilities } = await queryOllamaModelShowInfo(baseUrl, modelName);
  const vision = capabilities?.includes("vision");
  if (existing && vision === false) {
    row.input = row.input.filter((input) => input !== "image");
  } else if (!existing && vision) {
    row.input = ["text", "image"];
  }
}
