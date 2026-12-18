import type {
  UnifiedModelCatalogEntry,
  UnifiedModelCatalogKind,
} from "@openclaw/model-catalog-core/model-catalog-types";
import type { ResolvedProviderAuth } from "../agents/model-auth-runtime-shared.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import type { ProviderApiKeyResolver } from "../agents/models-config.providers.secret-helpers.js";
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
  signal?: AbortSignal;
  manifestModelDefaults?: ProviderManifestModelDefaults;
  config: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  providerIds?: readonly string[];
  resolveProviderApiKey: (
    providerId?: string,
    options?: Parameters<ProviderApiKeyResolver>[1] & { baseUrl?: string },
  ) => ReturnType<ProviderApiKeyResolver>;
  resolveProviderAuth: (
    providerId?: string,
    options?: Parameters<ProviderAuthResolver>[1] & { baseUrl?: string },
  ) => ReturnType<ProviderAuthResolver>;
  resolveRuntimeProviderAuth?: (
    providerId?: string,
    options?: { profileId?: string; excludeProfileIds?: readonly string[]; baseUrl?: string },
  ) => Promise<ResolvedProviderAuth | undefined>;
};

export type ProviderCatalogResult =
  | {
      provider: ModelProviderConfig;
      modelContextDefaults?: ReadonlyMap<
        string,
        { contextWindow?: number; contextTokens?: number }
      >;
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

export type ProviderModernModelPolicyContext = {
  provider: string;
  modelId: string;
};

export type ProviderAugmentModelCatalogContext = {
  config?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  resolveProviderApiKey?: ProviderCatalogContext["resolveProviderApiKey"];
  /** Ready listing for this provider and the prepared credential only. */
  modelIdCatalog?: ProviderCatalogOutcome["modelIdCatalog"];
  entries: ModelCatalogEntry[];
};
