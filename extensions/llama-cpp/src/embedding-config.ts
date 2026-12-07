import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  LEGACY_LLAMA_CPP_EMBEDDING_MODEL,
  resolveHomePath,
  resolveLlamaCppEmbeddingModel,
  resolveLlamaCppPresetPath,
} from "./defaults.js";

type MemorySearch = NonNullable<NonNullable<OpenClawConfig["memory"]>["search"]>;

function usesLocalEmbeddings(search?: MemorySearch, defaults?: MemorySearch): boolean {
  const provider = normalizeOptionalLowercaseString(search?.provider ?? defaults?.provider);
  return (
    provider === "local" ||
    (provider !== "none" &&
      normalizeOptionalLowercaseString(search?.fallback ?? defaults?.fallback) === "local")
  );
}

function sharedModelSource(model: ReturnType<typeof resolveLlamaCppEmbeddingModel>): string {
  // The model URI, its managed cache filename and an absolute path can select the same GGUF.
  const source = model.cacheFile ?? model.source;
  return /^(?:hf|huggingface|https?):/iu.test(source)
    ? source
    : path.resolve(model.cacheDir, resolveHomePath(source));
}

export async function resolveSharedLlamaCppEmbeddingModel(
  config: OpenClawConfig,
  cacheDir: string,
  requestedModel?: string,
) {
  const { listAgentIds, resolveAgentConfig } =
    await import("openclaw/plugin-sdk/agent-scope-runtime");
  const defaults = config.memory?.search;
  let model = requestedModel
    ? resolveLlamaCppEmbeddingModel({ modelPath: requestedModel, modelCacheDir: cacheDir })
    : undefined;
  for (const agentId of listAgentIds(config)) {
    const override = resolveAgentConfig(config, agentId)?.memory?.search;
    if (
      !(override?.enabled ?? defaults?.enabled ?? true) ||
      !usesLocalEmbeddings(override, defaults)
    ) {
      continue;
    }
    const candidate = resolveLlamaCppEmbeddingModel({
      modelPath: override?.local?.modelPath ?? defaults?.local?.modelPath,
      modelCacheDir: cacheDir,
    });
    if (model && sharedModelSource(candidate) !== sharedModelSource(model)) {
      return {
        error:
          "These agents use different local embedding models for memory search. Choose the same model for each agent that shares llama.cpp. Learn more at https://docs.openclaw.ai/plugins/llama-cpp#requests-and-local-embeddings",
      };
    }
    model ??= candidate;
  }
  return { model };
}

export function preserveLlamaCppEmbeddingModel(cfg: OpenClawConfig): OpenClawConfig {
  // New setup saves its selection. An existing preset service without one used
  // the legacy default; direct-model services must identify their actual model.
  return resolveLlamaCppPresetPath(cfg.models?.providers?.["llama-cpp"]?.localService)
    ? pinImplicitLlamaCppEmbeddingModel(cfg, LEGACY_LLAMA_CPP_EMBEDDING_MODEL.source)
    : cfg;
}

/** Publish the implicit selection once; runtime continues to read ordinary modelPath. */
export function pinImplicitLlamaCppEmbeddingModel(
  cfg: OpenClawConfig,
  modelPath: string,
  initializeDefault = false,
): OpenClawConfig {
  const defaults = cfg.memory?.search;
  let next = cfg;
  if ((initializeDefault || usesLocalEmbeddings(defaults)) && !defaults?.local?.modelPath?.trim()) {
    next = {
      ...next,
      memory: {
        ...cfg.memory,
        search: {
          ...defaults,
          local: { ...defaults?.local, modelPath },
        },
      },
    };
  }
  for (const [id, agent] of Object.entries(cfg.agents?.entries ?? {})) {
    const search = agent.memory?.search;
    // Resolve against the original defaults. An authored blank suppresses an
    // inherited explicit path and must not silently adopt that parent's model.
    const selected = search?.local?.modelPath ?? defaults?.local?.modelPath;
    if (!usesLocalEmbeddings(search, defaults) || selected?.trim()) {
      continue;
    }
    if (search?.local?.modelPath === undefined && next.memory?.search?.local?.modelPath?.trim()) {
      continue;
    }
    next = {
      ...next,
      agents: {
        ...next.agents,
        entries: {
          ...next.agents?.entries,
          [id]: {
            ...agent,
            memory: {
              ...agent.memory,
              search: {
                ...search,
                local: { ...search?.local, modelPath },
              },
            },
          },
        },
      },
    };
  }
  return next;
}
