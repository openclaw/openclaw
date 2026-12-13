import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  canonicalModelFamily,
  canonicalModelKey,
  compareModelRecency,
} from "@openclaw/model-catalog-core";
import { normalizeModelCatalog } from "@openclaw/model-catalog-core/model-catalog-normalize";
import {
  MODEL_PRICING_SOURCES,
  MODELS_DEV_CATALOG_URL,
  normalizeModelPricingCatalog,
  normalizeModelPricingProvider,
  normalizeOpenRouterModelPricing,
  normalizeUpstreamModelPricing,
  type ModelPricingProvider,
  type ModelPricingSource,
} from "@openclaw/model-catalog-core/model-catalog-pricing";
import { normalizeModelCatalogProviderId } from "@openclaw/model-catalog-core/model-catalog-refs";
import { ModelInferenceCapabilitiesSchema } from "@openclaw/model-catalog-core/model-inference-capabilities";
import { parseStrictFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ModelCatalogModel } from "../packages/model-catalog-core/src/model-catalog-types.js";
import type {
  RemoteModelCatalogBundle,
  RemoteModelCatalogBundleV2,
  RemoteModelCatalogBundleV3,
  RemoteModelCatalogPricing,
  RemoteModelCatalogPricingV2,
} from "../packages/model-catalog-core/src/remote-catalog-bundle.js";
import { projectModelProfileDefaultValue } from "../src/plugins/provider-manifest-defaults-values.js";
import { PROVIDER_MANIFEST_MODEL_DEFAULTS } from "../src/plugins/provider-manifest-defaults.generated.js";
import type { ProfileDefaultSource } from "../src/plugins/provider-manifest-defaults.types.js";
import { readObjectPath } from "../src/shared/dot-path.js";
import { sortJsonValueKeys } from "./lib/canonical-json.mjs";
import { catalogRowCount, catalogSchemaVersion } from "./lib/catalog-compare-released-gate.mts";
import { importToolingTypeScript } from "./lib/import-tooling-typescript.mts";
import { publishModelCatalogPair } from "./lib/publish-model-catalog-files.mts";
import { resolveRepoRoot } from "./lib/repo-root.mjs";

type ModelCatalogManifestInput = {
  pluginId: string;
  manifestPath: string;
  manifest: {
    id?: string;
    providerCatalogEntry?: string;
    providers?: string[];
    modelCatalog?: {
      providers?: Record<string, unknown>;
      installedThinking?: unknown;
      modelsDev?: Record<string, unknown>;
      suppressions?: Array<{ provider?: string; model?: string; when?: unknown }>;
    };
    modelPricing?: { providers?: Record<string, unknown> };
    providerAuthChoices?: Array<{ provider?: unknown; onboardingScopes?: unknown }>;
  };
};

type PublishedModelPricing = RemoteModelCatalogPricing;
type PublishedModelCatalogBundle = RemoteModelCatalogBundle;
type PricingPolicies = Map<string, ModelPricingProvider>;
type PricingCatalog = Map<string, PublishedModelPricing>;
type PricingSource = (typeof MODEL_PRICING_SOURCES)[number];
type LoadedPricingSource = PricingSource & {
  catalog: PricingCatalog;
  aliases: string[][];
};
type BundleValidator = (bundle: unknown) => PublishedModelCatalogBundle;
type ModelsDevModel = Record<string, unknown> & {
  id: string;
  modalities: { input: unknown[]; output: unknown[] };
  limit: Record<string, unknown>;
};
type ModelCatalogHydrationCounts = { added: number; filled: number; skipped: number };
type ModelCatalogHydrationResult = Record<string, ModelCatalogHydrationCounts>;
type ModelCatalogSourceLoader = (url: string, label: string) => Promise<unknown>;
type PricingSelection = Pick<RemoteModelCatalogPricingV2, "status" | "source">;
type SourcedPricing = {
  source: string;
  pricing: PublishedModelPricing;
  passthroughOnly?: true;
  /** Later sources' rates, for providers whose policy excludes the winning source. */
  alternatives?: SourcedPricing[];
};
/** Standalone v2 prices: one upstream table plus provider-owned prices for uncatalogued models. */
type StandalonePricing = {
  upstream: Map<string, SourcedPricing>;
  provider: Map<string, SourcedPricing>;
};
const MODEL_CATALOG_MIN_VERSION = "2026.7.0";
const MODEL_CATALOG_MIN_MODELS = 200;

const SCRIPT_LABEL = "publish-model-catalog";
const PRICING_FETCH_TIMEOUT_MS = 60_000;
const MAX_PRICING_CATALOG_BYTES = 5 * 1024 * 1024;
const MODELS_DEV_CONDITIONS_URL = "https://models.opencode.ai/experimental/v2.0/api.json";
// models.dev serves every provider's metadata in one document (5.1 MiB in October 2026).
const MAX_MODELS_DEV_CATALOG_BYTES = 32 * 1024 * 1024;
const CLIENT_BUNDLE_LIMIT_BYTES = 4 * 1024 * 1024;
// About two weeks of row growth ahead of the cap at the late-2026 rate (~60 rows/week,
// ~3 KiB per v1 row), and well above the steady v2/v3 size (~45%).
const CLIENT_BUNDLE_WARNING_RATIO = 0.9;
// Above the largest drop over 400 scheduled publishes (3.9%), below the share of each of
// the four largest providers (6-24% of rows). Smaller providers are caught by name.
const MAX_SHRINK_RATIO = 0.05;
const RECOMMENDED_MODELS_FILE = "scripts/lib/recommended-models.json";
const MAX_RECOMMENDED_MODELS = 200;
// Catalog rows carry no release dates, so recency falls back to version order.
const NO_RELEASE_DATES: ReadonlyMap<string, number> = new Map();
const defaultRootDir = resolveRepoRoot(import.meta.url);
const NATIVE_CATALOG_PARSER_EXPORTS = {
  cerebras: "parseCerebrasPricingCatalog",
  chutes: "parseChutesPricingCatalog",
  deepinfra: "parseDeepInfraPricingCatalog",
  venice: "parseVenicePricingCatalog",
} satisfies Record<
  Exclude<Extract<PricingSource, { authoritative: true }>["id"], "openCode">,
  string
>;

function requireOptionValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1]?.trim();
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function parsePublishModelCatalogArgs(args: string[]) {
  let dryRun = false;
  let pricing = false;
  let out: string | undefined;
  let outV2: string | undefined;
  let outV3: string | undefined;
  let skipOversizedV1 = false;
  let allowShrink = false;
  const previous: { v1?: string; v2?: string; v3?: string } = {};
  const previousFlags = {
    "--previous": "v1",
    "--previous-v2": "v2",
    "--previous-v3": "v3",
  } as const;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--skip-oversized-v1") {
      skipOversizedV1 = true;
      continue;
    }
    if (arg === "--allow-shrink") {
      allowShrink = true;
      continue;
    }
    if (arg && Object.hasOwn(previousFlags, arg)) {
      previous[previousFlags[arg as keyof typeof previousFlags]] = requireOptionValue(
        args,
        index,
        arg,
      );
      index += 1;
      continue;
    }
    if (arg === "--pricing") {
      pricing = true;
      continue;
    }
    if (arg === "--out") {
      out = requireOptionValue(args, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--out-v2") {
      outV2 = requireOptionValue(args, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--out-v3") {
      outV3 = requireOptionValue(args, index, arg);
      index += 1;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  if (!dryRun && !out) {
    throw new Error("provide --out <file> or --dry-run");
  }
  return {
    dryRun,
    pricing,
    skipOversizedV1,
    allowShrink,
    previous,
    ...(out ? { out } : {}),
    ...(outV2 ? { outV2 } : {}),
    ...(outV3 ? { outV3 } : {}),
  };
}

export function readModelCatalogManifests(
  options: { rootDir?: string } = {},
): ModelCatalogManifestInput[] {
  const rootDir = options.rootDir ?? defaultRootDir;
  const extensionsDir = path.join(rootDir, "extensions");
  return fs
    .readdirSync(extensionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      pluginId: entry.name,
      manifestPath: path.join(extensionsDir, entry.name, "openclaw.plugin.json"),
    }))
    .filter((entry) => fs.existsSync(entry.manifestPath))
    .map((entry) => ({
      pluginId: entry.pluginId,
      manifestPath: entry.manifestPath,
      manifest: JSON.parse(fs.readFileSync(entry.manifestPath, "utf8")),
    }))
    .toSorted((left, right) => left.pluginId.localeCompare(right.pluginId));
}

async function loadClientBundleValidator(version: 1 | 2 | 3 = 1) {
  const modulePath = path.join(
    defaultRootDir,
    "packages/model-catalog-core/src/remote-catalog-bundle.ts",
  );
  const module = await importToolingTypeScript(pathToFileURL(modulePath).href, import.meta.url);
  const name =
    version === 1 ? "parseRemoteModelCatalogBundle" : `parseRemoteModelCatalogBundleV${version}`;
  const parse = module[name];
  const sanitize = module.sanitizeRemoteModelCatalogBundle;
  if (typeof parse !== "function" || typeof sanitize !== "function") {
    throw new Error("remote catalog bundle validator export is unavailable");
  }
  return (bundle: unknown) => sanitize(parse(bundle));
}

/** Field paths Zod stripped while parsing `input`; strict publishing refuses them. */
function strippedKeys(input: unknown, parsed: unknown, at: string): string[] {
  if (Array.isArray(input)) {
    return Array.isArray(parsed)
      ? input.flatMap((value, index) => strippedKeys(value, parsed[index], `${at}[${index}]`))
      : [];
  }
  if (!isRecord(input) || !isRecord(parsed)) {
    return [];
  }
  return Object.entries(input).flatMap(([key, value]) =>
    Object.hasOwn(parsed, key)
      ? strippedKeys(value, parsed[key], `${at}.${key}`)
      : value === undefined
        ? []
        : [`${at}.${key}`],
  );
}

/**
 * Providers a manifest offers only on non-chat surfaces, with those surfaces. Auth
 * choices default to text inference; a provider whose every choice names other scopes
 * (image or music generation) serves no chat route.
 */
function nonChatProviders(manifest: ModelCatalogManifestInput["manifest"]): Map<string, string[]> {
  const scopes = new Map<string, Set<string>>();
  for (const choice of manifest.providerAuthChoices ?? []) {
    if (typeof choice?.provider !== "string") {
      continue;
    }
    const declared = Array.isArray(choice.onboardingScopes)
      ? choice.onboardingScopes.filter((scope): scope is string => typeof scope === "string")
      : [];
    const providerScopes = scopes.get(choice.provider) ?? new Set<string>();
    for (const scope of declared.length > 0 ? declared : ["text-inference"]) {
      providerScopes.add(scope);
    }
    scopes.set(choice.provider, providerScopes);
  }
  return new Map(
    [...scopes]
      .filter(([, providerScopes]) => !providerScopes.has("text-inference"))
      .map(([provider, providerScopes]) => [provider, [...providerScopes]]),
  );
}

export async function assembleModelCatalogBundle(options: {
  manifests: ModelCatalogManifestInput[];
  generatedAt: number;
  sourceCommit: string;
  minVersion?: string;
  validateBundle?: BundleValidator;
}): Promise<PublishedModelCatalogBundle> {
  const providers: Record<string, unknown> = {};
  for (const entry of options.manifests) {
    const declaredProviders = entry.manifest?.modelCatalog?.providers;
    if (!isRecord(declaredProviders)) {
      continue;
    }
    const nonChat = nonChatProviders(entry.manifest);
    for (const [providerId, provider] of Object.entries(declaredProviders)) {
      if (Object.hasOwn(providers, providerId)) {
        throw new Error(`provider ${providerId} is declared by more than one plugin manifest`);
      }
      // Every released and current reader treats a row without `inference` as chat.
      const surfaces = nonChat.get(providerId);
      const chatRow =
        surfaces && isRecord(provider) && Array.isArray(provider.models)
          ? provider.models.find(
              (model: unknown) =>
                !isRecord(model) || !isRecord(model.inference) || model.inference.chat !== false,
            )
          : undefined;
      if (surfaces && chatRow !== undefined) {
        const id = isRecord(chatRow) ? String(chatRow.id) : "(invalid row)";
        throw new Error(
          `${entry.pluginId}: provider ${providerId} is offered only for ${surfaces.join(", ")}; model ${providerId}/${id} must declare inference.chat: false`,
        );
      }
      if (isRecord(provider)) {
        // Credential ownership belongs to the installed manifest, never a downloaded catalog.
        // Manifests shipped since 2026.9.7 may still carry the retired authoring field.
        // Families stay installed-manifest facts too; hosts keep the bundled row's family.
        // Routed per-vendor utility defaults are resolved only from installed manifests.
        const {
          authScope: _authScope,
          recommendedModels: _retired,
          family: _family,
          defaultUtilityModels: _routedUtilityDefaults,
          ...v1Provider
        } = provider;
        providers[providerId] = Array.isArray(v1Provider.models)
          ? {
              ...v1Provider,
              models: v1Provider.models.map((model: unknown) => {
                if (!isRecord(model)) {
                  return model;
                }
                const { family: _modelFamily, ...hosted } = model;
                return hosted;
              }),
            }
          : v1Provider;
      } else {
        providers[providerId] = provider;
      }
    }
  }

  // Runtime-discovered providers can intentionally have no static catalog rows.
  for (const [providerId, provider] of Object.entries(providers)) {
    if (isRecord(provider) && Array.isArray(provider.models) && provider.models.length === 0) {
      delete providers[providerId];
    }
  }
  const bundle = {
    schemaVersion: 1,
    generatedAt: options.generatedAt,
    minVersion: options.minVersion ?? MODEL_CATALOG_MIN_VERSION,
    sourceCommit: options.sourceCommit,
    providers,
  };
  const validateBundle: BundleValidator =
    options.validateBundle ?? (await loadClientBundleValidator());
  const validated = validateBundle(bundle);
  // The assembly is canonical source data, not a wire projection. Preserve validated
  // task declarations so the v1/v2 projections can drop rows that are not chat models.
  for (const [id, provider] of Object.entries(validated.providers)) {
    const source = providers[id];
    if (!isRecord(source) || !Array.isArray(source.models)) {
      continue;
    }
    const declarations = new Map(
      source.models.flatMap((model) =>
        isRecord(model) && typeof model.id === "string" && model.inference !== undefined
          ? [[model.id.trim(), parseInferenceDeclaration(id, model.id, model.inference)] as const]
          : [],
      ),
    );
    for (const model of provider.models) {
      const inference = declarations.get(model.id);
      if (inference) {
        model.inference = inference;
      }
    }
  }
  assertModelCatalogCompleteness(validated);
  // Validate raw authoring first. Published values share the runtime projection,
  // but only the admitted runtime producer can attach profile ownership.
  const defaults: readonly ProfileDefaultSource[] = PROVIDER_MANIFEST_MODEL_DEFAULTS;
  for (const { manifest } of options.manifests) {
    for (const providerId of Object.keys(manifest.modelCatalog?.providers ?? {})) {
      const provider = validated.providers[providerId];
      if (provider) {
        provider.models = provider.models.map((model) => {
          // Match the runtime producer's first association for the same target.
          const source = defaults.find(
            (entry) =>
              entry.pluginId === manifest.id &&
              entry.providerCatalogEntry === manifest.providerCatalogEntry &&
              entry.provider === providerId &&
              entry.model === model.id,
          );
          return source
            ? projectModelProfileDefaultValue(model, source.defaultThinkingLevel)
            : model;
        });
      }
    }
  }
  // A hosted profile can reach readers whose installed transport ignores its effort.
  // Leave the profile unowned and mask generic effort choices. A plugin that owns
  // the profile restores its whole map in mergeRemoteModelWithTrustedTransport.
  for (const { manifest, manifestPath } of options.manifests) {
    const installedThinking = manifest.modelCatalog?.installedThinking;
    if (installedThinking === undefined) {
      continue;
    }
    if (!isRecord(installedThinking)) {
      throw new Error(
        "Invalid installedThinking declaration in " + manifestPath + ": expected an object",
      );
    }
    for (const [providerId, ids] of Object.entries(installedThinking)) {
      if (
        !Object.hasOwn(manifest.modelCatalog?.providers ?? {}, providerId) ||
        !Array.isArray(ids)
      ) {
        throw new Error(`Invalid installedThinking provider: ${providerId}`);
      }
      for (const id of ids) {
        const model = validated.providers[providerId]?.models.find((row) => row.id === id);
        if (!model?.compat?.defaultThinkingLevel || !model.thinkingLevelMap) {
          throw new Error(`Missing installed thinking profile for ${providerId}/${id}`);
        }
        const {
          defaultThinkingLevel: _default,
          thinkingLevels: _levels,
          thinkingRequired: _required,
          adaptiveThinking: _adaptive,
          thinkingLevelLabels: _labels,
          supportedReasoningEfforts: _efforts,
          reasoningEffortMap: _map,
          supportsReasoningEffort: _supports,
          ...compat
        } = model.compat;
        if (Object.keys(compat).length) {
          model.compat = compat;
        } else {
          delete model.compat;
        }
        model.thinkingLevelMap = {
          minimal: null,
          low: null,
          medium: null,
          high: null,
          xhigh: null,
          max: null,
        };
      }
    }
  }
  return validated;
}

/**
 * Readers drop inference fields they do not know, so a typo here would publish as a
 * missing capability. Like row, provider and pricing fields, unknown keys fail publish.
 */
function parseInferenceDeclaration(provider: string, modelId: string, inference: unknown) {
  const parsed = ModelInferenceCapabilitiesSchema.parse(inference);
  const unknown = strippedKeys(inference, parsed, "inference");
  if (unknown.length > 0) {
    throw new Error(`model ${provider}/${modelId.trim()}: unknown field ${unknown.join(", ")}`);
  }
  return parsed;
}

function assertModelCatalogCompleteness(bundle: PublishedModelCatalogBundle) {
  if (!Object.hasOwn(bundle.providers, "anthropic") || !Object.hasOwn(bundle.providers, "openai")) {
    throw new Error("catalog must include anthropic and openai providers");
  }
  const summary = summarizeModelCatalogBundle(bundle);
  if (summary.models < MODEL_CATALOG_MIN_MODELS) {
    throw new Error(
      `catalog model count ${summary.models} is below required floor ${MODEL_CATALOG_MIN_MODELS}`,
    );
  }
  return summary;
}

export function summarizeModelCatalogBundle(bundle: PublishedModelCatalogBundle) {
  const providerRows = Object.values(bundle.providers);
  return {
    providers: providerRows.length,
    models: providerRows.reduce((total, provider) => total + provider.models.length, 0),
    costModels: providerRows.reduce(
      (total, provider) => total + provider.models.filter((model) => model.cost).length,
      0,
    ),
    pricingEntries: Object.keys(bundle.pricing ?? {}).length,
  };
}

function toPricePerMillion(value: number | undefined): number {
  return value === undefined || value < 0 ? 0 : value * 1_000_000;
}

function parseLiteLLMTieredPricing(
  value: unknown,
): PublishedModelPricing["tieredPricing"] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const tiers: NonNullable<PublishedModelPricing["tieredPricing"]> = [];
  for (const raw of value) {
    if (!isRecord(raw) || !Array.isArray(raw.range)) {
      continue;
    }
    const input = parseStrictFiniteNumber(raw.input_cost_per_token);
    const output = parseStrictFiniteNumber(raw.output_cost_per_token);
    const start = parseStrictFiniteNumber(raw.range[0]);
    if (
      input === undefined ||
      output === undefined ||
      start === undefined ||
      input < 0 ||
      output < 0
    ) {
      continue;
    }
    const rawEnd = raw.range.length >= 2 ? parseStrictFiniteNumber(raw.range[1]) : undefined;
    const range: [number] | [number, number] =
      rawEnd === undefined || rawEnd <= start ? [start] : [start, rawEnd];
    tiers.push({
      input: toPricePerMillion(input),
      output: toPricePerMillion(output),
      cacheRead: toPricePerMillion(parseStrictFiniteNumber(raw.cache_read_input_token_cost)),
      cacheWrite: toPricePerMillion(parseStrictFiniteNumber(raw.cache_creation_input_token_cost)),
      range,
    });
  }
  return tiers.length > 0
    ? tiers.toSorted((left, right) => left.range[0] - right.range[0])
    : undefined;
}

function parseLiteLLMPricing(value: unknown): PublishedModelPricing | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const input = parseStrictFiniteNumber(value.input_cost_per_token);
  const output = parseStrictFiniteNumber(value.output_cost_per_token);
  if (input === undefined || output === undefined || input < 0 || output < 0) {
    return undefined;
  }
  const tieredPricing = parseLiteLLMTieredPricing(value.tiered_pricing);
  return {
    input: toPricePerMillion(input),
    output: toPricePerMillion(output),
    cacheRead: toPricePerMillion(parseStrictFiniteNumber(value.cache_read_input_token_cost)),
    cacheWrite: toPricePerMillion(parseStrictFiniteNumber(value.cache_creation_input_token_cost)),
    ...(tieredPricing ? { tieredPricing } : {}),
  };
}

function compactPricing(pricing: PublishedModelPricing): PublishedModelPricing {
  return {
    input: pricing.input,
    output: pricing.output,
    ...((pricing.cacheRead ?? 0) > 0 ? { cacheRead: pricing.cacheRead } : {}),
    ...((pricing.cacheWrite ?? 0) > 0 ? { cacheWrite: pricing.cacheWrite } : {}),
    ...(pricing.tieredPricing ? { tieredPricing: pricing.tieredPricing } : {}),
  };
}

function hasKnownPricing(pricing: Partial<PublishedModelPricing>): boolean {
  return (
    (pricing.input ?? 0) > 0 ||
    (pricing.output ?? 0) > 0 ||
    (pricing.cacheRead ?? 0) > 0 ||
    (pricing.cacheWrite ?? 0) > 0 ||
    Boolean(pricing.tieredPricing?.some(hasKnownPricing))
  );
}

function modelIdVariants(modelId: string, transforms?: string[], reverse = false): string[] {
  if (!transforms?.includes("version-dots")) {
    return [modelId];
  }
  const variant = reverse
    ? modelId
        .replace(/^claude-(\d+)\.(\d+)-/u, "claude-$1-$2-")
        .replace(/^claude-([a-z]+)-(\d+)\.(\d+)$/u, "claude-$1-$2-$3")
    : modelId
        .replace(/^claude-(\d+)-(\d+)-/u, "claude-$1.$2-")
        .replace(/^claude-([a-z]+)-(\d+)-(\d+)$/u, "claude-$1-$2.$3");
  return [...new Set([modelId, variant])];
}

function sourcePolicy(
  policies: PricingPolicies,
  providerId: string,
  source: PricingSource,
): ModelPricingSource | undefined {
  const policy = policies.get(providerId);
  const selected = policy?.[source.id];
  if (
    policy?.external === false ||
    selected === false ||
    (!selected && (policy || source.authoritative))
  ) {
    return undefined;
  }
  return selected ?? {};
}

function buildPricingCandidates(
  providerId: string,
  modelId: string,
  source: PricingSource,
  policies: PricingPolicies,
  seen = new Set<string>(),
): string[] {
  const ref = `${providerId}/${modelId}`;
  const policy = sourcePolicy(policies, providerId, source);
  if (seen.has(ref) || !policy) {
    return [];
  }
  // models.dev prices are pre-keyed by OpenClaw provider; `provider` only picks the entry.
  const namespace = source.id === "modelsDev" ? providerId : (policy.provider ?? providerId);
  const candidates = modelIdVariants(modelId, policy.modelIdTransforms).map(
    (id) => `${namespace}/${id}`,
  );
  const slash = modelId.indexOf("/");
  if (policy.passthroughProviderModel && slash > 0) {
    candidates.push(
      ...buildPricingCandidates(
        modelId.slice(0, slash),
        modelId.slice(slash + 1),
        source,
        policies,
        new Set(seen).add(ref),
      ),
    );
  }
  return [...new Set(candidates)];
}

function readPricingPolicies(manifests: ModelCatalogManifestInput[]): PricingPolicies {
  const policies: PricingPolicies = new Map();
  for (const { manifest } of manifests) {
    const owners = new Set((manifest.providers ?? []).map(normalizeModelCatalogProviderId));
    for (const [rawId, value] of Object.entries(manifest.modelPricing?.providers ?? {})) {
      const id = normalizeModelCatalogProviderId(rawId);
      const policy = owners.has(id) ? normalizeModelPricingProvider(value) : undefined;
      if (policy) {
        policies.set(id, policy);
      }
    }
  }
  return policies;
}

/** Maps each OpenClaw provider to the models.dev entry that bills it. */
function readModelsDevPricingProviders(
  manifests: ModelCatalogManifestInput[],
  policies: PricingPolicies,
): Map<string, string> {
  const providers = new Map<string, string>();
  for (const { manifest } of manifests) {
    const ownedProviders = new Set((manifest.providers ?? []).map(normalizeModelCatalogProviderId));
    // The metadata mapping names the same billing entry unless pricing policy overrides it.
    const mapped = normalizeModelCatalog(manifest.modelCatalog, { ownedProviders })?.modelsDev;
    for (const providerId of ownedProviders) {
      const policy = policies.get(providerId)?.modelsDev;
      const named = (policy && policy.provider) || mapped?.[providerId];
      // A pass-through gateway has its own price list only when its manifest names one;
      // otherwise it bills the vendor's rate (Cloudflare Unified Billing, for example).
      if (named || !(policy && policy.passthroughProviderModel)) {
        providers.set(providerId, named || providerId);
      }
    }
  }
  return providers;
}

async function readJsonResponse(response: Response, source: string, maxBytes: number) {
  if (!response.ok) {
    throw new Error(`${source} request failed: HTTP ${response.status}`);
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`${source} response exceeds ${maxBytes} bytes`);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error(`${source} response has no body`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`${source} response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error(`${source} response is malformed JSON`);
  }
  return payload;
}

function createModelCatalogSourceLoader(fetchImpl: typeof fetch = fetch): ModelCatalogSourceLoader {
  // Metadata and pricing consume the same response within one publication. A failed
  // metadata request must not be retried as pricing and publish a smaller catalog.
  const sources = new Map<string, Promise<unknown>>();
  return (url, label) => {
    let source = sources.get(url);
    if (!source) {
      source = fetchImpl(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(PRICING_FETCH_TIMEOUT_MS),
      })
        .then((response) =>
          readJsonResponse(
            response,
            label,
            url === MODELS_DEV_CATALOG_URL || url === MODELS_DEV_CONDITIONS_URL
              ? MAX_MODELS_DEV_CATALOG_BYTES
              : MAX_PRICING_CATALOG_BYTES,
          ),
        )
        .catch((cause: unknown) => {
          throw new Error(`${label} catalog unavailable: ${String(cause)}`, { cause });
        });
      sources.set(url, source);
    }
    return source;
  };
}

function isModelsDevModel(value: unknown, modelId: string): value is ModelsDevModel {
  return (
    isRecord(value) &&
    value.id === modelId &&
    isRecord(value.modalities) &&
    Array.isArray(value.modalities.input) &&
    Array.isArray(value.modalities.output) &&
    isRecord(value.limit)
  );
}

// Metadata only: cost stays with the provider pricing policy in enrichModelCatalogPricing.
function translateModelsDevModel(model: ModelsDevModel): ModelCatalogModel {
  const contextWindow = parseStrictFiniteNumber(model.limit.context);
  const maxTokens = parseStrictFiniteNumber(model.limit.output);
  return {
    id: model.id,
    ...(typeof model.name === "string" ? { name: model.name } : {}),
    ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
    input: [
      ...new Set(
        model.modalities.input.flatMap((value) =>
          value === "text" || value === "image" ? value : value === "pdf" ? "document" : [],
        ),
      ),
    ],
    ...(contextWindow !== undefined && contextWindow > 0 ? { contextWindow } : {}),
    ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
  };
}

const HYDRATED_MODEL_FIELDS = [
  "name",
  "reasoning",
  "input",
  "contextWindow",
  "maxTokens",
] as const satisfies readonly (keyof ModelCatalogModel)[];

export async function hydrateModelCatalogFromModelsDev(options: {
  bundle: PublishedModelCatalogBundle;
  manifests: ModelCatalogManifestInput[];
  fetchImpl?: typeof fetch;
  loadSource?: ModelCatalogSourceLoader;
}): Promise<ModelCatalogHydrationResult> {
  const result: ModelCatalogHydrationResult = {};
  const mappings = new Map<string, string>();
  const suppressions = new Set<string>();
  for (const { manifest } of options.manifests) {
    const ownedProviders = new Set((manifest.providers ?? []).map(normalizeModelCatalogProviderId));
    const catalog = normalizeModelCatalog(manifest.modelCatalog, { ownedProviders });
    for (const [provider, source] of Object.entries(catalog?.modelsDev ?? {})) {
      // A runtime-discovered provider declares no static rows, which normalization
      // drops; its raw declaration still supplies the transport for models.dev rows.
      const declared =
        catalog?.providers?.[provider] ?? manifest.modelCatalog?.providers?.[provider];
      if (!isRecord(declared)) {
        continue;
      }
      const {
        family: _family,
        defaultUtilityModels: _routedUtilityDefaults,
        ...hostedProvider
      } = declared;
      options.bundle.providers[provider] ??= { ...hostedProvider, models: [] };
      mappings.set(provider, source);
    }
    // Endpoint-specific rules remain runtime-owned. Another plugin cannot veto
    // an owner's imports through an unowned shared-catalog suppression.
    for (const { provider, model, when } of catalog?.suppressions ?? []) {
      if (ownedProviders.has(provider) && when === undefined) {
        suppressions.add(`${provider}/${model.toLowerCase()}`);
      }
    }
  }
  if (mappings.size === 0) {
    return result;
  }
  const loadSource = options.loadSource ?? createModelCatalogSourceLoader(options.fetchImpl);
  const catalog = await loadSource(MODELS_DEV_CATALOG_URL, "models.dev");
  if (!isRecord(catalog)) {
    throw new Error("models.dev response is not a JSON object");
  }
  for (const [providerId, provider] of Object.entries(options.bundle.providers)) {
    const upstreamProviderId = mappings.get(providerId);
    if (!upstreamProviderId) {
      continue;
    }
    const upstreamProvider = catalog[upstreamProviderId];
    if (
      !isRecord(upstreamProvider) ||
      upstreamProvider.id !== upstreamProviderId ||
      !isRecord(upstreamProvider.models)
    ) {
      // One renamed or broken upstream provider must not freeze every other
      // provider's catalog updates. Its manifest rows still publish as authored.
      process.stderr.write(
        `[${SCRIPT_LABEL}] warning: models.dev catalog missing or malformed for provider ${upstreamProviderId}; publishing ${providerId} without models.dev hydration\n`,
      );
      continue;
    }
    if (provider.models.some((model) => model.api !== undefined)) {
      process.stderr.write(
        `[${SCRIPT_LABEL}] warning: skipping models.dev hydration for ${providerId}; its rows pick a transport per model\n`,
      );
      continue;
    }
    const existing = new Map(provider.models.map((model) => [model.id, model]));
    let filled = 0;
    let skipped = 0;
    const additions = Object.entries(upstreamProvider.models).flatMap(([modelId, rawModel]) => {
      // Agents need tool calling; models.dev rows without it are embeddings, image, guard, and
      // safety models that would only clutter the picker.
      if (
        !isModelsDevModel(rawModel, modelId) ||
        rawModel.tool_call !== true ||
        !rawModel.modalities.output.includes("text") ||
        rawModel.status === "deprecated" ||
        rawModel.status === "retired" ||
        suppressions.has(`${providerId}/${modelId.toLowerCase()}`)
      ) {
        skipped += 1;
        return [];
      }
      const current = existing.get(modelId);
      if (!current) {
        return [translateModelsDevModel(rawModel)];
      }
      const translated = translateModelsDevModel(rawModel);
      let modelFilled = false;
      for (const key of HYDRATED_MODEL_FIELDS) {
        if (current[key] === undefined && translated[key] !== undefined) {
          Object.assign(current, { [key]: translated[key] });
          modelFilled = true;
        }
      }
      if (modelFilled) {
        filled += 1;
      }
      return [];
    });
    provider.models.push(...additions);
    result[providerId] = { added: additions.length, filled, skipped };
  }
  return result;
}

/**
 * Providers whose public, keyless /models lists the ids requests send. Novita's list mixes
 * the case of some ids, so only a case-insensitive miss means it no longer serves the row.
 */
const PROVIDER_MODEL_INVENTORIES: Readonly<
  Record<string, { url: string; caseInsensitive?: true }>
> = {
  chutes: { url: "https://llm.chutes.ai/v1/models" },
  deepinfra: { url: "https://api.deepinfra.com/v1/openai/models" },
  huggingface: { url: "https://router.huggingface.co/v1/models" },
  kilocode: { url: "https://api.kilo.ai/api/gateway/models" },
  novita: { url: "https://api.novita.ai/openai/v1/models", caseInsensitive: true },
  nvidia: { url: "https://integrate.api.nvidia.com/v1/models" },
  opencode: { url: "https://opencode.ai/zen/v1/models" },
  "opencode-go": { url: "https://opencode.ai/inference/go/v1/models" },
  venice: { url: "https://api.venice.ai/api/v1/models" },
  "vercel-ai-gateway": { url: "https://ai-gateway.vercel.sh/v1/models" },
};

/** Marks published rows a provider's live inventory no longer lists as deprecated. */
export async function retireUnservedModels(options: {
  bundle: PublishedModelCatalogBundle;
  fetchImpl?: typeof fetch;
  loadSource?: ModelCatalogSourceLoader;
}): Promise<Record<string, string[]>> {
  const loadSource = options.loadSource ?? createModelCatalogSourceLoader(options.fetchImpl);
  const result: Record<string, string[]> = {};
  for (const [providerId, { url, caseInsensitive }] of Object.entries(PROVIDER_MODEL_INVENTORIES)) {
    const provider = options.bundle.providers[providerId];
    if (!provider) {
      continue;
    }
    let payload: unknown;
    try {
      payload = await loadSource(url, `${providerId} model inventory`);
    } catch (error) {
      process.stderr.write(
        `[${SCRIPT_LABEL}] warning: ${error instanceof Error ? error.message : String(error)}; publishing ${providerId} without inventory retirement\n`,
      );
      continue;
    }
    const rows = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
    const ids = rows.flatMap((row) =>
      isRecord(row) && typeof row.id === "string" && row.id ? [row.id] : [],
    );
    // An empty or partial inventory is an outage, not proof every model was retired.
    if (ids.length === 0 || ids.length !== rows.length) {
      process.stderr.write(
        `[${SCRIPT_LABEL}] warning: ${providerId} model inventory is empty or malformed; publishing ${providerId} without inventory retirement\n`,
      );
      continue;
    }
    const fold = (id: string) => (caseInsensitive ? id.toLowerCase() : id);
    const served = new Set(ids.map(fold));
    const retired: string[] = [];
    for (const model of provider.models) {
      if (
        model.status === "deprecated" ||
        model.status === "disabled" ||
        served.has(fold(model.id))
      ) {
        continue;
      }
      model.status = "deprecated";
      model.statusReason = `${providerId} no longer lists this model in its public model inventory.`;
      retired.push(model.id);
    }
    result[providerId] = retired;
  }
  return result;
}

/** Providers that publish their own featured list; its picks lead their recommendations. */
const PROVIDER_FEATURED_MODELS: Readonly<Record<string, string>> = {
  nvidia: "https://assets.ngc.nvidia.com/products/api-catalog/featured-models.json",
};

/**
 * Matches each provider's featured list to its served rows, in feed order. An unavailable
 * or malformed feed leaves that provider on the global list alone.
 */
export async function resolveProviderFeaturedModels(options: {
  bundle: PublishedModelCatalogBundle;
  fetchImpl?: typeof fetch;
  loadSource?: ModelCatalogSourceLoader;
}): Promise<Record<string, { ids: string[]; skipped: string[] }>> {
  const loadSource = options.loadSource ?? createModelCatalogSourceLoader(options.fetchImpl);
  const result: Record<string, { ids: string[]; skipped: string[] }> = {};
  for (const [providerId, url] of Object.entries(PROVIDER_FEATURED_MODELS)) {
    const provider = options.bundle.providers[providerId];
    if (!provider) {
      continue;
    }
    const fallback = `publishing ${providerId} with global recommendations only`;
    let payload: unknown;
    try {
      payload = await loadSource(url, `${providerId} featured models`);
    } catch (error) {
      process.stderr.write(
        `[${SCRIPT_LABEL}] warning: ${error instanceof Error ? error.message : String(error)}; ${fallback}\n`,
      );
      continue;
    }
    const rows = isRecord(payload) ? payload["featured-models"] : undefined;
    const featured = Array.isArray(rows)
      ? rows.flatMap((row) =>
          isRecord(row) && typeof row.model === "string" && row.model ? [row.model] : [],
        )
      : [];
    if (!Array.isArray(rows) || featured.length !== rows.length) {
      process.stderr.write(
        `[${SCRIPT_LABEL}] warning: ${providerId} featured models are malformed; ${fallback}\n`,
      );
      continue;
    }
    const servedIds = servedModelIdsByKey(provider.models);
    const ids: string[] = [];
    const skipped: string[] = [];
    for (const featuredId of featured) {
      const id = servedIds.get(canonicalModelKey(featuredId));
      if (!id) {
        skipped.push(featuredId);
      } else if (!ids.includes(id)) {
        ids.push(id);
      }
    }
    if (featured.length > 0 && ids.length === 0) {
      process.stderr.write(
        `[${SCRIPT_LABEL}] warning: ${providerId} featured models match no served model; ${fallback}\n`,
      );
    }
    result[providerId] = { ids, skipped };
  }
  return result;
}

function readModelsDevPricing(model: Record<string, unknown>, models: unknown) {
  const cost = model.cost;
  if (!isRecord(cost) || !Array.isArray(cost.tiers) || typeof model.id !== "string") {
    return cost;
  }
  const text = readObjectPath(models, [model.id, "cost", "text"]);
  const strict = new Set<number>();
  const inclusive = new Set<number>();
  for (const side of ["input", "output"]) {
    const overrides = readObjectPath(text, [side, "overrides"]);
    for (const override of Array.isArray(overrides) ? overrides : []) {
      const when = readObjectPath(override, ["when"]);
      if (!isRecord(when) || Object.keys(when).length !== 1 || !isRecord(when.context)) {
        continue;
      }
      const { gt, gte } = when.context;
      if (typeof gt === "number") {
        strict.add(gt);
      }
      if (typeof gte === "number") {
        inclusive.add(gte);
      }
    }
  }
  const tiers = [];
  for (const price of cost.tiers) {
    if (!isRecord(price) || !isRecord(price.tier) || price.tier.type !== "context") {
      continue;
    }
    const { size } = price.tier;
    if (typeof size !== "number" || inclusive.has(size) === strict.has(size)) {
      return undefined;
    }
    tiers.push({ ...price, tier: { ...price.tier, inclusive: inclusive.has(size) } });
  }
  return { ...cost, tiers };
}

async function parsePricingCatalog(
  source: PricingSource,
  body: unknown,
  policies: PricingPolicies,
  modelsDevProviders: ReadonlyMap<string, string>,
  loadSource: ModelCatalogSourceLoader,
): Promise<LoadedPricingSource> {
  const catalog: PricingCatalog = new Map();
  const aliases: string[][] = [];
  if (source.authoritative && source.id !== "openCode") {
    const moduleUrl = new URL(`../extensions/${source.id}/pricing-api.ts`, import.meta.url).href;
    const module = await importToolingTypeScript(moduleUrl, import.meta.url);
    const parser = module[NATIVE_CATALOG_PARSER_EXPORTS[source.id]];
    if (typeof parser !== "function") {
      throw new Error(`${source.label} pricing parser export is unavailable`);
    }
    const prices = parser(body);
    if (!prices) {
      throw new Error(`${source.label} pricing response is malformed`);
    }
    for (const [id, pricing] of prices) {
      catalog.set(`${source.id}/${id}`, pricing);
    }
    return { ...source, catalog, aliases };
  }
  if (!isRecord(body)) {
    throw new Error(`${source.label} response is not a JSON object`);
  }
  if (source.id === "openCode") {
    for (const [providerId] of policies) {
      const policy = sourcePolicy(policies, providerId, source);
      if (!policy) {
        continue;
      }
      const upstreamId = policy.provider ?? providerId;
      const provider = body[upstreamId];
      if (!isRecord(provider) || provider.id !== upstreamId || !isRecord(provider.models)) {
        throw new Error(`${source.label} pricing missing provider ${upstreamId}`);
      }
      const rows = Object.entries(provider.models).map(([id, model]) =>
        isRecord(model) && model.id === id ? model : undefined,
      );
      const prices = normalizeModelPricingCatalog(rows, normalizeUpstreamModelPricing, {
        readPricing: (model) => model.cost,
      });
      if (!prices) {
        throw new Error(`${source.label} pricing malformed for provider ${upstreamId}`);
      }
      for (const [id, pricing] of prices) {
        catalog.set(`${upstreamId}/${id}`, pricing);
      }
    }
  } else if (source.id === "modelsDev") {
    // Each OpenClaw provider reads the models.dev entry that bills it, keyed in its own
    // namespace for its catalog rows. Vendors are also keyed under their models.dev slug
    // (`moonshotai/…`), the `vendor/model` ID that gateways pass through.
    const gateways = readPassthroughProviders(policies);
    let conditions: unknown;
    for (const [providerId, upstreamId] of modelsDevProviders) {
      if (!sourcePolicy(policies, providerId, source)) {
        continue;
      }
      const provider = body[upstreamId];
      if (!isRecord(provider) || provider.id !== upstreamId || !isRecord(provider.models)) {
        continue;
      }
      const rows = Object.entries(provider.models).map(([id, model]) =>
        isRecord(model) && model.id === id ? model : undefined,
      );
      if (
        !conditions &&
        rows.some((model) => Array.isArray(readObjectPath(model, ["cost", "tiers"])))
      ) {
        conditions = await loadSource(MODELS_DEV_CONDITIONS_URL, "models.dev conditions").catch(
          (error: unknown) => {
            process.stderr.write(
              `[${SCRIPT_LABEL}] warning: skipping unverified context prices: ${String(error)}\n`,
            );
            return {};
          },
        );
      }
      const models = readObjectPath(conditions, [upstreamId, "models"]);
      const prices = normalizeModelPricingCatalog(rows, normalizeUpstreamModelPricing, {
        readPricing: (model) => readModelsDevPricing(model, models),
      });
      if (!prices) {
        process.stderr.write(
          `[${SCRIPT_LABEL}] warning: models.dev pricing malformed for provider ${upstreamId}; skipping it\n`,
        );
        continue;
      }
      for (const [id, pricing] of prices) {
        catalog.set(`${providerId}/${id}`, pricing);
        if (upstreamId !== providerId && !gateways.has(providerId)) {
          catalog.set(`${upstreamId}/${id}`, pricing);
        }
      }
    }
  } else if (source.id === "openRouter") {
    // OpenRouter's feed is OpenRouter's billing, promotions included. Its IDs look like
    // vendor keys (`openai/gpt-…`), so namespace them to price only OpenRouter routes.
    for (const row of Array.isArray(body.data) ? body.data : []) {
      if (!isRecord(row)) {
        continue;
      }
      const pricing = normalizeOpenRouterModelPricing(row.pricing);
      if (typeof row.id === "string" && pricing) {
        catalog.set(`openrouter/${row.id}`, pricing);
      }
    }
  } else {
    for (const [id, row] of Object.entries(body)) {
      const pricing = parseLiteLLMPricing(row);
      if (!pricing || !isRecord(row)) {
        continue;
      }
      const keys = [id];
      if (typeof row.litellm_provider === "string" && !id.includes("/")) {
        keys.push(`${row.litellm_provider}/${id}`);
      }
      for (const key of keys) {
        catalog.set(key, pricing);
      }
      aliases.push(keys);
    }
  }
  return { ...source, catalog, aliases };
}

async function fetchPricingSources(
  loadSource: ModelCatalogSourceLoader,
  policies: PricingPolicies,
  modelsDevProviders: ReadonlyMap<string, string>,
) {
  const sources = MODEL_PRICING_SOURCES.filter(
    (source) =>
      !source.authoritative ||
      [...policies.keys()].some((id) => sourcePolicy(policies, id, source)),
  );
  const loaded = await Promise.all(
    sources.map(async (source) => {
      try {
        const body = await loadSource(source.url, source.label);
        return await parsePricingCatalog(source, body, policies, modelsDevProviders, loadSource);
      } catch (cause) {
        return {
          source,
          error: new Error(`${source.label} pricing unavailable: ${String(cause)}`, { cause }),
        };
      }
    }),
  );
  // Join all fetches before the final failure marker, and never re-stamp stale owner prices.
  const failure = loaded.find((entry) => "error" in entry && entry.source.authoritative);
  if (failure && "error" in failure) {
    throw failure.error;
  }
  const result: LoadedPricingSource[] = [];
  for (const entry of loaded) {
    if ("error" in entry) {
      process.stderr.write(`[${SCRIPT_LABEL}] warning: ${entry.error.message}\n`);
      result.push({ ...entry.source, catalog: new Map(), aliases: [] });
    } else {
      result.push(entry);
    }
  }
  return result;
}

function selectProviderPricingSources(
  providerId: string,
  sources: LoadedPricingSource[],
  policies: PricingPolicies,
): LoadedPricingSource[] {
  const eligible = sources.filter((source) => sourcePolicy(policies, providerId, source));
  // A native feed owns unavailable prices too; other vendors cannot fill its gaps.
  const native = eligible.find((source) => source.authoritative);
  return native ? [native] : eligible;
}

/** Providers that charge a vendor's price for `vendor/model` IDs, such as gateways. */
function readPassthroughProviders(policies: PricingPolicies): Set<string> {
  return new Set(
    [...policies].flatMap(([id, policy]) =>
      MODEL_PRICING_SOURCES.some(({ id: source }) => {
        const selected = policy[source];
        return selected && selected.passthroughProviderModel;
      })
        ? [id]
        : [],
    ),
  );
}

function materializePolicyRuntimePricing(
  hosted: PricingCatalog,
  policies: PricingPolicies,
  sources: LoadedPricingSource[],
  metadataOwnedKeys: Set<string>,
  gateways: ReadonlySet<string>,
  providerPrices?: StandalonePricing["provider"],
): void {
  for (const [providerId] of policies) {
    for (const key of hosted.keys()) {
      if (key.startsWith(`${providerId}/`)) {
        hosted.delete(key);
      }
    }
    const providerSources = selectProviderPricingSources(providerId, sources, policies);
    // A provider's own price from any source beats the vendor price it passes through.
    for (const passthrough of [false, true]) {
      for (const source of providerSources) {
        const policy = sourcePolicy(policies, providerId, source);
        if (!policy || (passthrough && !policy.passthroughProviderModel)) {
          continue;
        }
        const namespace = source.id === "modelsDev" ? providerId : (policy.provider ?? providerId);
        for (const [key, pricing] of source.catalog) {
          if (!source.authoritative && !hasKnownPricing(pricing)) {
            continue;
          }
          const slash = key.indexOf("/");
          if (slash <= 0 || slash === key.length - 1) {
            continue;
          }
          const runtimeKeys = passthrough
            ? gateways.has(key.slice(0, slash))
              ? []
              : [`${providerId}/${key}`]
            : key.slice(0, slash) === namespace
              ? modelIdVariants(key.slice(slash + 1), policy.modelIdTransforms, true).map(
                  (id) => `${providerId}/${id}`,
                )
              : [];
          for (const runtimeKey of runtimeKeys) {
            if (!metadataOwnedKeys.has(runtimeKey) && !hosted.has(runtimeKey)) {
              hosted.set(runtimeKey, pricing);
              // V2 resolves passthrough keys from the upstream table at lookup time.
              if (!passthrough) {
                providerPrices?.set(runtimeKey, { source: source.id, pricing });
              }
            }
          }
        }
      }
    }
  }
}

export async function enrichModelCatalogPricing(options: {
  bundle: PublishedModelCatalogBundle;
  manifests: ModelCatalogManifestInput[];
  fetchImpl?: typeof fetch;
  loadSource?: ModelCatalogSourceLoader;
  pricingSelections?: WeakMap<ModelCatalogModel, PricingSelection>;
  standalonePricing?: StandalonePricing;
}): Promise<{ modelsEnriched: number; pricingEntries: number }> {
  const policies = readPricingPolicies(options.manifests);
  const sources = await fetchPricingSources(
    options.loadSource ?? createModelCatalogSourceLoader(options.fetchImpl),
    policies,
    readModelsDevPricingProviders(options.manifests, policies),
  );
  let enriched = 0;
  const coveredKeys = new Set<string>();
  const metadataOwnedKeys = new Set<string>();
  for (const [providerId, provider] of Object.entries(options.bundle.providers)) {
    const providerSources = selectProviderPricingSources(providerId, sources, policies);
    for (const model of provider.models) {
      const matches = providerSources.map((source) => {
        const candidates = buildPricingCandidates(providerId, model.id, source, policies);
        return {
          source,
          candidates,
          pricing: candidates.map((key) => source.catalog.get(key)).find(Boolean),
        };
      });
      // Flat third-party estimates cannot replace a declared context-price schedule.
      // Native feeds remain authoritative, including removal of old tiers or prices.
      const chosen = matches.find(
        ({ source, pricing }) =>
          source.authoritative ||
          (pricing &&
            hasKnownPricing(pricing) &&
            (!model.cost?.tieredPricing?.length || pricing.tieredPricing?.length)),
      );
      if (chosen?.pricing) {
        model.cost = chosen.pricing;
        options.pricingSelections?.set(model, { status: "known", source: chosen.source.id });
        enriched += 1;
      } else if (chosen) {
        // Keep the metadata row: removing it would revive the bundled seed's stale price.
        delete model.cost;
        options.pricingSelections?.set(model, { status: "unavailable", source: chosen.source.id });
        process.stderr.write(
          `[${SCRIPT_LABEL}] warning: ${chosen.source.label} pricing unavailable for ${providerId}/${model.id}; preserving metadata without cost\n`,
        );
      }
      // Native zero prices keep standalone entries as evidence of free, not unknown, usage.
      if ((model.cost && hasKnownPricing(model.cost)) || (chosen && !chosen.pricing)) {
        const key = `${providerId}/${model.id}`;
        coveredKeys.add(key);
        metadataOwnedKeys.add(key);
        for (const { candidates } of matches) {
          for (const candidate of candidates) {
            coveredKeys.add(candidate);
          }
        }
      }
    }
  }

  const gateways = readPassthroughProviders(policies);
  const hosted: PricingCatalog = new Map();
  for (const source of sources) {
    // Opted-in feeds only enter the owner's mapped namespace, never the global fallback map.
    if (!source.authoritative) {
      for (const [key, pricing] of source.catalog) {
        const existing = hosted.get(key);
        if (!existing || !hasKnownPricing(existing)) {
          hosted.set(key, pricing);
        }
        // Unpruned: gateways pass through to catalogued vendor models too. A gateway's own
        // keys are its billing, served from providerPricing rather than as vendor prices.
        const slash = key.indexOf("/");
        if (
          options.standalonePricing &&
          slash > 0 &&
          !gateways.has(key.slice(0, slash)) &&
          hasKnownPricing(pricing)
        ) {
          const upstream = options.standalonePricing.upstream.get(key);
          if (!upstream) {
            options.standalonePricing.upstream.set(key, { source: source.id, pricing });
          } else if (upstream.source !== source.id) {
            upstream.alternatives = [
              ...(upstream.alternatives ?? []),
              { source: source.id, pricing },
            ];
          }
        }
      }
    }
    for (const aliases of source.aliases) {
      if (aliases.some((key) => coveredKeys.has(key))) {
        for (const key of aliases) {
          coveredKeys.add(key);
        }
      }
    }
  }
  for (const key of coveredKeys) {
    hosted.delete(key);
    // Catalog rows own these keys; direct lookups must not revive an unknown row's price.
    const upstream = options.standalonePricing?.upstream.get(key);
    if (upstream) {
      upstream.passthroughOnly = true;
    }
  }
  materializePolicyRuntimePricing(
    hosted,
    policies,
    sources,
    metadataOwnedKeys,
    gateways,
    options.standalonePricing?.provider,
  );
  options.bundle.pricing = Object.fromEntries(
    [...hosted.entries()]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, pricing]) => [key, compactPricing(pricing)]),
  );
  return { modelsEnriched: enriched, pricingEntries: hosted.size };
}

// Released chat-only formats cannot admit native tasks or video-only inputs.
function projectReleasedModelInputs(bundle: PublishedModelCatalogBundle): void {
  for (const [id, provider] of Object.entries(bundle.providers)) {
    const omitted = new Set<string>();
    provider.models = provider.models.filter((model) => {
      if (model.inference?.chat === false) {
        omitted.add(model.id);
        return false;
      }
      delete model.inference;
      const input = model.input?.filter(
        (value) => value === "text" || value === "image" || value === "document",
      );
      if (input?.length === 0) {
        omitted.add(model.id);
        return false;
      }
      if (input) {
        model.input = input;
      }
      return true;
    });
    for (const field of ["defaultModel", "defaultUtilityModel"] as const) {
      if (provider[field] && omitted.has(provider[field])) {
        delete provider[field];
      }
    }
    if (provider.models.length === 0) {
      delete bundle.providers[id];
    }
  }
}

export function serializeModelCatalogBundle(bundle: PublishedModelCatalogBundle): string {
  const providers = Object.fromEntries(
    Object.entries(bundle.providers)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([providerId, provider]) => [
        providerId,
        {
          ...provider,
          models: provider.models.toSorted((left, right) => left.id.localeCompare(right.id)),
        },
      ]),
  );
  return `${JSON.stringify(sortJsonValueKeys({ ...bundle, providers }), null, 2)}\n`;
}

function serializeStandalonePricing(prices: Map<string, SourcedPricing> | undefined) {
  if (!prices?.size) {
    return undefined;
  }
  const serialize = ({ source, pricing }: SourcedPricing) => ({
    ...compactPricing(pricing),
    source,
  });
  return Object.fromEntries(
    [...prices.entries()]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [
        key,
        {
          ...serialize(entry),
          ...(entry.passthroughOnly ? { passthroughOnly: entry.passthroughOnly } : {}),
          ...(entry.alternatives ? { alternatives: entry.alternatives.map(serialize) } : {}),
        },
      ]),
  );
}

/** Reads the curated global list; publication fails on any entry that is not canonical. */
function readRecommendedModels(rootDir: string): string[] {
  const ids: unknown = JSON.parse(
    fs.readFileSync(path.join(rootDir, RECOMMENDED_MODELS_FILE), "utf8"),
  );
  if (!Array.isArray(ids) || ids.length > MAX_RECOMMENDED_MODELS) {
    throw new Error(
      `${RECOMMENDED_MODELS_FILE} must be an array of at most ${MAX_RECOMMENDED_MODELS} model ids`,
    );
  }
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || !id || canonicalModelKey(id) !== id) {
      throw new Error(
        `${RECOMMENDED_MODELS_FILE}: ${JSON.stringify(id)} is not a canonical model id`,
      );
    }
    if (seen.has(id)) {
      throw new Error(`${RECOMMENDED_MODELS_FILE}: duplicate model id ${id}`);
    }
    seen.add(id);
  }
  return ids;
}

/**
 * Maps canonical keys to a provider's served row ids. Deprecated, disabled and replaced
 * rows are not served.
 */
function servedModelIdsByKey(
  models: readonly Pick<ModelCatalogModel, "id" | "name" | "status" | "replacedBy">[],
): Map<string, string> {
  // The shortest id is the base alias, ahead of dated, tagged, or -fast variants.
  const idByKey = new Map<string, string>();
  for (const { id, name, status, replacedBy } of models) {
    if (replacedBy || status === "deprecated" || status === "disabled") {
      continue;
    }
    const key = canonicalModelKey(id, name);
    const current = idByKey.get(key);
    if (!current || id.length < current.length || (id.length === current.length && id < current)) {
      idByKey.set(key, id);
    }
  }
  return idByKey;
}

/**
 * Projects the global list onto one provider's served model rows, in list order. A
 * listed model is hidden when the provider also serves a newer listed member of its
 * family.
 */
export function projectRecommendedModels(
  recommendedModels: readonly string[],
  models: readonly Pick<ModelCatalogModel, "id" | "name" | "status" | "replacedBy">[],
): string[] {
  const idByKey = servedModelIdsByKey(models);
  const served = recommendedModels.flatMap((key) => {
    const id = idByKey.get(key);
    return id ? [{ key, id, family: canonicalModelFamily(key).name }] : [];
  });
  return served
    .filter(
      ({ key, family }) =>
        !served.some(
          (other) =>
            other.family === family && compareModelRecency(other.key, key, NO_RELEASE_DATES) > 0,
        ),
    )
    .map(({ id }) => id);
}

/**
 * A provider's featured models lead its recommendations as listed, so the global family
 * rule never hides a provider pick; the global projection follows without repeats.
 */
export async function assembleVersionedModelCatalogBundle(
  bundle: PublishedModelCatalogBundle,
  pricingSelections: WeakMap<ModelCatalogModel, PricingSelection>,
  standalonePricing?: StandalonePricing,
  recommendedModels: readonly string[] = [],
  featuredModels: Readonly<Record<string, { ids: readonly string[] }>> = {},
  version: 2 | 3 = 2,
): Promise<RemoteModelCatalogBundleV2 | RemoteModelCatalogBundleV3> {
  const providers: RemoteModelCatalogBundleV2["providers"] = {};
  const models: RemoteModelCatalogBundleV3["models"] = [];
  for (const [providerId, provider] of Object.entries(bundle.providers)) {
    const chatModels = provider.models.filter((model) => model.inference?.chat !== false);
    const featured = (featuredModels[providerId]?.ids ?? []).filter((id) =>
      chatModels.some((model) => model.id === id),
    );
    const recommended = [
      ...featured,
      ...projectRecommendedModels(recommendedModels, chatModels).filter(
        (id) => !featured.includes(id),
      ),
    ];
    providers[providerId] = {
      api: provider.api,
      defaultModel:
        provider.models.find((model) => model.id === provider.defaultModel)?.inference?.chat ===
        false
          ? undefined
          : provider.defaultModel,
      defaultUtilityModel:
        provider.models.find((model) => model.id === provider.defaultUtilityModel)?.inference
          ?.chat === false
          ? undefined
          : provider.defaultUtilityModel,
      ...(recommended.length > 0 ? { recommendedModels: recommended } : {}),
    };
    if (version === 3) {
      if (!chatModels.some((model) => model.id === provider.defaultModel)) {
        delete providers[providerId].defaultModel;
      }
      if (!chatModels.some((model) => model.id === provider.defaultUtilityModel)) {
        delete providers[providerId].defaultUtilityModel;
      }
    }
    for (const model of provider.models) {
      if (version === 2 && model.inference?.chat === false) {
        continue;
      }
      const { cost, ...metadata } = model;
      if (version === 2) {
        delete metadata.inference;
      }
      delete metadata.baseUrl;
      delete metadata.headers;
      delete metadata.upstreamModel;
      const selection = pricingSelections.get(model);
      const pricing: RemoteModelCatalogPricingV2 =
        cost && (selection?.status === "known" || hasKnownPricing(cost))
          ? {
              status: "known",
              currency: "USD",
              unit: "million_tokens",
              ...cost,
              ...(selection?.source ? { source: selection.source } : {}),
            }
          : {
              status: selection?.status === "unavailable" ? "unavailable" : "unknown",
              ...(selection?.source ? { source: selection.source } : {}),
            };
      models.push({ ...metadata, provider: providerId, pricing });
    }
  }
  const validateBundle = await loadClientBundleValidator(version);
  // schemaVersion gates admission; never copy v1's older client floor onto newer wires.
  const upstreamPricing = serializeStandalonePricing(standalonePricing?.upstream);
  const providerPricing = serializeStandalonePricing(standalonePricing?.provider);
  return validateBundle({
    schemaVersion: version,
    generatedAt: bundle.generatedAt,
    sourceCommit: bundle.sourceCommit,
    providers,
    models,
    ...(upstreamPricing ? { upstreamPricing } : {}),
    ...(providerPricing ? { providerPricing } : {}),
  });
}

export function serializeVersionedModelCatalogBundle(
  bundle: RemoteModelCatalogBundleV2 | RemoteModelCatalogBundleV3,
): string {
  const models = bundle.models
    .toSorted(
      (left, right) =>
        left.provider.localeCompare(right.provider) || left.id.localeCompare(right.id),
    )
    .map(({ id, provider, ...metadata }) =>
      Object.assign(
        { id, provider },
        Object.fromEntries(
          Object.entries(metadata)
            .toSorted(([left], [right]) => left.localeCompare(right))
            .map(([key, value]) => [key, sortJsonValueKeys(value)]),
        ),
      ),
    );
  return `${JSON.stringify(
    Object.fromEntries(
      Object.entries(bundle)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => [key, key === "models" ? models : sortJsonValueKeys(value)]),
    ),
    null,
    2,
  )}\n`;
}

function catalogProviders(bundle: unknown): string[] {
  const providers = (bundle as { providers?: unknown } | null)?.providers;
  return isRecord(providers) ? Object.keys(providers) : [];
}

/**
 * Refuses a feed that lost more than MAX_SHRINK_RATIO of its rows, or any provider,
 * against its last published file: an upstream outage must not publish as removals.
 */
function checkCatalogShrink(params: {
  feed: "v1" | "v2" | "v3";
  next: unknown;
  previousFile: string | undefined;
  allowShrink: boolean;
}): string | undefined {
  const { feed, next, previousFile, allowShrink } = params;
  if (!previousFile) {
    return undefined;
  }
  if (!fs.existsSync(previousFile)) {
    return `shrink guard ${feed}: no previous file ${previousFile}; not compared`;
  }
  const previous: unknown = JSON.parse(fs.readFileSync(previousFile, "utf8"));
  if (`v${catalogSchemaVersion(previous)}` !== feed) {
    throw new Error(`--previous ${feed} file ${previousFile} is not a ${feed} catalog`);
  }
  const [before, after] = [catalogRowCount(previous), catalogRowCount(next)];
  const kept = new Set(catalogProviders(next));
  const lostProviders = catalogProviders(previous).filter((provider) => !kept.has(provider));
  const change = before > 0 ? ((after - before) / before) * 100 : 0;
  const line = `shrink guard ${feed}: ${before} -> ${after} rows (${change.toFixed(1)}%)${lostProviders.length > 0 ? `, lost providers ${lostProviders.join(",")}` : ""}`;
  if (after >= before * (1 - MAX_SHRINK_RATIO) && lostProviders.length === 0) {
    return line;
  }
  if (allowShrink) {
    return `${line}; allowed by --allow-shrink`;
  }
  throw new Error(
    `${line}; refusing to publish a shrink above ${MAX_SHRINK_RATIO * 100}% or a lost provider. Rerun with --allow-shrink if the removal is intended`,
  );
}

function resolveSourceCommit(rootDir: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

export async function runPublishModelCatalog(
  options: {
    args?: string[];
    fetchImpl?: typeof fetch;
    now?: () => number;
    rootDir?: string;
    sourceCommit?: string;
  } = {},
) {
  const rootDir = options.rootDir ?? defaultRootDir;
  const args = parsePublishModelCatalogArgs(options.args ?? process.argv.slice(2));
  const outputPaths = [args.out, args.outV2, args.outV3]
    .filter((file): file is string => Boolean(file))
    .map((file) => path.resolve(rootDir, file));
  if (new Set(outputPaths).size !== outputPaths.length) {
    throw new Error("--out, --out-v2 and --out-v3 must name different files");
  }
  const generatedAt = (options.now ?? Date.now)();
  const sourceCommit = options.sourceCommit ?? resolveSourceCommit(rootDir);
  const manifests = readModelCatalogManifests({ rootDir });
  const recommendedModels = readRecommendedModels(rootDir);
  let bundle = await assembleModelCatalogBundle({ manifests, generatedAt, sourceCommit });
  const pricingSelections = new WeakMap<ModelCatalogModel, PricingSelection>();
  // Capture seed ownership before hydration/enrichment can replace its cost.
  for (const provider of Object.values(bundle.providers)) {
    for (const model of provider.models) {
      if (model.cost && hasKnownPricing(model.cost)) {
        pricingSelections.set(model, { status: "known", source: "manifest" });
      }
    }
  }
  const loadSource = createModelCatalogSourceLoader(options.fetchImpl);
  const hydrationResult = await hydrateModelCatalogFromModelsDev({ bundle, manifests, loadSource });
  for (const [providerId, provider] of Object.entries(bundle.providers)) {
    if (provider.models.length === 0) {
      delete bundle.providers[providerId];
    }
  }
  const retirementResult = await retireUnservedModels({ bundle, loadSource });
  const featuredResult =
    args.outV2 || args.outV3 ? await resolveProviderFeaturedModels({ bundle, loadSource }) : {};
  const standalonePricing: StandalonePricing = { upstream: new Map(), provider: new Map() };
  const pricingResult = args.pricing
    ? await enrichModelCatalogPricing({
        bundle,
        manifests,
        loadSource,
        pricingSelections,
        standalonePricing,
      })
    : { modelsEnriched: 0, pricingEntries: 0 };
  // Capture task metadata before the released-wire projection mutates the rows.
  // Keep model identity here: pricing selections are keyed by the enriched objects.
  const bundleV3 = args.outV3
    ? await assembleVersionedModelCatalogBundle(
        bundle,
        pricingSelections,
        standalonePricing,
        recommendedModels,
        featuredResult,
        3,
      )
    : undefined;
  projectReleasedModelInputs(bundle);
  // Validate after all enrichment so metadata-only and dry-run output obey the
  // same client contract as priced catalogs.
  const validateBundle = await loadClientBundleValidator();
  // Project while selection facts still refer to the assembled model objects.
  const bundleV2 = args.outV2
    ? await assembleVersionedModelCatalogBundle(
        bundle,
        pricingSelections,
        standalonePricing,
        recommendedModels,
        featuredResult,
      )
    : undefined;
  bundle = validateBundle(bundle);
  const summary = assertModelCatalogCompleteness(bundle);
  const serialized = serializeModelCatalogBundle(bundle);
  const bundleBytes = Buffer.byteLength(serialized);
  const serializedV2 = bundleV2 ? serializeVersionedModelCatalogBundle(bundleV2) : undefined;
  const bundleV2Bytes = serializedV2 ? Buffer.byteLength(serializedV2) : 0;
  const serializedV3 = bundleV3 ? serializeVersionedModelCatalogBundle(bundleV3) : undefined;
  const bundleV3Bytes = serializedV3 ? Buffer.byteLength(serializedV3) : 0;
  for (const [feed, bytes] of [
    ["v1", bundleBytes],
    ["v2", bundleV2Bytes],
    ["v3", bundleV3Bytes],
  ] as const) {
    if (bytes > CLIENT_BUNDLE_LIMIT_BYTES * CLIENT_BUNDLE_WARNING_RATIO) {
      process.stderr.write(
        `[${SCRIPT_LABEL}] warning: ${feed} bundle ${bytes} bytes is ${((bytes / CLIENT_BUNDLE_LIMIT_BYTES) * 100).toFixed(1)}% of the ${CLIENT_BUNDLE_LIMIT_BYTES}-byte client limit (warns above ${CLIENT_BUNDLE_WARNING_RATIO * 100}%)\n`,
      );
    }
  }
  // Released clients reject an oversized v1, so it is never written. With
  // --skip-oversized-v1 the newer wires still publish and the served v1 stays as it was.
  const skipV1 =
    bundleBytes > CLIENT_BUNDLE_LIMIT_BYTES &&
    args.skipOversizedV1 &&
    Boolean(serializedV2 || serializedV3);
  if (bundleBytes > CLIENT_BUNDLE_LIMIT_BYTES && !skipV1) {
    throw new Error(
      `catalog bundle ${bundleBytes} bytes exceeds client limit ${CLIENT_BUNDLE_LIMIT_BYTES} bytes`,
    );
  }
  if (skipV1) {
    process.stderr.write(
      `[${SCRIPT_LABEL}] warning: v1 bundle ${bundleBytes} bytes exceeds client limit ${CLIENT_BUNDLE_LIMIT_BYTES} bytes; v1 not written, the previous v1 stays served\n`,
    );
  }
  if (bundleV2Bytes > CLIENT_BUNDLE_LIMIT_BYTES) {
    throw new Error(
      `catalog v2 bundle ${bundleV2Bytes} bytes exceeds client limit ${CLIENT_BUNDLE_LIMIT_BYTES} bytes`,
    );
  }
  if (bundleV3Bytes > CLIENT_BUNDLE_LIMIT_BYTES) {
    throw new Error(
      `catalog v3 bundle ${bundleV3Bytes} bytes exceeds client limit ${CLIENT_BUNDLE_LIMIT_BYTES} bytes`,
    );
  }
  const hydrationSummary = Object.entries(hydrationResult)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(
      ([providerId, { added, filled, skipped }]) =>
        `[${SCRIPT_LABEL}] models.dev provider=${providerId} added=${added} filled=${filled} skipped=${skipped}\n`,
    )
    .join("");
  const retirementSummary = Object.entries(retirementResult)
    .map(
      ([providerId, ids]) =>
        `[${SCRIPT_LABEL}] inventory provider=${providerId} retired=${ids.length}${ids.length > 0 ? ` ids=${ids.join(",")}` : ""}\n`,
    )
    .join("");
  const featuredSummary = Object.entries(featuredResult)
    .map(
      ([providerId, { ids, skipped }]) =>
        `[${SCRIPT_LABEL}] featured provider=${providerId} matched=${ids.length}${skipped.length > 0 ? ` skipped=${skipped.join(",")}` : ""}\n`,
    )
    .join("");
  const shrinkSummary = (
    [
      ["v1", bundle],
      ["v2", bundleV2],
      ["v3", bundleV3],
    ] as const
  )
    .flatMap(([feed, next]) => {
      const line =
        next &&
        checkCatalogShrink({
          feed,
          next,
          previousFile: args.previous[feed],
          allowShrink: args.allowShrink,
        });
      return line ? [`[${SCRIPT_LABEL}] ${line}\n`] : [];
    })
    .join("");
  const stats = `schemaVersion=1 providers=${summary.providers} models=${summary.models} costModels=${summary.costModels} pricingEnriched=${pricingResult.modelsEnriched} pricingEntries=${pricingResult.pricingEntries} bundleBytes=${bundleBytes} generatedAt=${bundle.generatedAt} minVersion=${bundle.minVersion} sourceCommit=${bundle.sourceCommit}`;
  if (args.dryRun) {
    process.stdout.write(
      `[${SCRIPT_LABEL}] dry-run ${stats}\n${shrinkSummary}${hydrationSummary}${retirementSummary}${featuredSummary}`,
    );
    return {
      bundle,
      summary,
      pricingEnriched: pricingResult.modelsEnriched,
      wrote: false,
      v1Skipped: skipV1,
    };
  }
  if (!args.out) {
    throw new Error("output path is required outside dry-run mode");
  }
  const outputFile = path.resolve(rootDir, args.out);
  const outputs = [
    ...(skipV1 ? [] : [{ file: outputFile, content: serialized }]),
    ...(args.outV2 && serializedV2
      ? [{ file: path.resolve(rootDir, args.outV2), content: serializedV2 }]
      : []),
    ...(args.outV3 && serializedV3
      ? [{ file: path.resolve(rootDir, args.outV3), content: serializedV3 }]
      : []),
  ];
  // The v1-only run keeps its direct writer. Versioned outputs, including a
  // lone v2/v3 left by --skip-oversized-v1, replace the previous file through the
  // temp-file publisher so an interrupted write never destroys it.
  if (outputs.length > 1 || skipV1) {
    await publishModelCatalogPair(outputs, (message) =>
      process.stderr.write(`[${SCRIPT_LABEL}] warning: ${message}\n`),
    );
  } else {
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    fs.writeFileSync(outputFile, serialized);
  }
  if (bundleV2) {
    process.stdout.write(
      `[${SCRIPT_LABEL}] published schemaVersion=2 models=${bundleV2.models.length} recommendedProviders=${Object.values(bundleV2.providers).filter((provider) => provider.recommendedModels).length} bundleBytes=${bundleV2Bytes} out=${args.outV2}\n`,
    );
  }
  if (bundleV3) {
    process.stdout.write(
      `[${SCRIPT_LABEL}] published schemaVersion=3 models=${bundleV3.models.length} bundleBytes=${bundleV3Bytes} out=${args.outV3}\n`,
    );
  }
  process.stdout.write(
    `[${SCRIPT_LABEL}] ${skipV1 ? "skipped oversized" : "published"} ${stats} out=${args.out}\n${shrinkSummary}${hydrationSummary}${retirementSummary}${featuredSummary}`,
  );
  return {
    bundle,
    summary,
    pricingEnriched: pricingResult.modelsEnriched,
    wrote: true,
    v1Skipped: skipV1,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await runPublishModelCatalog();
  } catch (error) {
    const errorExitCode =
      error && typeof error === "object" && "exitCode" in error ? error.exitCode : undefined;
    const exitCode =
      typeof errorExitCode === "number" && Number.isInteger(errorExitCode) ? errorExitCode : 1;
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write(`[${SCRIPT_LABEL}] FAILED (exit ${exitCode})\n`);
    process.exitCode = exitCode;
  }
}
