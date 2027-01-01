import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildOpenAICompatibleLiveModels } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  buildManifestModelProviderConfig,
  readManifestProviderDefaultModelRef,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const STENCIL_CATALOG = manifest.modelCatalog.providers.stencil;

export const STENCIL_BASE_URL = STENCIL_CATALOG.baseUrl;
export const STENCIL_DEFAULT_MODEL_REF = readManifestProviderDefaultModelRef(manifest, "stencil")!;

// Stencil Cloud serves each vendor on its native wire: Claude on Anthropic
// Messages at the origin, GPT on OpenAI Responses, everything else on Chat
// Completions (the provider default).
const STENCIL_ANTHROPIC_BASE_URL = "https://cloud.stencil.so";
const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
// Feature flags `GET /v1/models` lists in `capabilities` (observed 2026-12-21).
const STENCIL_FEATURES = new Set([
  "streaming",
  "tools",
  "reasoning",
  "vision",
  "audio",
  "compaction",
]);

export function buildStencilProvider(): ModelProviderConfig {
  return buildManifestModelProviderConfig({ providerId: "stencil", catalog: STENCIL_CATALOG });
}

function readRoute(id: string): Pick<ModelDefinitionConfig, "api" | "baseUrl"> {
  if (id.startsWith("anthropic/")) {
    return { api: "anthropic-messages", baseUrl: STENCIL_ANTHROPIC_BASE_URL };
  }
  return id.startsWith("openai/") ? { api: "openai-responses" } : {};
}

function readListPrice(value: unknown): ModelDefinitionConfig["cost"] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const cost = { ...FREE };
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    const price = value[key];
    if (typeof price !== "number" || !Number.isFinite(price) || price < 0) {
      return undefined;
    }
    cost[key] = price;
  }
  return cost;
}

/**
 * Projects `GET /v1/models`. The account listing decides which models exist;
 * `available: false` rows are hidden. Shared admission keeps bundled metadata and
 * chat eligibility; Stencil adds each vendor's route and its live list price.
 */
function projectStencilModels(
  rows: readonly unknown[],
  fallback: ModelProviderConfig,
): ModelDefinitionConfig[] {
  const listed = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (isRecord(row) && typeof row.id === "string" && row.available !== false) {
      listed.set(row.id, row);
    }
  }
  const bundled = new Set(fallback.models.map((model) => model.id));
  const capabilitiesOf = (record: Record<string, unknown> | undefined): unknown[] =>
    Array.isArray(record?.capabilities) ? record.capabilities : [];
  // Stencil's `capabilities` mixes its feature flags with model kinds. Feature
  // flags such as `audio` are not kinds, so only the rest reach shared chat
  // classification. Agent turns need tool calls; an unlisted row without them
  // cannot serve OpenClaw.
  const models = buildOpenAICompatibleLiveModels(
    // Copy: listed rows belong to the shared listing cache.
    [...listed.values()].map((row) =>
      Object.assign({}, row, {
        capabilities: capabilitiesOf(row).filter(
          (capability) => typeof capability !== "string" || !STENCIL_FEATURES.has(capability),
        ),
      }),
    ),
    fallback,
    ({ id }) => capabilitiesOf(listed.get(id)).includes("tools"),
  ).map((model): ModelDefinitionConfig => {
    const row = listed.get(model.id);
    const capabilities = capabilitiesOf(row);
    const listPrice = readListPrice(row?.listPrice);
    if (!bundled.has(model.id)) {
      Object.assign(model, readRoute(model.id), {
        reasoning: capabilities.includes("reasoning"),
        input: capabilities.includes("vision") ? ["text", "image"] : ["text"],
      });
    }
    if (listPrice) {
      model.cost = listPrice;
    }
    return model;
  });
  // Lead with the default: connection checks and pickers start from the first row,
  // and Stencil lists models a new pass cannot use from an API key first.
  return models.toSorted(
    (a, b) =>
      Number(b.id === STENCIL_CATALOG.defaultModel) - Number(a.id === STENCIL_CATALOG.defaultModel),
  );
}

export function buildStencilModelDiscoveryOptions(config?: Pick<OpenClawConfig, "timeouts">) {
  return {
    timeoutMs: resolveTimeoutMs("plugin.stencil.model-discovery", 10_000, config),
    ttlMs: 60_000,
    projectRows: projectStencilModels,
  } as const;
}
