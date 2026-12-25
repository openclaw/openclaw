import type { AcquireConfiguredProviderLocalService } from "../agents/provider-local-service-target.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SecretInput } from "../config/types.secrets.js";
import type {
  EmbeddingProvider,
  EmbeddingProviderIndexIdentity,
  EmbeddingProviderRuntime,
} from "./embedding-provider-runtime-types.js";

export type EmbeddingProviderCreateOptions = {
  config: OpenClawConfig;
  agentDir?: string;
  acquireLocalService?: AcquireConfiguredProviderLocalService;
  provider?: string;
  remote?: {
    baseUrl?: string;
    apiKey?: SecretInput;
    headers?: Record<string, string>;
  };
  model: string;
  inputType?: string;
  queryInputType?: string;
  documentInputType?: string;
  local?: {
    modelPath?: string;
    modelCacheDir?: string;
  };
  dimensions?: number;
  taskType?: string;
  mediaModalities?: readonly EmbeddingMediaModality[];
  signal?: AbortSignal;
};

export type EmbeddingProviderCreateResult = {
  provider: EmbeddingProvider | null;
  runtime?: EmbeddingProviderRuntime;
};

export type EmbeddingMediaModality = "image" | "audio";

export type EmbeddingProviderAdapter = {
  id: string;
  aliases?: readonly string[];
  defaultModel?: string;
  transport?: "local" | "remote";
  authProviderId?: string;
  normalizeModel?: (options: EmbeddingProviderCreateOptions) => string;
  /** Predict the wire ID without rewriting create options or guessing a live cache key. */
  resolveIndexModel?: (model: string, provider?: string) => string;
  resolveIndexIdentity?: (
    options: EmbeddingProviderCreateOptions,
  ) => EmbeddingProviderIndexIdentity;
  mediaModalities?: (
    params: { model: string },
    selection?: Pick<EmbeddingProviderCreateOptions, "config" | "local"> & {
      allowPartial?: boolean;
    },
  ) => readonly EmbeddingMediaModality[];
  mediaMimeTypes?: (modalities: readonly EmbeddingMediaModality[]) => readonly string[];
  create: (options: EmbeddingProviderCreateOptions) => Promise<EmbeddingProviderCreateResult>;
  formatSetupError?: (err: unknown) => string;
};

export type RegisteredEmbeddingProvider = {
  adapter: EmbeddingProviderAdapter;
  ownerPluginId?: string;
};
