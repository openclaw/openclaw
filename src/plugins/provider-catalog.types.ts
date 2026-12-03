import type {
  UnifiedModelCatalogEntry,
  UnifiedModelCatalogKind,
} from "@openclaw/model-catalog-core/model-catalog-types";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import type { ProviderAuthResolver } from "../agents/provider-auth-resolver.types.js";
import type { ModelProviderConfig } from "../config/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderCatalogOutcome } from "./provider-catalog-outcome.js";
import type { ProviderManifestModelDefaults } from "./provider-manifest-defaults.types.js";
import type { ProviderBuildUnknownModelHintContext } from "./provider-transport.types.js";

export type { ProviderCatalogOutcome } from "./provider-catalog-outcome.js";

export const PROVIDER_CATALOG_ORDERS = ["simple", "profile", "paired", "late"] as const;
export type ProviderCatalogOrder = (typeof PROVIDER_CATALOG_ORDERS)[number];

export type ProviderConfiguredModelRef = { provider: string; modelId: string; baseUrl?: string };

export type ProviderCatalogContext = {
  /** Acquisition lifetime; release awaited work and join its cleanup when aborted. */
  signal?: AbortSignal;
  /** Immutable scalar defaults from this owner's bundled manifest/profile source. */
  manifestModelDefaults?: ProviderManifestModelDefaults;
  config: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  /** Normalized provider identities selected for this catalog owner; absent means the full catalog. */
  providerIds?: readonly string[];
  resolveProviderApiKey: (providerId?: string) => {
    apiKey: string | undefined;
    discoveryApiKey?: string;
    profileId?: string;
    /** Credential kind from this lookup when known; never infer it from another selection. */
    mode?: "api_key" | "oauth" | "token";
  };
  resolveProviderAuth: (
    providerId?: string,
    options?: {
      oauthMarker?: string;
    },
  ) => ReturnType<ProviderAuthResolver>;
};

/** Builders also support standalone calls without a host-prepared context. */
export type ProviderCatalogBuilder = (
  ctx?: ProviderCatalogContext,
) => ModelProviderConfig | Promise<ModelProviderConfig>;

export type ProviderCatalogResult =
  | {
      provider: ModelProviderConfig;
      outcomes?: readonly ProviderCatalogOutcome[];
    }
  | {
      providers: Record<string, ModelProviderConfig>;
      outcomes?: readonly ProviderCatalogOutcome[];
    }
  | null
  | undefined;

export type ProviderPluginCatalog = {
  order?: ProviderCatalogOrder;
  run: (ctx: ProviderCatalogContext) => Promise<ProviderCatalogResult>;
  /** Pure advisory projection; skip other endpoints and never perform discovery or I/O. */
  getUnlistedConfiguredModelIds?: (
    catalog: NonNullable<ProviderCatalogOutcome["modelIdCatalog"]>,
    configuredModels: readonly ProviderConfiguredModelRef[],
  ) => readonly string[];
};

export type UnifiedModelCatalogProviderContext = ProviderCatalogContext & {
  includeLive?: boolean;
  timeoutMs?: number;
};

export type UnifiedModelCatalogProviderPlugin = {
  provider: string;
  kinds: readonly UnifiedModelCatalogKind[];
  staticCatalog?: (
    ctx: UnifiedModelCatalogProviderContext,
  ) =>
    | readonly UnifiedModelCatalogEntry[]
    | Promise<readonly UnifiedModelCatalogEntry[] | null | undefined>
    | null
    | undefined;
  liveCatalog?: NonNullable<UnifiedModelCatalogProviderPlugin["staticCatalog"]>;
};

/**
 * Built-in model suppression hook context.
 *
 * @deprecated Use manifest `modelCatalog.suppressions`. Runtime suppression
 * hooks are no longer called by model resolution.
 */
export type ProviderBuiltInModelSuppressionContext = ProviderBuildUnknownModelHintContext;

export type ProviderBuiltInModelSuppressionResult = {
  suppress: boolean;
  errorMessage?: string;
};

/**
 * Provider-owned "modern model" policy input.
 *
 * Live smoke/model-profile selection uses this to keep provider-specific
 * inclusion/exclusion rules out of core.
 */
export type ProviderModernModelPolicyContext = {
  provider: string;
  modelId: string;
};

/**
 * Final catalog augmentation hook.
 *
 * Runs after OpenClaw loads the discovered model catalog and merges configured
 * opt-in providers. Use this for forward-compat rows or vendor-owned synthetic
 * entries that should appear in `models list` and model pickers even when the
 * upstream registry has not caught up yet.
 */
export type ProviderAugmentModelCatalogContext = {
  config?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  resolveProviderApiKey?: ProviderCatalogContext["resolveProviderApiKey"];
  entries: ModelCatalogEntry[];
};
