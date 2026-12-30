import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import type { ProviderAuthMethod } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawConfig } from "openclaw/plugin-sdk/provider-auth";
import { LiveModelCatalogHttpError } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { applyAgentDefaultModelPrimary } from "openclaw/plugin-sdk/provider-onboard";
import { isTransientNetworkError } from "openclaw/plugin-sdk/retry-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import { WizardCancelledError, type WizardPrompter } from "openclaw/plugin-sdk/setup";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  isHostedOllamaCloud,
  OLLAMA_CLOUD_DEFAULT_MODELS,
  OLLAMA_DEFAULT_BASE_URL,
  OLLAMA_DEFAULT_MODEL,
  resolveOllamaSetupDefaultBaseUrl,
} from "./defaults.js";
import { OLLAMA_DEFAULT_API_KEY } from "./discovery-shared.js";
import { readProviderBaseUrl } from "./provider-base-url.js";
import {
  buildOllamaBaseUrlSsrFPolicy,
  buildOllamaProvider,
  enrichOllamaModelsWithContext,
  fetchOllamaModels,
  isOllamaCloudModel,
  isOllamaNonChatModel,
  queryOllamaModelShowInfo,
  resolveOllamaApiBase,
  type OllamaModelWithContext,
  type OllamaTagModel,
} from "./provider-models.js";
import {
  applyOllamaSetupLimits,
  buildOllamaModelsConfig,
  createOllamaModelLookup,
  discoverOllamaModelsForSetup,
  findAvailableOllamaModelName,
  inspectOllamaModelsForSetup,
  mergeUniqueModelNames,
  normalizeOllamaModelName,
  selectAppGuidedOllamaModelFromDiscovery,
} from "./setup-model-selection.js";
import { pullOllamaModel, pullOllamaModelNonInteractive } from "./setup-pull.js";

export { buildOllamaProvider, resolveOllamaSetupDefaultBaseUrl };

// This wizard API passes the same prompter, but not the pre-setup config, to selection.
const pendingSetup = new WeakMap<WizardPrompter, { baseUrl: string; ids: Set<string> }>();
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
};

// Hosted ollama.com access is the separate `ollama-cloud` auth choice.
type OllamaInteractiveMode = "cloud-local" | "local-only";

const HOST_BACKED_OLLAMA_MODE_CONFIG: Record<
  OllamaInteractiveMode,
  { includeCloudModels: boolean; noteTitle: string }
> = {
  "cloud-local": {
    includeCloudModels: true,
    noteTitle: "Ollama Cloud + Local",
  },
  "local-only": {
    includeCloudModels: false,
    noteTitle: "Ollama",
  },
};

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

export async function checkOllamaCloudAuth(
  baseUrl: string,
): Promise<{ signedIn: boolean; signinUrl?: string }> {
  const { signedIn, signinUrl } = await readOllamaCloudAuth(baseUrl);
  return { signedIn, signinUrl };
}

async function readOllamaCloudAuth(
  baseUrl: string,
): Promise<{ signedIn: boolean; signinUrl?: string; signedOut?: boolean }> {
  try {
    const apiBase = resolveOllamaApiBase(baseUrl);
    const { response, release } = await fetchWithSsrFGuard({
      url: `${apiBase}/api/me`,
      init: {
        method: "POST",
      },
      // Guard-owned timeoutMs also bounds DNS/proxy preflight; init.signal does not.
      timeoutMs: 5000,
      policy: buildOllamaBaseUrlSsrFPolicy(apiBase),
      auditContext: "ollama-setup.me",
    });
    try {
      if (response.status === 401) {
        const data = await readProviderJsonResponse<{ signin_url?: string }>(
          response,
          "ollama.cloud-auth",
        ).catch(() => undefined);
        return { signedIn: false, signedOut: true, signinUrl: data?.signin_url };
      }
      if (!response.ok) {
        return { signedIn: false };
      }
      return { signedIn: true };
    } finally {
      // Capture can retain a cloned tee branch, so cancellation must not delay
      // the guard's bounded dispatcher release.
      void response.body?.cancel().catch(() => undefined);
      await release();
    }
  } catch {
    return { signedIn: false };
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

async function promptForOllamaBaseUrl(
  prompter: WizardPrompter,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const defaultBaseUrl = resolveOllamaSetupDefaultBaseUrl(env);
  const baseUrlRaw = await prompter.text({
    message: "Ollama base URL",
    // Prefilling the default makes typed input append to it; hint it and use it for blank input.
    placeholder: defaultBaseUrl,
    validate: (value) =>
      isHostedOllamaCloud(value.trim()) ? OLLAMA_HOSTED_BASE_URL_MESSAGE : undefined,
  });
  return resolveOllamaApiBase((baseUrlRaw.trim() || defaultBaseUrl).replace(/\/+$/, ""));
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
  let discovery: Awaited<ReturnType<typeof discoverOllamaModelsForSetup>>;
  for (let attempt = 0; ; attempt++) {
    try {
      discovery = await discoverOllamaModelsForSetup({
        baseUrl,
        includeRemoteModels: HOST_BACKED_OLLAMA_MODE_CONFIG[mode].includeCloudModels,
        inspectTools: true,
        discoveryMode: "strict",
        ...(signal ? { signal } : {}),
      });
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

  const {
    models,
    inspectedModels,
    discoveredModelsByName,
    inspectionFailures,
    hasToolsCapableModel,
  } = discovery;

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
  // A pull offer is only meaningful when inspection actually worked: if every
  // scan failed we cannot know what is installed, so recommending a multi-GB
  // download would be guesswork against a misbehaving server.
  const inspectionUsable =
    inspectedModels.length === 0 || inspectionFailures.length < inspectedModels.length;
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
      // Unlike the pre-existing-model scan, a just-pulled model that cannot be
      // verified is a hard failure: configuring it unenriched would silently
      // drop the tools capability the pull was for.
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
    }
  }
  const resolveHostBackedSuggestedModelNames = async (): Promise<string[]> => {
    const modeConfig = HOST_BACKED_OLLAMA_MODE_CONFIG[mode];
    if (!modeConfig.includeCloudModels) {
      return OLLAMA_SUGGESTED_MODELS_LOCAL;
    }

    const auth = await checkOllamaCloudAuth(baseUrl);
    if (auth.signedIn) {
      return mergeUniqueModelNames(
        OLLAMA_SUGGESTED_MODELS_LOCAL,
        OLLAMA_SUGGESTED_MODELS_LOCAL_CLOUD,
      );
    }

    await prompter.note(
      buildOllamaCloudSigninLines(auth.signinUrl).join("\n"),
      modeConfig.noteTitle,
    );
    return OLLAMA_SUGGESTED_MODELS_LOCAL;
  };
  const suggestedModelNames = await resolveHostBackedSuggestedModelNames();
  pendingSetup.set(prompter, {
    baseUrl,
    ids: new Set(cfg.models?.providers?.ollama?.models.map((row) => row.id) ?? []),
  });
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
  if (models.some(needsCloud) && (await readOllamaCloudAuth(baseUrl)).signedOut) {
    return models.filter((model) => !needsCloud(model));
  }
  return models;
}

function requireOllamaChatModel(model: OllamaTagModel): void {
  if (isOllamaNonChatModel(model)) {
    const reason = model.capabilities?.includes("embedding")
      ? "only supports embeddings"
      : "does not support chat";
    throw new Error(`Ollama model ${model.name} ${reason}. Choose a chat model instead.`);
  }
}

/** Checks existing host models without pulling or mutating state before reset. */
export async function validateOllamaNonInteractive(
  ctx: Parameters<NonNullable<ProviderAuthMethod["validateNonInteractive"]>>[0],
): Promise<boolean> {
  const configuredBaseUrl =
    typeof ctx.opts.customBaseUrl === "string" ? ctx.opts.customBaseUrl.trim() : undefined;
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
  const availableModelNames = discovery.models.map((model) => model.name);
  if (requestedModel && isOllamaCloudModel(requestedModel)) {
    const cloudAuth = await checkOllamaCloudAuth(baseUrl);
    if (!cloudAuth.signedIn) {
      throw new Error(
        `Cloud models on this Ollama host need \`ollama signin\`.\n${
          cloudAuth.signinUrl ?? "Run `ollama signin` on the configured Ollama host."
        }`,
      );
    }
    // A catalog row alone does not prove a cloud model still exists.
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
        discovery.models.find((model) => model.name === requestedModel)?.capabilities,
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
    const listedModel = discovery.models.find((model) => model.name === availableName);
    const inspectedModel = await queryOllamaModelShowInfo(baseUrl, availableName);
    requireOllamaChatModel({
      name: availableName,
      capabilities: inspectedModel.capabilities ?? listedModel?.capabilities,
    });
  } else if (discovery.models.every(isOllamaNonChatModel)) {
    throw new Error(
      `No Ollama chat models are available at ${baseUrl}.\nPull a chat model first, then re-run setup.`,
    );
  }
  return true;
}

export async function configureOllamaNonInteractive(params: {
  nextConfig: OpenClawConfig;
  opts: OllamaSetupOptions;
  runtime: RuntimeEnv;
  agentDir?: string;
}): Promise<OpenClawConfig> {
  const baseUrl = resolveOllamaApiBase(
    (params.opts.customBaseUrl?.trim() || resolveOllamaSetupDefaultBaseUrl()).replace(/\/+$/, ""),
  );
  if (isHostedOllamaCloud(baseUrl)) {
    throw new Error(OLLAMA_HOSTED_BASE_URL_MESSAGE);
  }
  const { models: inventory, discoveredModelsByName } = await discoverOllamaModelsForSetup({
    baseUrl,
    discoveryMode: "strict",
  }).catch((error: unknown) => {
    if (isTransientNetworkError(error)) {
      const host = URL.parse(baseUrl)?.origin ?? "the configured address";
      throw new Error(buildOllamaUnreachableLines(host).join("\n"), { cause: error });
    }
    throw new Error(formatOllamaInventoryFailure(baseUrl, error), { cause: error });
  });
  const explicitModel = normalizeOllamaModelName(params.opts.customModelId);

  const models = explicitModel
    ? inventory
    : await filterSignedOutOllamaCloudModels(baseUrl, inventory);
  const modelNames = models.map((model) => model.name);
  if (models !== inventory) {
    const retained = new Set(modelNames);
    for (const name of discoveredModelsByName.keys()) {
      if (!retained.has(name)) {
        discoveredModelsByName.delete(name);
      }
    }
  }
  // Configured local models are advertised as available, so suggested models
  // belong in the inventory only when Ollama actually reports them as installed.
  const orderedModelNames = mergeUniqueModelNames(
    OLLAMA_SUGGESTED_MODELS_LOCAL.filter(
      (modelName) => findAvailableOllamaModelName(modelName, modelNames) !== undefined,
    ),
    modelNames,
  );

  const requestedDefaultModelId =
    explicitModel ??
    selectAppGuidedOllamaModelFromDiscovery(discoveredModelsByName.values()) ??
    expectDefined(OLLAMA_SUGGESTED_MODELS_LOCAL[0], "default suggested Ollama model");
  const availableModelNames = new Set(modelNames);
  const availableDefaultModelId = findAvailableOllamaModelName(
    requestedDefaultModelId,
    availableModelNames,
  );
  const requestedCloudModel = isOllamaCloudModel(requestedDefaultModelId);
  let pulledRequestedModel = false;

  if (requestedCloudModel) {
    availableModelNames.add(requestedDefaultModelId);
  } else if (!availableDefaultModelId && models === inventory) {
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
  let defaultModelId = availableDefaultModelId ?? requestedDefaultModelId;
  if (
    (pulledRequestedModel || requestedCloudModel) &&
    !allModelNames.includes(requestedDefaultModelId)
  ) {
    allModelNames = [...allModelNames, requestedDefaultModelId];
  }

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
    // Older daemons may not know an unlisted Cloud tag. Keep its setup defaults on failure.
    if (!model.showInspectionFailed || !requestedCloudModel || availableDefaultModelId) {
      discoveredModelsByName.set(name, model);
    }
    return model;
  };

  if (!findAvailableOllamaModelName(defaultModelId, availableModelNames)) {
    const fallbackModels = explicitModel
      ? await filterSignedOutOllamaCloudModels(baseUrl, models)
      : models;
    const fallbackModelNames = fallbackModels.map((model) => model.name);
    let fallbackModelId: string | undefined;
    for (const name of allModelNames) {
      // Fallbacks beyond the initial scan must be inspected before becoming the chat default.
      const availableName = findAvailableOllamaModelName(name, fallbackModelNames);
      if (availableName && !isOllamaNonChatModel(await inspectAvailableModel(availableName))) {
        fallbackModelId = availableName;
        break;
      }
    }
    if (!fallbackModelId) {
      throw new Error(
        [
          `No Ollama chat models are available at ${baseUrl}.`,
          "Pull a chat model first, then re-run setup.",
        ].join("\n"),
      );
    }

    defaultModelId = fallbackModelId;
    params.runtime.log(
      `Ollama model ${requestedDefaultModelId} was not available; using ${defaultModelId} instead.`,
    );
  }

  requireOllamaChatModel(await inspectAvailableModel(defaultModelId));

  const config = applyOllamaProviderConfig(
    params.nextConfig,
    baseUrl,
    allModelNames,
    discoveredModelsByName,
  );
  params.runtime.log(`Default Ollama model: ${defaultModelId}`);
  return applyAgentDefaultModelPrimary(config, `ollama/${defaultModelId}`);
}

export async function ensureOllamaModelPulled(params: {
  config: OpenClawConfig;
  model: string;
  prompter: WizardPrompter;
}): Promise<void> {
  const setup = pendingSetup.get(params.prompter);
  pendingSetup.delete(params.prompter);
  if (!params.model.startsWith("ollama/")) {
    return;
  }
  const baseUrl =
    readProviderBaseUrl(params.config.models?.providers?.ollama) ?? OLLAMA_DEFAULT_BASE_URL;
  const modelName = params.model.slice("ollama/".length);
  const provider = params.config.models?.providers?.ollama;
  const row = provider?.models?.find((candidate) => candidate.id === modelName);
  if (
    isOllamaCloudModel(modelName) ||
    row?.baseUrl ||
    (row && (row.api ?? provider?.api) !== "ollama")
  ) {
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
  if (setup?.baseUrl !== baseUrl || !row) {
    return;
  }
  const existing = setup.ids.has(modelName);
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
