import { lookup as dnsLookup } from "node:dns/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  fetchLiveProviderModelRows,
  getCachedLiveProviderModelRows,
  readLiveModelCatalogStringField,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  buildManifestModelProviderConfig,
  getCachedLiveCatalogValue,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  type LookupFn,
  ssrfPolicyFromHttpBaseUrlAllowedHostname,
} from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asOptionalObjectRecord,
  asSafeIntegerInRange,
  isRecord,
  normalizeBoundedOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export const NVIDIA_DEFAULT_MODEL_ID = "nvidia/nemotron-3-ultra-550b-a55b";
const NVIDIA_MODELS_URL = "https://integrate.api.nvidia.com/v1/models";
const NVIDIA_FEATURED_MODELS_URL =
  "https://assets.ngc.nvidia.com/products/api-catalog/featured-models.json";

const FEATURED_MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FEATURED_MODEL_FETCH_TIMEOUT_MS = 10_000;
const FEATURED_MODEL_MAX_ROWS = 32;
const FEATURED_MODEL_MAX_ID_LENGTH = 200;
const FEATURED_MODEL_MAX_NAME_LENGTH = 200;
const FEATURED_MODEL_MAX_CONTEXT_WINDOW = 10_000_000;
const FEATURED_MODEL_MAX_OUTPUT_TOKENS = 1_000_000;
const INVALID_FEATURED_MODEL_ID_CHARS = new RegExp(String.raw`[\u0000-\u0020\u007f]`);
const INVALID_FEATURED_MODEL_NAME_CHARS = new RegExp(String.raw`[\u0000-\u001f\u007f]`);
const FEATURED_MODEL_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
} as const;
export const NVIDIA_ULTRA_DEFAULT_PARAMS = {
  chat_template_kwargs: {
    enable_thinking: false,
    force_nonempty_content: true,
  },
} as const;

const lookupNvidiaFeaturedModelHostname: LookupFn = async (hostname, options) =>
  await dnsLookup(hostname, { ...options, family: 4 });

export function buildNvidiaProvider(): ModelProviderConfig {
  const provider = buildManifestModelProviderConfig({
    providerId: "nvidia",
    catalog: manifest.modelCatalog.providers.nvidia,
  });
  for (const model of provider.models) {
    if (model.id === NVIDIA_DEFAULT_MODEL_ID) {
      model.params = {
        ...model.params,
        chat_template_kwargs: {
          ...NVIDIA_ULTRA_DEFAULT_PARAMS.chat_template_kwargs,
          ...(isRecord(model.params?.chat_template_kwargs)
            ? model.params.chat_template_kwargs
            : {}),
        },
      };
    }
  }
  return {
    ...provider,
    apiKey: "NVIDIA_API_KEY",
  };
}

export async function buildLiveNvidiaProvider(
  config?: Pick<OpenClawConfig, "timeouts">,
): Promise<ModelProviderConfig> {
  const provider = buildNvidiaProvider();
  const [inventory, featured] = await Promise.allSettled([
    getCachedLiveCatalogValue({
      keyParts: ["nvidia", "model-ids", NVIDIA_MODELS_URL],
      load: async (signal) => {
        const rows = await fetchLiveProviderModelRows({
          providerId: "nvidia",
          endpoint: NVIDIA_MODELS_URL,
          requireHttps: true,
          signal,
          readRows: (payload) => {
            if (!isRecord(payload) || !Array.isArray(payload.data)) {
              throw new Error("NVIDIA model inventory must contain data[]");
            }
            return payload.data;
          },
        });
        return rows.map((row) => {
          const id = readLiveModelCatalogStringField(row, "id");
          if (!id) {
            throw new Error("NVIDIA model inventory contains a row without an id");
          }
          return id;
        });
      },
    }),
    getNvidiaFeaturedModels(config),
  ]);
  if (inventory.status === "rejected") {
    throw inventory.reason;
  }
  if (inventory.value.length === 0) {
    return { ...provider, models: [] };
  }
  if (featured.status === "rejected") {
    throw featured.reason;
  }
  const available = new Set(inventory.value);
  const known = new Map(provider.models.map((model) => [model.id, model]));
  const ranked = new Map(
    featured.value.map((model) => {
      const bundled = known.get(model.id);
      return [
        model.id,
        bundled
          ? {
              ...bundled,
              name: model.name,
              contextWindow: model.contextWindow,
              maxTokens: model.maxTokens,
            }
          : model,
      ];
    }),
  );
  for (const [id, model] of known) {
    if (!ranked.has(id)) {
      ranked.set(id, model);
    }
  }
  return {
    ...provider,
    models: [...ranked.values()].filter((model) => available.has(model.id)),
  };
}

async function getNvidiaFeaturedModels(config?: Pick<OpenClawConfig, "timeouts">) {
  let remainingRows = FEATURED_MODEL_MAX_ROWS;
  const rows = await getCachedLiveProviderModelRows({
    providerId: "nvidia",
    endpoint: NVIDIA_FEATURED_MODELS_URL,
    cacheKeyParts: ["nvidia", "featured-models", NVIDIA_FEATURED_MODELS_URL],
    ttlMs: FEATURED_MODEL_CACHE_TTL_MS,
    timeoutMs: resolveTimeoutMs(
      "plugin.nvidia.featured-model-discovery",
      FEATURED_MODEL_FETCH_TIMEOUT_MS,
      config,
    ),
    requireHttps: true,
    policy: ssrfPolicyFromHttpBaseUrlAllowedHostname(NVIDIA_FEATURED_MODELS_URL),
    lookupFn: lookupNvidiaFeaturedModelHostname,
    auditContext: "nvidia-featured-model-catalog",
    readRows: (payload) => {
      if (!isRecord(payload) || !Array.isArray(payload["featured-models"])) {
        throw new Error("NVIDIA featured catalog must contain featured-models[]");
      }
      const page = payload["featured-models"].slice(0, remainingRows);
      remainingRows -= page.length;
      return page.map(readNvidiaFeaturedMetadata).filter((model) => model !== null);
    },
    shouldCacheRows: (candidateRows) => {
      if (remainingRows < FEATURED_MODEL_MAX_ROWS && candidateRows.length === 0) {
        throw new Error("NVIDIA featured catalog contains no usable model metadata");
      }
      return true;
    },
  });
  return rows.map(buildNvidiaFeaturedModel);
}

function readNvidiaFeaturedMetadata(row: unknown) {
  const entry = asOptionalObjectRecord(row);
  const id = normalizeBoundedOptionalString(entry?.model, FEATURED_MODEL_MAX_ID_LENGTH);
  const name = normalizeBoundedOptionalString(
    entry?.["model-name"],
    FEATURED_MODEL_MAX_NAME_LENGTH,
  );
  const contextWindow = asSafeIntegerInRange(entry?.context, {
    min: 1,
    max: FEATURED_MODEL_MAX_CONTEXT_WINDOW,
  });
  const maxTokens = asSafeIntegerInRange(entry?.["max-output"], {
    min: 1,
    max: FEATURED_MODEL_MAX_OUTPUT_TOKENS,
  });
  if (
    !id ||
    !name ||
    !contextWindow ||
    !maxTokens ||
    INVALID_FEATURED_MODEL_ID_CHARS.test(id) ||
    INVALID_FEATURED_MODEL_NAME_CHARS.test(name)
  ) {
    return null;
  }
  return { id, name, contextWindow, maxTokens };
}

function buildNvidiaFeaturedModel(row: unknown): ModelDefinitionConfig {
  const { id, name, contextWindow, maxTokens } = asOptionalObjectRecord(row) ?? {};
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    typeof contextWindow !== "number" ||
    typeof maxTokens !== "number"
  ) {
    throw new Error("NVIDIA featured catalog has invalid cached metadata");
  }
  return {
    id: id.includes("/") ? id : `nvidia/${id}`,
    name,
    reasoning: false,
    input: ["text"],
    contextWindow,
    maxTokens,
    cost: { ...FEATURED_MODEL_COST },
    compat: {
      requiresStringContent: true,
    },
  };
}
