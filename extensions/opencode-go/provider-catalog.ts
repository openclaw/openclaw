import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import {
  buildOpenAICompatibleLiveModels,
  createUpstreamProviderCatalog,
  listProviderCatalogSnapshotEntries,
  projectProviderCatalogSnapshotRows,
  type ProviderCatalogSnapshot,
  type ProjectedUpstreamProviderCatalogModel as OpencodeGoModelDefinition,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { normalizeBaseUrl } from "openclaw/plugin-sdk/provider-http";
import { normalizeModelCompat } from "openclaw/plugin-sdk/provider-model-shared";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { isOpencodeGoKimiNoReasoningModelId } from "./provider-policy-api.js";

const PROVIDER_ID = "opencode-go";

const OPENCODE_GO_OPENAI_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
const OPENCODE_GO_ANTHROPIC_BASE_URL = "https://opencode.ai/inference/go/anthropic";
const OPENCODE_GO_GOOGLE_BASE_URL = "https://opencode.ai/inference/go/google/v1beta";
const OPENCODE_GO_MODELS_ENDPOINT = "https://opencode.ai/inference/go/v1/models";
const OPENCODE_UPSTREAM_CATALOG_ENDPOINT = "https://models.opencode.ai/api.json";
const OPENCODE_GO_MODELS_TIMEOUT_MS = 5_000;
const OPENCODE_GO_MODELS_CACHE_TTL_MS = 60_000;
const ENDPOINT_INPUT_SYMBOL = Symbol.for("openclaw.internal.endpoint-input.v1");

function toOpencodeGoRuntimeModel(
  model: OpencodeGoModelDefinition | undefined,
): ProviderRuntimeModel | undefined {
  if (!model) {
    return undefined;
  }
  const runtime: ProviderRuntimeModel = {
    ...model,
    input: model.input.filter(
      (entry): entry is "text" | "image" => entry === "text" || entry === "image",
    ),
  };
  return Object.assign(runtime, {
    [ENDPOINT_INPUT_SYMBOL]: {
      api: model.api,
      baseUrl: model.baseUrl,
      modalities: model.input,
    },
  });
}

const OPENCODE_GO_MANIFEST_PROVIDER = manifest.modelCatalog.providers[PROVIDER_ID];
const OPENCODE_GO_SEED_CATALOG: ProviderCatalogSnapshot = new Map(
  OPENCODE_GO_MANIFEST_PROVIDER.models.map((row) => {
    const hydrated = {
      ...row,
      provider: PROVIDER_ID,
      api: "api" in row ? row.api : OPENCODE_GO_MANIFEST_PROVIDER.api,
      baseUrl: "baseUrl" in row ? row.baseUrl : OPENCODE_GO_MANIFEST_PROVIDER.baseUrl,
    } as OpencodeGoModelDefinition;
    const normalized = normalizeModelCompat({
      ...hydrated,
      input: hydrated.input.filter(
        (entry): entry is "text" | "image" => entry === "text" || entry === "image",
      ),
    });
    const model: OpencodeGoModelDefinition = {
      ...hydrated,
      baseUrl: normalized.baseUrl,
      ...(normalized.compat !== undefined ? { compat: normalized.compat } : {}),
    };
    return [
      model.id.toLowerCase(),
      {
        model,
        ...("status" in row && (row.status === "deprecated" || row.status === "preview")
          ? { status: row.status }
          : {}),
      },
    ];
  }),
);
const OPENCODE_GO_PROVIDER_ROUTE = {
  api: "openai-completions",
  baseUrl: OPENCODE_GO_OPENAI_BASE_URL,
} as const;

function projectOpencodeGoListedRows(
  rows: readonly unknown[],
  snapshot: ProviderCatalogSnapshot,
): OpencodeGoModelDefinition[] {
  const unknown = buildOpenAICompatibleLiveModels(rows, {
    ...OPENCODE_GO_PROVIDER_ROUTE,
    models: [],
  })
    .filter((model) => !snapshot.has(model.id.toLowerCase()))
    .map((model): OpencodeGoModelDefinition => {
      const input: OpencodeGoModelDefinition["input"] = [
        "text",
        ...(model.input.includes("image") ? (["image"] as const) : []),
        ...(model.input.includes("audio") ? (["audio"] as const) : []),
      ];
      const base = Object.assign({}, model, OPENCODE_GO_PROVIDER_ROUTE, {
        provider: PROVIDER_ID,
      });
      const normalized = normalizeModelCompat(
        Object.assign({}, base, {
          input: input.filter(
            (kind): kind is "text" | "image" => kind === "text" || kind === "image",
          ),
        }),
      );
      return Object.assign(base, {
        input,
        baseUrl: normalized.baseUrl,
        ...(normalized.compat !== undefined ? { compat: normalized.compat } : {}),
      });
    });
  return [...projectProviderCatalogSnapshotRows(rows, snapshot), ...unknown];
}
const opencodeGoCatalog = createUpstreamProviderCatalog({
  providerId: PROVIDER_ID,
  seed: OPENCODE_GO_SEED_CATALOG,
  providerConfig: OPENCODE_GO_PROVIDER_ROUTE,
  projectRows: projectOpencodeGoListedRows,
  metadataEndpoint: OPENCODE_UPSTREAM_CATALOG_ENDPOINT,
  modelsEndpoint: OPENCODE_GO_MODELS_ENDPOINT,
  anthropicBaseUrl: OPENCODE_GO_ANTHROPIC_BASE_URL,
  timeoutMs: OPENCODE_GO_MODELS_TIMEOUT_MS,
  ttlMs: OPENCODE_GO_MODELS_CACHE_TTL_MS,
  auditContext: "opencode-go-model-discovery",
  starterModelAuditContext: "opencode-go-onboarding-model-discovery",
  isStaticEntryActive: (entry) => !entry?.status,
  decorateModel: (model) => ({
    ...model,
    baseUrl:
      normalizeOpencodeGoBaseUrl({ api: model.api, baseUrl: model.baseUrl }) ?? model.baseUrl,
    ...(model.api === "anthropic-messages" && model.id.startsWith("qwen")
      ? { compat: { ...model.compat, thinkingFormat: "qwen" } }
      : {}),
  }),
});

export const {
  buildStaticProvider: buildStaticOpencodeGoProviderConfig,
  buildLiveProvider: buildOpencodeGoLiveProviderConfig,
  resolveStarterModel: resolveOpencodeGoStarterModel,
} = opencodeGoCatalog;

export function listOpencodeGoModelCatalogEntries(): ModelCatalogEntry[] {
  return listProviderCatalogSnapshotEntries(opencodeGoCatalog.getSnapshot());
}

export function resolveOpencodeGoModel(modelId: string): ProviderRuntimeModel | undefined {
  return toOpencodeGoRuntimeModel(
    OPENCODE_GO_SEED_CATALOG.get(modelId.trim().toLowerCase())?.model,
  );
}

export function normalizeOpencodeGoResolvedModel(
  model: ProviderRuntimeModel,
): ProviderRuntimeModel | undefined {
  if (!isOpencodeGoKimiNoReasoningModelId(model.id)) {
    return undefined;
  }
  const compat = model.compat;
  if (!model.reasoning && !compat?.supportsReasoningEffort) {
    return undefined;
  }
  return {
    ...model,
    reasoning: false,
    compat: {
      ...compat,
      supportsReasoningEffort: false,
    },
  };
}

export function normalizeOpencodeGoBaseUrl(params: {
  api?: string | null;
  baseUrl?: string;
}): string | undefined {
  const normalized = normalizeBaseUrl(params.baseUrl);
  if (!normalized) {
    return undefined;
  }
  const legacyRoot =
    normalized === "https://opencode.ai/go" || normalized === "https://opencode.ai/zen/go";
  const legacyVersioned =
    normalized === "https://opencode.ai/go/v1" || normalized === "https://opencode.ai/zen/go/v1";
  if (
    !legacyRoot &&
    !legacyVersioned &&
    !manifest.providerEndpoints.some(({ baseUrls }) => baseUrls.includes(normalized))
  ) {
    return undefined;
  }
  if (params.api === "anthropic-messages" || (!params.api && legacyRoot)) {
    return OPENCODE_GO_ANTHROPIC_BASE_URL;
  }
  if (params.api === "google-generative-ai") {
    return OPENCODE_GO_GOOGLE_BASE_URL;
  }
  if (
    params.api === "openai-completions" ||
    params.api === "openai-responses" ||
    (!params.api && legacyVersioned)
  ) {
    return OPENCODE_GO_OPENAI_BASE_URL;
  }
  return normalized;
}
