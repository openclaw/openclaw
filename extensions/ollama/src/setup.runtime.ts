import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import type { ProviderAuthMethod, ProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawConfig } from "openclaw/plugin-sdk/provider-auth";
import { LiveModelCatalogHttpError } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { readProviderJsonObjectResponse } from "openclaw/plugin-sdk/provider-http";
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
import { getOllamaLatestDedupeKey } from "./model-id.js";
import { readProviderBaseUrl } from "./provider-base-url.js";
import {
  buildOllamaBaseUrlSsrFPolicy,
  buildOllamaProvider,
  capLocalOllamaProviderContext,
  enrichOllamaModelsWithContext,
  fetchOllamaModels,
  isOllamaCloudModel,
  isOllamaEmbeddingOnlyModel,
  isOllamaRemoteModel,
  queryOllamaModelShowInfo,
  queryOllamaModelShowInfoCached,
  resolveOllamaApiBase,
  type OllamaModelWithContext,
  type OllamaTagModel,
} from "./provider-models.js";
import {
  buildOllamaModelsConfig,
  findAvailableOllamaModelName,
  inspectOllamaModelsForSetup,
  mergeUniqueModelNames,
  normalizeOllamaModelName,
  scanOllamaModelsForSetup,
  selectAppGuidedOllamaModelFromDiscovery,
} from "./setup-model-selection.js";
import { pullOllamaModel, pullOllamaModelNonInteractive } from "./setup-pull.js";

export { buildOllamaProvider, resolveOllamaSetupDefaultBaseUrl };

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
      // Guard-owned timeoutMs also bounds DNS/proxy preflight; init.signal does not.
      timeoutMs: 5000,
      policy: buildOllamaBaseUrlSsrFPolicy(apiBase),
      auditContext: "ollama-setup.me",
      signal,
    });
    try {
      if (response.status === 401) {
        // The status confirms sign-out even when the optional sign-in URL cannot be read.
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
      // Capture can retain a cloned tee branch, so cancellation must not delay
      // the guard's bounded dispatcher release.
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
  return {
    ...cfg,
    models: {
      ...cfg.models,
      mode: cfg.models?.mode ?? "merge",
      providers: {
        ...cfg.models?.providers,
        ollama: capLocalOllamaProviderContext({
          baseUrl,
          api: "ollama",
          apiKey: OLLAMA_DEFAULT_API_KEY,
          models: buildOllamaModelsConfig(modelNames, discoveredModelsByName),
        }),
      },
    },
  };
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
    // Prefilling the default makes typed input append to it; hint it and use it for blank input.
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
  // Keep excluded names so suggestions cannot reintroduce a remote tag via its :latest alias.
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
  // A pull offer is only meaningful when inspection actually worked: if every
  // scan failed we cannot know what is installed, so recommending a multi-GB
  // download would be guesswork against a misbehaving server.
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
      pulledRecommendedModel = true;
    }
  }
  // An uninstalled local suggestion is only a picker download offer. Once a
  // tools-capable model is installed, it would stay behind as an unavailable row.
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
  const needsCloud = (model: OllamaTagModel) =>
    isOllamaCloudModel(model.name) || isHostedOllamaCloud(model.remote_host);
  if (models.some(needsCloud) && (await checkOllamaCloudAuth(baseUrl)).status === "signed-out") {
    const available = models.filter((model) => !needsCloud(model));
    for (const model of available) {
      // Older daemons report capabilities only in /api/show. Check before either
      // pulling a suggested default or allowing a destructive reset.
      const capabilities =
        model.capabilities ?? (await queryOllamaModelShowInfoCached(baseUrl, model)).capabilities;
      if (!isOllamaEmbeddingOnlyModel({ name: model.name, capabilities })) {
        return { models: available };
      }
    }
    throw new Error(
      "No Ollama chat models are available while this host is signed out. Run `ollama signin` or pull a local chat model on the configured Ollama host and retry.",
    );
  }
  return { models };
}

/** Checks existing host models without pulling or mutating state before reset. */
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
    // A catalog row alone does not prove a cloud model still exists.
    const showInfo = await queryOllamaModelShowInfo(baseUrl, requestedModel);
    if (typeof showInfo.contextWindow !== "number" && (showInfo.capabilities?.length ?? 0) === 0) {
      throw new Error(
        `Ollama model ${requestedModel} was not found at ${baseUrl}.\nAvailable models: ${
          availableModelNames.join(", ") || "(none)"
        }`,
      );
    }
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
    if (
      isOllamaEmbeddingOnlyModel({
        name: availableName,
        capabilities: inspectedModel.capabilities ?? listedModel?.capabilities,
      })
    ) {
      throw new Error(
        `Ollama model ${availableName} only supports embeddings. Choose a chat model instead.`,
      );
    }
  } else if (models.every(isOllamaEmbeddingOnlyModel)) {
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
    normalizeOllamaSetupBaseUrl(params.opts.customBaseUrl ?? "") ||
      resolveOllamaSetupDefaultBaseUrl(),
  );
  if (isHostedOllamaCloud(baseUrl)) {
    throw new Error(OLLAMA_HOSTED_BASE_URL_MESSAGE);
  }
  const { models: listedModels } = await fetchOllamaModels(baseUrl, {
    discoveryMode: "strict",
  }).catch((error: unknown) => {
    if (isTransientNetworkError(error)) {
      const host = URL.parse(baseUrl)?.origin ?? "the configured address";
      throw new Error(buildOllamaUnreachableLines(host).join("\n"), { cause: error });
    }
    throw new Error(formatOllamaInventoryFailure(baseUrl, error), { cause: error });
  });

  const explicitModel = normalizeOllamaModelName(params.opts.customModelId);
  const { models, requestedCloudAuth: cloudAuth } = await resolveNonInteractiveOllamaModels(
    baseUrl,
    explicitModel,
    listedModels,
  );
  if (cloudAuth?.status === "signed-out") {
    throw new Error(
      `Ollama cannot use ${explicitModel} while signed out. Run \`ollama signin\` on the configured Ollama host and retry.`,
    );
  }
  const { discoveredModelsByName } = await scanOllamaModelsForSetup({ baseUrl, models });
  const modelNames = models.map((model) => model.name);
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
  } else if (
    !availableDefaultModelId &&
    // The suggested name may refer to an installed but excluded Cloud alias.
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
    let fallbackModelId: string | undefined;
    for (const name of allModelNames) {
      const availableName = findAvailableOllamaModelName(name, availableModelNames);
      // Fallbacks beyond the initial scan must be inspected before becoming the chat default.
      if (
        availableName &&
        !isOllamaEmbeddingOnlyModel(await inspectAvailableModel(availableName))
      ) {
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

  if (isOllamaEmbeddingOnlyModel(await inspectAvailableModel(defaultModelId))) {
    throw new Error(
      `Ollama model ${defaultModelId} only supports embeddings. Choose a chat model instead.`,
    );
  }

  const config = applyOllamaProviderConfig(
    params.nextConfig,
    baseUrl,
    allModelNames,
    discoveredModelsByName,
  );
  params.runtime.log(`Default Ollama model: ${defaultModelId}`);
  return applyAgentDefaultModelPrimary(config, `ollama/${defaultModelId}`);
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
  // The config merge keys rows by exact ID, even when Ollama treats two tags as aliases.
  if (!params.modelIdsBeforeSetup || params.modelIdsBeforeSetup.includes(modelName)) {
    return;
  }
  if (row && (row.api ?? provider?.api) === "ollama" && !row.baseUrl) {
    const info = await queryOllamaModelShowInfo(baseUrl, modelName);
    if (info.capabilities?.includes("vision")) {
      row.input = ["text", "image"];
    }
  }
}
