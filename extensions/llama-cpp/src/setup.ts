import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listAgentIds, resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import { safeStat } from "openclaw/plugin-sdk/path-existence-runtime";
import { mergeDeep } from "openclaw/plugin-sdk/plugin-config-runtime";
import type {
  ProviderAppGuidedSetupContext,
  ProviderAuthContext,
  ProviderAuthMethodNonInteractiveContext,
  ProviderAuthResult,
} from "openclaw/plugin-sdk/plugin-entry";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import { WizardCancelledError } from "openclaw/plugin-sdk/setup";
import { buildLlamaCppAuthProfileRemovalPatch } from "./auth-config.js";
import {
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SIZE_BYTES,
  DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE,
  DEFAULT_LLAMA_CPP_MODEL_URI,
  LLAMA_CPP_PROVIDER_ID,
  buildLlamaCppProviderConfig,
  resolveCachedLlamaCppModelPath,
  resolveLegacyLlamaCppModelCacheDir,
  resolveLlamaCppEmbeddingModel,
  resolveLlamaCppModelCacheDir,
  resolveLlamaCppModelSource,
  resolveLlamaCppPresetPath,
} from "./defaults.js";
import { cleanupLlamaCppSetupDownloads } from "./download-cleanup.js";
import {
  pinImplicitLlamaCppEmbeddingModel,
  preserveLlamaCppEmbeddingModel,
  usesLocalEmbeddings,
} from "./embedding-config.js";
import { detectLlamaCppHardware, formatLlamaCppMemory } from "./hardware.js";
import {
  findManagedLlamaServerAsset,
  resolveManagedLlamaServerPaths,
  selectLlamaServerAsset,
  type LlamaServerAsset,
} from "./llama-server-assets.js";
import {
  ensureLlamaServerInstalled,
  UnsupportedLlamaServerHostError,
} from "./llama-server-install.js";
import {
  assertCpuModelDevices,
  hasLlamaCppDraftOverride,
  hasManagedLlamaCppDraft,
  type ManagedLlamaChatModel,
} from "./llama-server-preset.js";
import {
  ensureLlamaCppModel,
  prepareManagedLlamaServer,
  resolveLlamaCppModelDownloadSize,
  type ManagedLlamaServer,
} from "./managed-server.js";
import { resolveLlamaCppMediaModels } from "./media-config.js";
import {
  findLlamaCppModelRecipe,
  recommendLlamaCppModel,
  resolveLlamaCppDiskBudget,
  resolveLlamaCppMemoryBudget,
  resolveLlamaCppDraftRecipe,
  resolveLlamaCppModelCandidates,
  type LlamaCppDraftRecipe,
} from "./model-catalog.js";
import { MissingLlamaServerLibraryError } from "./runtime-error.js";

const BYTES_PER_GB = 1_000_000_000;
const BYTES_PER_MB = 1_000_000;

type LlamaCppChatCandidate = {
  model: ModelDefinitionConfig;
  provider: ModelProviderConfig;
};

type LlamaCppSetupPlan =
  | {
      kind: "chat";
      candidate: LlamaCppChatCandidate;
      cachedPath?: string;
      draft?: {
        recipe: LlamaCppDraftRecipe;
        cachedPath?: string;
        enabled: boolean;
        asset: LlamaServerAsset;
        cost: string;
      };
    }
  | { kind: "embedding-only" };

type LlamaCppSetupContext = Pick<ProviderAuthContext, "config" | "signal"> & {
  prompter: Pick<ProviderAuthContext["prompter"], "confirm" | "select" | "note" | "progress">;
  embeddingOnly?: boolean;
};

function formatDownloadProgress(
  label: string,
  params: { downloadedSize: number; totalSize: number; bytesPerSecond: number },
): string {
  const downloadedSize = Math.max(0, params.downloadedSize);
  const totalSize = Math.max(1, params.totalSize);
  const percent = Math.min(100, Math.floor((downloadedSize / totalSize) * 100));
  const downloadedGb = (downloadedSize / BYTES_PER_GB).toFixed(1);
  const totalGb = (totalSize / BYTES_PER_GB).toFixed(1);
  const rateMb = Math.max(0, Math.round(params.bytesPerSecond / BYTES_PER_MB));
  return `Downloading ${label}… ${percent}% (${downloadedGb}/${totalGb} GB, ${rateMb} MB/s)`;
}

function describeEmbeddingDownload(isDefault: boolean): string {
  return isDefault
    ? "the local embedding model (about 0.3 GB)"
    : "your configured local embedding model";
}

async function configuredCandidates(
  config: ProviderAppGuidedSetupContext["config"],
): Promise<LlamaCppChatCandidate[]> {
  const provider = config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  if (!provider?.localService) {
    return [];
  }
  const mediaModels = resolveLlamaCppMediaModels(provider);
  const candidates = provider.models
    .filter((model) => model.id !== mediaModels?.ocr && model.id !== mediaModels?.vision)
    .map((model) => ({ model, provider }));
  if (candidates.length < 2) {
    return candidates;
  }
  const { resolveDefaultModelForAgent } = await import("openclaw/plugin-sdk/agent-runtime");
  const primary = resolveDefaultModelForAgent({
    cfg: config,
    allowManifestNormalization: false,
    allowPluginNormalization: false,
  });
  const primaryId = primary?.provider === LLAMA_CPP_PROVIDER_ID ? primary.model : undefined;
  return candidates.toSorted(
    (a, b) => Number(b.model.id === primaryId) - Number(a.model.id === primaryId),
  );
}

async function resolveCachedArtifact(source: string, cacheDir: string, signal?: AbortSignal) {
  return await ensureLlamaCppModel({ source, cacheDir, download: false, signal }).catch(() => {
    signal?.throwIfAborted();
    return undefined;
  });
}

async function resolveCachedCandidate(
  candidate: LlamaCppChatCandidate,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const source = resolveLlamaCppModelSource(candidate.model);
  const resolved = resolveCachedLlamaCppModelPath(candidate);
  if (resolved && (await safeStat(resolved))?.isFile()) {
    return resolved;
  }
  // A configured model can retain the default ID while selecting a different
  // artifact. Only the default source owns the legacy cache file.
  if (source === DEFAULT_LLAMA_CPP_MODEL_URI) {
    const legacy = path.join(
      resolveLegacyLlamaCppModelCacheDir(),
      DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE,
    );
    if ((await safeStat(legacy))?.isFile()) {
      return legacy;
    }
  }
  if (/^(?:hf|huggingface|https):/iu.test(source)) {
    return await resolveCachedArtifact(
      source,
      resolveLlamaCppModelCacheDir(candidate.provider),
      signal,
    );
  }
  return undefined;
}

function shouldEnableLocalMemory(config: ProviderAuthContext["config"]): boolean {
  return (
    !config.models?.providers?.[LLAMA_CPP_PROVIDER_ID]?.localService &&
    config.memory?.search === undefined &&
    Object.values(config.agents?.entries ?? {}).every((agent) => agent.memory?.search === undefined)
  );
}

function buildSetupResult(params: {
  config: ProviderAppGuidedSetupContext["config"];
  managed: ManagedLlamaServer;
  plan: LlamaCppSetupPlan["kind"];
  defaultModel?: string;
  model?: ModelDefinitionConfig;
  embeddingModel?: string;
}): ProviderAuthResult {
  const existing = params.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  const switchingFromExternal = Boolean(existing && !existing.localService);
  const compatible = preserveLlamaCppEmbeddingModel(params.config);
  const selected =
    params.plan === "chat" && params.embeddingModel && shouldEnableLocalMemory(params.config)
      ? { ...compatible, memory: { ...compatible.memory, search: { provider: "local" } } }
      : compatible;
  const explicit = params.embeddingModel
    ? pinImplicitLlamaCppEmbeddingModel(selected, params.embeddingModel, true)
    : selected;
  return {
    profiles: [],
    ...(params.defaultModel ? { defaultModel: params.defaultModel } : {}),
    configPatch: {
      ...buildLlamaCppAuthProfileRemovalPatch(params.config),
      ...(explicit.memory !== params.config.memory ? { memory: explicit.memory } : {}),
      ...(explicit.agents !== params.config.agents ? { agents: explicit.agents } : {}),
      models: {
        mode: params.config.models?.mode ?? "merge",
        providers: {
          [LLAMA_CPP_PROVIDER_ID]: buildLlamaCppProviderConfig({
            existing: switchingFromExternal ? undefined : existing,
            managed: params.managed,
            modelInventory:
              params.plan === "embedding-only"
                ? (existing?.models ?? [])
                : params.model
                  ? [
                      params.model,
                      ...(existing?.localService
                        ? existing.models.filter((model) => model.id !== params.model?.id)
                        : []),
                    ]
                  : existing?.models,
          }),
        },
      },
    },
  };
}

export async function detectLlamaCppSetup(ctx: ProviderAppGuidedSetupContext) {
  const existing = ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  const command = existing?.localService?.command;
  const presetPath = existing?.localService?.args?.find(
    (_, index, args) => args[index - 1] === "--models-preset",
  );
  if (
    !command ||
    !path.isAbsolute(command) ||
    !(await safeStat(command))?.isFile() ||
    !presetPath ||
    !(await safeStat(presetPath))?.isFile()
  ) {
    return null;
  }
  for (const candidate of await configuredCandidates(ctx.config)) {
    if (await resolveCachedCandidate(candidate, ctx.signal)) {
      return {
        modelRef: `${LLAMA_CPP_PROVIDER_ID}/${candidate.model.id}`,
        detail: "Managed llama.cpp server ready",
      };
    }
  }
  return null;
}

export async function prepareLlamaCppSetup(
  ctx: ProviderAppGuidedSetupContext & { modelRef: string },
): Promise<ProviderAuthResult | null> {
  const detected = await detectLlamaCppSetup(ctx);
  const existing = ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  if (detected?.modelRef !== ctx.modelRef || !existing?.localService?.command) {
    return null;
  }
  const baseUrl = existing.baseUrl?.replace(/\/+$/u, "") ?? "";
  const rootUrl = baseUrl.replace(/\/v1$/u, "");
  return buildSetupResult({
    config: ctx.config,
    plan: "chat",
    defaultModel: ctx.modelRef,
    managed: {
      command: existing.localService.command,
      baseUrl,
      healthUrl: existing.localService.healthUrl ?? `${rootUrl}/health`,
      args: existing.localService.args ?? [],
    },
  });
}

async function resolveEmbeddingOnlyPlan(
  ctx: LlamaCppSetupContext,
  candidates: LlamaCppChatCandidate[],
  localMemoryIntent: boolean,
): Promise<LlamaCppSetupPlan | undefined> {
  const existing = ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  if (localMemoryIntent && existing && (!existing.localService || candidates.length > 0)) {
    await ctx.prompter.note(
      "Embedding-only setup cannot replace an existing llama.cpp server or configured llama.cpp chat routes. Move those routes to another provider, remove any existing server config, then retry llama.cpp setup.",
      "Setup skipped",
    );
    return undefined;
  }

  return localMemoryIntent ? { kind: "embedding-only" } : undefined;
}

export async function runLlamaCppSetup(input: LlamaCppSetupContext): Promise<ProviderAuthResult> {
  const sourceConfig = input.config;
  const ctx = { ...input, config: preserveLlamaCppEmbeddingModel(sourceConfig) };
  const existing = ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  const managedExisting = existing?.localService ? existing : undefined;
  const mediaModels = resolveLlamaCppMediaModels(managedExisting);
  const cacheDir = resolveLlamaCppModelCacheDir(managedExisting);
  const defaults = ctx.config.memory?.search;
  const models = listAgentIds(ctx.config).flatMap((agentId) => {
    const override = resolveAgentConfig(ctx.config, agentId)?.memory?.search;
    if (
      !(override?.enabled ?? defaults?.enabled ?? true) ||
      !usesLocalEmbeddings(override, defaults)
    ) {
      return [];
    }
    return [
      resolveLlamaCppEmbeddingModel({
        modelPath: override?.local?.modelPath ?? defaults?.local?.modelPath,
        modelCacheDir: cacheDir,
      }),
    ];
  });
  const embeddingModel = models[0] ?? resolveLlamaCppEmbeddingModel({ modelCacheDir: cacheDir });
  const localMemoryIntent = models.length > 0;
  const activationQuestion = shouldEnableLocalMemory(sourceConfig)
    ? "then use this chat model and enable local memory search?"
    : "then use this model?";
  if (models.some((candidate) => candidate.source !== embeddingModel.source)) {
    await ctx.prompter.note(
      "Configured agents resolve to different local embedding models. Set memory.search.local.modelPath and any per-agent overrides to the same value, then retry llama.cpp setup.",
      "Setup skipped",
    );
    throw new WizardCancelledError("llama.cpp setup cancelled");
  }
  await cleanupLlamaCppSetupDownloads(cacheDir, ctx.signal);
  const hardware = await detectLlamaCppHardware({ cacheDir, signal: ctx.signal });
  let asset: LlamaServerAsset;
  let runtimeNote: string | undefined;
  try {
    asset = selectLlamaServerAsset(hardware.platform, hardware.arch, hardware.accelerator);
  } catch (error) {
    if (hardware.accelerator.kind !== "cuda") {
      throw error;
    }
    asset = selectLlamaServerAsset(hardware.platform, hardware.arch, { kind: "cpu" });
    runtimeNote = error instanceof Error ? error.message : String(error);
  }
  const command = managedExisting?.localService?.command;
  const previous = command
    ? findManagedLlamaServerAsset(command, hardware.platform, hardware.arch)
    : undefined;
  const env = managedExisting?.localService?.env;
  const gpuLayers = env?.LLAMA_ARG_N_GPU_LAYERS ?? process.env.LLAMA_ARG_N_GPU_LAYERS;
  const offloadLimits = [
    (env?.LLAMA_ARG_DEVICE ?? process.env.LLAMA_ARG_DEVICE) === "none" &&
      "LLAMA_ARG_DEVICE=none keeps workers on CPU unless overridden.",
    Number.parseInt(gpuLayers ?? "", 10) === 0 &&
      "LLAMA_ARG_N_GPU_LAYERS=0 prevents GPU layer offload unless overridden.",
  ].filter(Boolean);
  if (ctx.embeddingOnly && previous?.backend === "vulkan") {
    asset = previous;
  } else if (!ctx.embeddingOnly && !mediaModels && asset.backend === "cpu") {
    if (hardware.hasAmdRenderNode) {
      const useVulkan = await ctx.prompter.confirm({
        message: offloadLimits.length
          ? `${offloadLimits.join(" ")} Keep ${offloadLimits.length === 1 ? "this setting" : "these settings"} and select the Vulkan runtime anyway?`
          : "Use the verified Vulkan runtime for llama.cpp on this AMD GPU instead of CPU? Requires a working Vulkan driver.",
        initialValue: previous?.backend === "vulkan",
      });
      if (useVulkan) {
        asset = selectLlamaServerAsset(hardware.platform, hardware.arch, { kind: "vulkan" });
      }
    } else if (previous?.backend === "vulkan") {
      const useCpu = await ctx.prompter.confirm({
        message: "The previous AMD Vulkan device is unavailable. Switch llama.cpp to CPU?",
        initialValue: false,
      });
      if (!useCpu) {
        throw new WizardCancelledError("llama.cpp setup cancelled");
      }
    }
  }
  const backendName = {
    cpu: "the CPU",
    metal: "Apple Metal",
    cuda: "NVIDIA CUDA",
    vulkan: offloadLimits.length ? "the AMD Vulkan runtime with GPU offload limits" : "AMD Vulkan",
  }[asset.backend];
  const candidates = await configuredCandidates(ctx.config);
  async function chatPlan(
    candidate: LlamaCppChatCandidate,
    cachedPath?: string,
  ): Promise<Extract<LlamaCppSetupPlan, { kind: "chat" }>> {
    const plan: Extract<LlamaCppSetupPlan, { kind: "chat" }> = {
      kind: "chat",
      candidate,
      cachedPath,
    };
    const target = findLlamaCppModelRecipe(resolveLlamaCppModelSource(candidate.model));
    if (!target?.draft) {
      return plan;
    }
    const activePresetPath =
      resolveLlamaCppPresetPath(managedExisting?.localService) ??
      (mediaModels ? resolveManagedLlamaServerPaths(asset).presetPath : undefined);
    const activePreset = activePresetPath
      ? await fs
          .readFile(
            path.resolve(managedExisting?.localService?.cwd ?? process.cwd(), activePresetPath),
            { encoding: "utf8", signal: ctx.signal },
          )
          .catch(() => undefined)
      : undefined;
    const enabled = hasManagedLlamaCppDraft(activePreset, candidate.model.id);
    let speedUpAsset: LlamaServerAsset | undefined;
    try {
      speedUpAsset =
        hardware.accelerator.kind === "cuda"
          ? selectLlamaServerAsset(hardware.platform, hardware.arch, {
              ...hardware.accelerator,
              speedUp: true,
            })
          : undefined;
    } catch {}
    const draft = speedUpAsset && resolveLlamaCppDraftRecipe(candidate.model, hardware);
    if (!speedUpAsset || !draft) {
      if (enabled) {
        await ctx.prompter.note(
          `This computer no longer meets the needs of the speed-up model, so ${candidate.model.name} will run without it.`,
          "Local model speed-up unavailable",
        );
      }
      return plan;
    }
    if (
      hasLlamaCppDraftOverride(activePreset, candidate.model.id, {
        args: mediaModels ? managedExisting?.localService?.args : undefined,
        env: { ...process.env, ...managedExisting?.localService?.env },
      })
    ) {
      return plan;
    }
    const draftPath = await resolveCachedArtifact(draft.source, cacheDir, ctx.signal);
    const runtimeCached =
      (await safeStat(resolveManagedLlamaServerPaths(speedUpAsset).command))?.isFile() === true;
    if (!enabled) {
      const embeddingPath = await resolveCachedArtifact(
        embeddingModel.source,
        cacheDir,
        ctx.signal,
      );
      const disk = resolveLlamaCppDiskBudget(hardware, speedUpAsset.backend, runtimeCached);
      const requiredDisk =
        (cachedPath ? 0 : target.sizeBytes) +
        (draftPath ? 0 : draft.artifact.expectedSize) +
        (embeddingPath ? 0 : DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SIZE_BYTES);
      if (
        resolveLlamaCppMemoryBudget(hardware, speedUpAsset.backend) <
          target.memoryBytes + draft.memoryBytes ||
        disk.kind !== "available" ||
        disk.modelDiskBudget < requiredDisk
      ) {
        return plan;
      }
    }
    const downloadBytes =
      (draftPath ? 0 : draft.artifact.expectedSize) +
      (runtimeCached
        ? 0
        : [speedUpAsset, ...(speedUpAsset.dependencies ?? [])].reduce(
            (total, file) =>
              total + (file.archive === "vc-redist" ? file.size : (file.sizeBytes ?? 0)),
            0,
          ));
    const memory = `uses up to ${formatLlamaCppMemory(target.memoryBytes + draft.memoryBytes)} graphics card memory`;
    plan.draft = {
      recipe: draft,
      cachedPath: draftPath,
      enabled,
      asset: speedUpAsset,
      cost: downloadBytes
        ? `${(downloadBytes / BYTES_PER_GB).toFixed(2)} GB download, ${memory}`
        : `already downloaded, ${memory}`,
    };
    return plan;
  }
  async function resolveSetupPlan(): Promise<LlamaCppSetupPlan | undefined> {
    const embeddingModelIsDefault = embeddingModel.isDefault;
    if (ctx.embeddingOnly) {
      return await resolveEmbeddingOnlyPlan(ctx, candidates, localMemoryIntent);
    }
    let candidate = candidates[0];
    const configuredPath = candidate
      ? await resolveCachedCandidate(candidate, ctx.signal)
      : undefined;
    if (candidate && configuredPath) {
      const plan = await chatPlan(candidate, configuredPath);
      if (
        runtimeNote &&
        !(await ctx.prompter.confirm({
          message: `${runtimeNote}\nUse cached ${candidate.model.name} on Gateway host ${os.hostname()} with the verified CPU runtime?`,
          initialValue: false,
        }))
      ) {
        return undefined;
      }
      return plan;
    }

    const planExisting = ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
    const provider = planExisting?.localService ? planExisting : buildLlamaCppProviderConfig();
    const planCacheDir = resolveLlamaCppModelCacheDir(provider);
    if (candidate) {
      const source = resolveLlamaCppModelSource(candidate.model);
      let size: number | undefined;
      try {
        if (path.isAbsolute(source) || !/^[a-z][a-z\d+.-]*:/iu.test(source)) {
          const cachedPath = await ensureLlamaCppModel({
            source,
            cacheDir: planCacheDir,
            download: false,
            signal: ctx.signal,
          });
          return await chatPlan(candidate, cachedPath);
        }
        size = await resolveLlamaCppModelDownloadSize(source, planCacheDir, ctx.signal);
      } catch (error) {
        ctx.signal?.throwIfAborted();
        await ctx.prompter.note(
          `Cannot use configured model ${candidate.model.name}: ${error instanceof Error ? error.message : String(error)} Check params.modelPath and retry llama.cpp setup.`,
          "Setup skipped",
        );
        return undefined;
      }
      const plan = await chatPlan(candidate);
      const consent = await ctx.prompter.confirm({
        message: `${runtimeNote ? `${runtimeNote}\n` : ""}Download ${candidate.model.name} (${size ? `${(size / BYTES_PER_GB).toFixed(1)} GB` : "size unknown"}), ${describeEmbeddingDownload(embeddingModelIsDefault)}, and the verified ${asset.backend.toUpperCase()} runtime on Gateway host ${os.hostname()}, ${activationQuestion}`,
        initialValue: false,
      });
      return consent ? plan : undefined;
    }
    const cachedModels = new Map<string, string>();
    for (const recipe of resolveLlamaCppModelCandidates(hardware, asset.backend).recipes) {
      const cached = await resolveCachedArtifact(
        resolveLlamaCppModelSource(recipe.model),
        planCacheDir,
        ctx.signal,
      );
      if (cached) {
        cachedModels.set(recipe.model.id, cached);
        break;
      }
    }
    const cachedEmbedding =
      embeddingModelIsDefault &&
      Boolean(
        await resolveCachedArtifact(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL, planCacheDir, ctx.signal),
      );
    const recommendation = recommendLlamaCppModel(hardware, asset.backend, {
      modelIds: new Set(cachedModels.keys()),
      embedding: cachedEmbedding,
      runtime: (await safeStat(resolveManagedLlamaServerPaths(asset).command))?.isFile() === true,
    });
    if (recommendation.kind === "recommended") {
      const { recipe } = recommendation;
      const cachedPath = cachedModels.get(recipe.model.id);
      candidate = { model: recipe.model, provider };
      const plan = await chatPlan(candidate, cachedPath);
      const recommendationSummary = [
        `Runs on Gateway host ${os.hostname()} (${hardware.platform}/${hardware.arch}), using ${backendName}.`,
        `${formatLlamaCppMemory(hardware.totalMemoryBytes)} RAM; ${formatLlamaCppMemory(hardware.availableDiskBytes ?? 0)} free disk.`,
        !hardware.sharedDisk
          ? `${formatLlamaCppMemory(hardware.availableRuntimeDiskBytes ?? 0)} free on the runtime volume.`
          : undefined,
        runtimeNote,
        recommendation.reason,
        !embeddingModelIsDefault
          ? "This estimate includes the default embedding model; your configured embedding model may need more memory and disk space."
          : undefined,
        "OpenClaw will check a real tool call before making this your default model.",
      ]
        .filter(Boolean)
        .join("\n");
      const consent = await ctx.prompter.confirm({
        message: `${recommendationSummary}\n\n${
          cachedPath
            ? `Use cached ${recipe.model.name}, download any missing embedding and ${asset.backend.toUpperCase()} runtime files, ${activationQuestion}`
            : `Download ${recipe.model.name} (${(recipe.sizeBytes / BYTES_PER_GB).toFixed(1)} GB), ${describeEmbeddingDownload(embeddingModelIsDefault)}, and the verified ${asset.backend.toUpperCase()} runtime, ${activationQuestion}`
        }`,
        initialValue: false,
      });
      if (consent) {
        return plan;
      }
    } else if (!localMemoryIntent) {
      await ctx.prompter.note(recommendation.reason, "Setup skipped");
      return undefined;
    }

    const embeddingPlan = await resolveEmbeddingOnlyPlan(ctx, candidates, localMemoryIntent);
    if (embeddingPlan) {
      const consent = await ctx.prompter.confirm({
        message: `${runtimeNote ? `${runtimeNote} ` : ""}Install a verified ${asset.backend.toUpperCase()} llama.cpp server on Gateway host ${os.hostname()} and download only ${describeEmbeddingDownload(embeddingModelIsDefault)}? Your chat model will stay unchanged.`,
        initialValue: false,
      });
      if (consent) {
        return embeddingPlan;
      }
    }

    await ctx.prompter.note("Local model setup skipped.", "Setup skipped");
    return undefined;
  }
  const plan = await resolveSetupPlan();
  if (!plan) {
    if (ctx.embeddingOnly) {
      return { profiles: [] };
    }
    throw new WizardCancelledError("llama.cpp setup cancelled");
  }
  if (plan.kind === "chat" && plan.draft) {
    const on = plan.draft.enabled;
    const keep = { value: on ? "on" : "off", label: on ? "Keep it on" : "Leave it off" };
    const change = { value: on ? "off" : "on", label: on ? "Turn it off" : "Turn it on" };
    plan.draft.enabled =
      (await ctx.prompter.select({
        message: `The speed-up model is ${on ? "on" : "off"}. With it, ${plan.candidate.model.name} replies faster and runs on the NVIDIA graphics card instead of the CPU (${plan.draft.cost}).`,
        options: [keep, change],
        initialValue: keep.value,
      })) === "on";
  }

  const progress = ctx.prompter.progress(
    `${ctx.embeddingOnly && runtimeNote ? `${runtimeNote}\n` : ""}Preparing managed llama.cpp server…`,
  );
  try {
    const installRuntime = (runtime: LlamaServerAsset, label = "llama.cpp runtime") =>
      ensureLlamaServerInstalled({
        asset: runtime,
        localService: managedExisting?.localService,
        signal: ctx.signal,
        onProgress: (status) => progress.update(formatDownloadProgress(label, status)),
      });
    let draftPath: string | undefined;
    if (plan.kind === "chat" && plan.draft?.enabled) {
      try {
        await installRuntime(plan.draft.asset, "llama.cpp graphics card runtime");
        draftPath =
          plan.draft.cachedPath ??
          (await ensureLlamaCppModel({
            source: plan.draft.recipe.source,
            cacheDir,
            download: true,
            signal: ctx.signal,
            onProgress: (status) =>
              progress.update(formatDownloadProgress("matching speed-up model", status)),
          }));
        asset = plan.draft.asset;
      } catch (error) {
        ctx.signal?.throwIfAborted();
        await installRuntime(asset);
        await ctx.prompter.note(
          `Could not prepare the speed-up model: ${error instanceof Error ? error.message : String(error)} ${plan.candidate.model.name} runs without it on the CPU.`,
          "Local model speed-up unavailable",
        );
      }
    } else {
      await installRuntime(asset);
    }
    if (asset.backend === "cpu") {
      assertCpuModelDevices(
        managedExisting,
        mediaModels ? managedExisting?.localService?.args : undefined,
      );
    }
    let chatModel: ManagedLlamaChatModel;
    if (plan.kind === "chat") {
      const chatModelPath =
        plan.cachedPath ??
        (await ensureLlamaCppModel({
          source: resolveLlamaCppModelSource(plan.candidate.model),
          cacheDir,
          download: true,
          signal: ctx.signal,
          onProgress: (status) =>
            progress.update(formatDownloadProgress(plan.candidate.model.name, status)),
        }));
      const configuredContext = plan.candidate.model.params?.contextSize;
      chatModel = {
        mode: "configure",
        id: plan.candidate.model.id,
        path: chatModelPath,
        contextSize:
          typeof configuredContext === "number" && configuredContext > 0
            ? Math.floor(configuredContext)
            : plan.candidate.model.contextTokens,
        maxTokens: plan.candidate.model.maxTokens,
        ...(draftPath && plan.draft
          ? { draft: { recipe: plan.draft.recipe, path: draftPath } }
          : {}),
      };
    } else {
      chatModel = { mode: mediaModels ? "preserve" : "remove" };
    }
    const embeddingModelLabel = embeddingModel.isDefault
      ? "EmbeddingGemma 2"
      : "configured embedding model";
    const embeddingModelPath = await ensureLlamaCppModel({
      source: embeddingModel.source,
      cacheDir,
      download: true,
      signal: ctx.signal,
      onProgress: (status) => progress.update(formatDownloadProgress(embeddingModelLabel, status)),
    });
    const managed = await prepareManagedLlamaServer({
      chatModel,
      configuredChatModelIds: mediaModels
        ? managedExisting?.models.map((model) => model.id)
        : plan.kind === "chat"
          ? plan.candidate.provider.models.map((model) => model.id)
          : [],
      localService: managedExisting?.localService,
      ...(mediaModels ? { mediaModels: [], modelsMax: 1 } : {}),
      embeddingModelPath,
      asset,
      isolated: true,
      signal: ctx.signal,
      onProgress: (status) => progress.update(formatDownloadProgress("llama.cpp runtime", status)),
    });
    ctx.signal?.throwIfAborted();
    progress.stop("Managed llama.cpp server prepared");
    return buildSetupResult({
      config: sourceConfig,
      managed,
      plan: plan.kind,
      embeddingModel: embeddingModel.source,
      ...(plan.kind === "chat"
        ? {
            defaultModel: `${LLAMA_CPP_PROVIDER_ID}/${plan.candidate.model.id}`,
            model: plan.candidate.model,
          }
        : {}),
    });
  } catch (error) {
    progress.stop("llama.cpp setup failed");
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      error instanceof UnsupportedLlamaServerHostError
        ? `Managed llama.cpp setup is unavailable on this host. ${detail}`
        : error instanceof MissingLlamaServerLibraryError
          ? `Managed llama.cpp setup failed. ${detail}`
          : `Managed llama.cpp setup failed. Run openclaw doctor, fix the reported runtime or model issue, then retry. ${detail}`,
      { cause: error },
    );
  }
}

export async function configureLlamaCppNonInteractive(
  ctx: ProviderAuthMethodNonInteractiveContext,
) {
  if (ctx.opts.llamaCppEmbeddingOnly !== true) {
    throw new Error(
      "Non-interactive managed llama.cpp setup is embedding-only and requires --llama-cpp-embedding-only to consent to downloading the embedding model and verified server runtime. For chat models, try interactive managed setup with openclaw onboard or connect to your own llama-server with --auth-choice llama-cpp-existing-server.",
    );
  }
  const result = await runLlamaCppSetup({
    config: ctx.config,
    embeddingOnly: true,
    prompter: {
      async confirm() {
        throw new Error("Non-interactive embedding-only setup cannot prompt.");
      },
      async select() {
        throw new Error("Non-interactive embedding-only setup cannot prompt.");
      },
      async note(message) {
        throw new Error(message);
      },
      progress(label) {
        ctx.runtime.log(label);
        return { update: ctx.runtime.log, stop: ctx.runtime.log };
      },
    },
  });
  if (!result.configPatch) {
    throw new Error(
      'Set memory.search.provider to "local" (globally or for an enabled agent), then retry embedding-only setup.',
    );
  }
  const config = mergeDeep(ctx.config, result.configPatch, {
    undefinedValues: "replace",
  });
  // SAFETY: both inputs are typed config values; replace preserves auth patch deletion markers.
  return config as ProviderAuthMethodNonInteractiveContext["config"];
}
