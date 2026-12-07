import os from "node:os";
import path from "node:path";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import { resolveManagedResourceStateDir } from "openclaw/plugin-sdk/state-paths";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

export const LLAMA_CPP_PROVIDER_ID = "llama-cpp";
export const LLAMA_CPP_PROVIDER_LABEL = "llama.cpp";
export const LLAMA_CPP_LOCAL_AUTH_MARKER = "llama-cpp-local";
export const LLAMA_CPP_DEFAULT_PORT = 19_432;
const LLAMA_CPP_READY_TIMEOUT_MS = 30_000;
const LLAMA_CPP_IDLE_STOP_MS = 10 * 60_000;

export const DEFAULT_LLAMA_CPP_MODEL_ID = "gemma-4-e4b-it-q4_k_m";
export const DEFAULT_LLAMA_CPP_MODEL_URI =
  "hf:unsloth/gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q4_K_M.gguf";
export const DEFAULT_LLAMA_CPP_MODEL_REVISION = "bfc15c382204943c3a8fff0c750b94ae2364d7a3";
export const DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE =
  "hf_unsloth_gemma-4-E4B-it-GGUF_gemma-4-E4B-it-Q4_K_M.gguf";
export const DEFAULT_LLAMA_CPP_MODEL_SIZE_BYTES = 4_977_171_584;
export const DEFAULT_LLAMA_CPP_MODEL_SHA256 =
  "85a896a047553e842f25297ee5b031d64ff30147d9c4af17b1e4b394cd1fab87";
// The full OpenClaw agent system prompt alone is ~31K tokens, so 8K overflows on
// the first turn. 64K leaves real headroom for history and tool output; Gemma 4
// supports far more; the setup catalog budgets memory for this initial context.
export const DEFAULT_LLAMA_CPP_CONTEXT_SIZE = 65536;

export const DEFAULT_LLAMA_CPP_EMBEDDING_MODEL =
  "hf:ggml-org/embeddinggemma-2-GGUF/embeddinggemma-2-Q8_0.gguf";
export const DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_REVISION =
  "6ea3e3a309d12a4779cfda98b8c19800d2d5da71";
// Stable router slot, also used for custom GGUFs. Keep the shipped name so existing
// preset overrides survive model upgrades; the index identity uses the model URI.
export const DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID = "embeddinggemma-300m-qat-q8_0";
export const DEFAULT_LLAMA_CPP_EMBEDDING_CONTEXT_SIZE = 2048;
export const DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE = "hf_ggml-org_embeddinggemma-2-Q8_0.gguf";
export const DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SIZE_BYTES = 309_855_456;
export const DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SHA256 =
  "2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135";

// Explicitly selected 300M models retain their verified artifact and index identity.
// Never alias these vectors to EmbeddingGemma 2, despite the identical dimensions.
export const LEGACY_LLAMA_CPP_EMBEDDING_MODEL = {
  source: "hf:ggml-org/embeddinggemma-300m-qat-q8_0-GGUF/embeddinggemma-300m-qat-Q8_0.gguf",
  cacheFile: "hf_ggml-org_embeddinggemma-300m-qat-Q8_0.gguf",
  revision: "66f974f8cd48cc3b9c41c516b95508e75b4bee64",
  sizeBytes: 328_577_056,
  sha256: "6fa0c02a9c302be6f977521d399b4de3a46310a4f2621ee0063747881b673f67",
} as const;

export function resolveLlamaCppDataDir(): string {
  return path.join(resolveManagedResourceStateDir(), "tools", "llama.cpp");
}

export function resolveLlamaCppModelCacheDir(provider?: ModelProviderConfig): string {
  const configured = provider?.params?.modelCacheDir;
  return typeof configured === "string" && configured.trim()
    ? resolveHomePath(configured.trim())
    : path.join(resolveManagedResourceStateDir(), "models", "llama.cpp");
}

export function resolveLegacyLlamaCppModelCacheDir(): string {
  return path.join(os.homedir(), ".node-llama-cpp", "models");
}

export function resolveLlamaCppPresetPath(
  service: ModelProviderConfig["localService"],
): string | undefined {
  const args = service?.args ?? [];
  const inline = args.find((arg) => arg.startsWith("--models-preset="));
  return (
    inline?.slice("--models-preset=".length) ??
    args.find((_, index) => args[index - 1] === "--models-preset") ??
    service?.env?.LLAMA_ARG_MODELS_PRESET
  );
}

export function resolveLlamaCppEmbeddingModel(
  local: { modelPath?: string; modelCacheDir?: string } = {},
) {
  const source = normalizeOptionalString(local.modelPath) ?? DEFAULT_LLAMA_CPP_EMBEDDING_MODEL;
  const cacheDir = normalizeOptionalString(local.modelCacheDir) ?? resolveLlamaCppModelCacheDir();
  const resolvedPath = /^(?:hf:|https?:\/\/)/iu.test(source)
    ? undefined
    : path.resolve(cacheDir, source);
  const recipe = [
    {
      source: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
      cacheFile: DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE,
    },
    LEGACY_LLAMA_CPP_EMBEDDING_MODEL,
  ].find(
    (candidate) =>
      source === candidate.source ||
      resolvedPath === path.resolve(cacheDir, candidate.cacheFile) ||
      resolvedPath === path.resolve(resolveLegacyLlamaCppModelCacheDir(), candidate.cacheFile),
  );
  return {
    source,
    cacheDir,
    canonicalSource: recipe?.source ?? source,
    cacheFile: recipe?.cacheFile,
    isDefault: recipe?.source === DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
  };
}

export function resolveHomePath(value: string): string {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

/** Local files are opened in place. Remote sources are resolved by the artifact loader. */
export function resolveLocalLlamaCppModelPath(
  source: string,
  cacheDir: string,
): string | undefined {
  const expanded = resolveHomePath(source);
  if (/^(?:hf|huggingface|https):/iu.test(expanded)) {
    return undefined;
  }
  return path.isAbsolute(expanded) ? expanded : path.resolve(cacheDir, expanded);
}

export function resolveLlamaCppModelSource(model: {
  id: string;
  params?: Record<string, unknown>;
}): string {
  const configured = model.params?.modelPath;
  if (typeof configured === "string" && configured.trim()) {
    return resolveHomePath(configured.trim());
  }
  return model.id === DEFAULT_LLAMA_CPP_MODEL_ID
    ? DEFAULT_LLAMA_CPP_MODEL_URI
    : resolveHomePath(model.id);
}

export function resolveCachedLlamaCppModelPath(params: {
  model: Pick<ModelDefinitionConfig, "id" | "params">;
  provider?: ModelProviderConfig;
}): string | null {
  const source = resolveLlamaCppModelSource(params.model);
  const cacheDir = resolveLlamaCppModelCacheDir(params.provider);
  if (source === DEFAULT_LLAMA_CPP_MODEL_URI) {
    return path.join(cacheDir, DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE);
  }
  if (/^(?:hf:|https?:\/\/)/iu.test(source)) {
    return null;
  }
  return path.isAbsolute(source) ? source : path.resolve(cacheDir, source);
}

export function buildLlamaCppModel(
  model: Pick<ModelDefinitionConfig, "id" | "name"> & {
    source: string;
    reasoning?: boolean;
    maxTokens?: number;
  },
): ModelDefinitionConfig {
  return {
    id: model.id,
    name: model.name,
    api: "openai-completions",
    reasoning: model.reasoning ?? false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: DEFAULT_LLAMA_CPP_CONTEXT_SIZE,
    contextTokens: DEFAULT_LLAMA_CPP_CONTEXT_SIZE,
    maxTokens: model.maxTokens ?? 2048,
    params: {
      modelPath: model.source,
      contextSize: DEFAULT_LLAMA_CPP_CONTEXT_SIZE,
    },
    compat: {
      supportsTools: true,
      supportsUsageInStreaming: true,
      toolSchemaProfile: "llamacpp",
    },
  };
}

export function buildLlamaCppProviderConfig(
  params: {
    existing?: ModelProviderConfig;
    managed?: {
      baseUrl: string;
      command: string;
      args: string[];
      healthUrl: string;
    };
    modelInventory?: ModelDefinitionConfig[];
  } = {},
): ModelProviderConfig {
  const { existing, managed, modelInventory } = params;
  const defaultModel = buildLlamaCppModel({
    id: DEFAULT_LLAMA_CPP_MODEL_ID,
    name: "Gemma 4 E4B (Q4_K_M)",
    source: DEFAULT_LLAMA_CPP_MODEL_URI,
  });
  const configuredModels = existing?.models ?? [];
  const models =
    modelInventory ??
    (configuredModels.some((model) => model.id === defaultModel.id)
      ? configuredModels
      : [...configuredModels, defaultModel]);
  return {
    ...existing,
    baseUrl:
      managed?.baseUrl ?? existing?.baseUrl ?? `http://127.0.0.1:${LLAMA_CPP_DEFAULT_PORT}/v1`,
    api: "openai-completions",
    timeoutSeconds: existing?.timeoutSeconds ?? 600,
    ...(managed
      ? {
          localService: {
            ...existing?.localService,
            command: managed.command,
            args: managed.args,
            healthUrl: managed.healthUrl,
            readyTimeoutMs: existing?.localService?.readyTimeoutMs ?? LLAMA_CPP_READY_TIMEOUT_MS,
            idleStopMs: existing?.localService?.idleStopMs ?? LLAMA_CPP_IDLE_STOP_MS,
          },
        }
      : {}),
    // Every setup mode can move the managed router. Retain independent endpoints,
    // but move model rows that explicitly used the previous provider endpoint.
    models:
      managed && existing?.localService
        ? models.map((model) =>
            model.baseUrl === existing.baseUrl
              ? Object.assign({}, model, { baseUrl: managed.baseUrl })
              : model,
          )
        : models,
  };
}
