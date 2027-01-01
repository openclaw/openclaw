import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import {
  buildOpenAICompatibleLiveModels,
  createUpstreamProviderCatalog,
  listProviderCatalogSnapshotEntries,
  normalizeProjectedCatalogModelCompat,
  projectProviderCatalogSnapshotRows,
  toProjectedCatalogRuntimeModel,
  type ProviderCatalogSnapshot,
  type ProjectedUpstreamProviderCatalogModel as OpencodeZenModelDefinition,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { normalizeBaseUrl } from "openclaw/plugin-sdk/provider-http";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const PROVIDER_ID = "opencode";
const OPENCODE_ZEN_OPENAI_BASE_URL = "https://opencode.ai/zen/v1";
const OPENCODE_ZEN_ANTHROPIC_BASE_URL = "https://opencode.ai/zen";
const OPENCODE_ZEN_MODELS_ENDPOINT = "https://opencode.ai/zen/v1/models";
const OPENCODE_UPSTREAM_CATALOG_ENDPOINT = "https://models.opencode.ai/api.json";
const OPENCODE_ZEN_MODELS_TIMEOUT_MS = 5_000;
const OPENCODE_ZEN_MODELS_CACHE_TTL_MS = 60_000;

const OPENCODE_ZEN_MANIFEST_PROVIDER = manifest.modelCatalog.providers.opencode;
const OPENCODE_ZEN_SEED_CATALOG: ProviderCatalogSnapshot = new Map(
  OPENCODE_ZEN_MANIFEST_PROVIDER.models.map((row) => {
    // SAFETY: Bundled rows and inherited transport supply the complete runtime model shape.
    const model = normalizeProjectedCatalogModelCompat({
      ...row,
      provider: PROVIDER_ID,
      api: row.api ?? OPENCODE_ZEN_MANIFEST_PROVIDER.api,
      baseUrl: row.baseUrl ?? OPENCODE_ZEN_MANIFEST_PROVIDER.baseUrl,
    } as OpencodeZenModelDefinition);
    return [
      model.id,
      {
        model,
        ...("status" in row && row.status === "deprecated"
          ? { status: "deprecated" as const }
          : {}),
        ...("replacedBy" in row && typeof row.replacedBy === "string"
          ? { replacedBy: row.replacedBy }
          : {}),
      },
    ];
  }),
);
const OPENCODE_ZEN_PROVIDER_ROUTE = {
  api: "openai-completions",
  baseUrl: OPENCODE_ZEN_OPENAI_BASE_URL,
} as const;
const opencodeZenCatalog = createUpstreamProviderCatalog({
  providerId: PROVIDER_ID,
  seed: OPENCODE_ZEN_SEED_CATALOG,
  upstreamSeed: new Map(
    Array.from(OPENCODE_ZEN_SEED_CATALOG, ([id, { model }]) => [id, { model }]),
  ),
  providerConfig: OPENCODE_ZEN_PROVIDER_ROUTE,
  projectRows: (rows, snapshot) => [
    ...projectProviderCatalogSnapshotRows(rows, snapshot),
    ...buildOpenAICompatibleLiveModels(rows, { ...OPENCODE_ZEN_PROVIDER_ROUTE, models: [] })
      .filter((model) => !snapshot.has(model.id.toLowerCase()))
      .map((model): OpencodeZenModelDefinition => {
        const input: OpencodeZenModelDefinition["input"] = [
          "text",
          ...(model.input.includes("image") ? (["image"] as const) : []),
          ...(model.input.includes("audio") ? (["audio"] as const) : []),
        ];
        return Object.assign(model, OPENCODE_ZEN_PROVIDER_ROUTE, {
          provider: PROVIDER_ID,
          input,
        });
      }),
  ],
  metadataEndpoint: OPENCODE_UPSTREAM_CATALOG_ENDPOINT,
  modelsEndpoint: OPENCODE_ZEN_MODELS_ENDPOINT,
  anthropicBaseUrl: OPENCODE_ZEN_ANTHROPIC_BASE_URL,
  timeoutMs: (config) =>
    resolveTimeoutMs("plugin.opencode.model-discovery", OPENCODE_ZEN_MODELS_TIMEOUT_MS, config),
  ttlMs: OPENCODE_ZEN_MODELS_CACHE_TTL_MS,
  auditContext: "opencode-zen-model-discovery",
  starterModelAuditContext: "opencode-zen-onboarding-model-discovery",
  isStaticEntryActive: (entry) => entry?.status !== "deprecated",
  decorateModel: (model) =>
    model.id === "kimi-k3"
      ? {
          ...model,
          compat: {
            ...model.compat,
            supportedReasoningEfforts: OPENCODE_ZEN_SEED_CATALOG.get(model.id)?.model.compat
              ?.supportedReasoningEfforts,
          },
        }
      : model,
});

export async function prepareOpencodeZenModel(params: {
  modelId: string;
  config?: Pick<OpenClawConfig, "timeouts">;
}): Promise<ProviderRuntimeModel | undefined> {
  const snapshot = await opencodeZenCatalog.refreshMetadata({ config: params.config });
  return toProjectedCatalogRuntimeModel(snapshot?.get(params.modelId.trim().toLowerCase())?.model);
}

export const {
  buildStaticProvider: buildStaticOpencodeZenProviderConfig,
  buildLiveProvider: buildOpencodeZenLiveProviderConfig,
  resolveStarterModel: resolveOpencodeZenStarterModel,
} = opencodeZenCatalog;

export function listOpencodeZenModelCatalogEntries() {
  return listProviderCatalogSnapshotEntries(opencodeZenCatalog.getSnapshot());
}

export function resolveOpencodeZenModel(modelId: string): ProviderRuntimeModel | undefined {
  return toProjectedCatalogRuntimeModel(
    opencodeZenCatalog.getSnapshot().get(modelId.trim().toLowerCase())?.model,
  );
}

export function normalizeOpencodeZenBaseUrl(params: {
  api?: string | null;
  baseUrl?: string;
}): string | undefined {
  const normalized = normalizeBaseUrl(params.baseUrl);
  if (!normalized) {
    return undefined;
  }
  const isAnthropicRoute = params.api === "anthropic-messages";
  if (
    normalized === OPENCODE_ZEN_ANTHROPIC_BASE_URL ||
    normalized === OPENCODE_ZEN_OPENAI_BASE_URL
  ) {
    return isAnthropicRoute ? OPENCODE_ZEN_ANTHROPIC_BASE_URL : OPENCODE_ZEN_OPENAI_BASE_URL;
  }
  return undefined;
}
