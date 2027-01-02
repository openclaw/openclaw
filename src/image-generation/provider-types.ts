import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SsrFPolicy } from "../infra/net/ssrf.js";
import type { ImageGenerationSourceImage } from "./asset-types.js";
import type { ImageGenerationAttribution } from "./attribution.js";
import type {
  ImageGenerationBackground,
  ImageGenerationOutputFormat,
  ImageGenerationProviderCapabilities,
  ImageGenerationProviderOptions,
  ImageGenerationQuality,
  ImageGenerationResolution,
  ImageGenerationResult,
} from "./types.js";

export type ImageGenerationProviderConfiguredContext = {
  cfg?: OpenClawConfig;
  agentDir?: string;
};

export type ImageGenerationRequest = {
  provider: string;
  model: string;
  prompt: string;
  cfg: OpenClawConfig;
  agent?: { id: string; primary?: string; fallbacks: string[] };
  agentDir?: string;
  authStore?: AuthProfileStore;
  timeoutMs?: number;
  signal?: AbortSignal;
  count?: number;
  size?: string;
  aspectRatio?: string;
  resolution?: ImageGenerationResolution;
  quality?: ImageGenerationQuality;
  outputFormat?: ImageGenerationOutputFormat;
  background?: ImageGenerationBackground;
  inputImages?: ImageGenerationSourceImage[];
  providerOptions?: ImageGenerationProviderOptions;
  attribution?: ImageGenerationAttribution;
  ssrfPolicy?: SsrFPolicy;
};

export type ImageGenerationProvider = {
  id: string;
  aliases?: string[];
  label?: string;
  defaultModel?: string;
  defaultTimeoutMs?: number;
  models?: string[];
  capabilities: ImageGenerationProviderCapabilities;
  capabilitiesByModel?: Readonly<Record<string, ImageGenerationProviderCapabilities>>;
  /** @deprecated Use isConfiguredAsync so credential reads run in the database worker. Removal is pending until published plugins have migrated. */
  isConfigured?: (ctx: ImageGenerationProviderConfiguredContext) => boolean;
  isConfiguredAsync?: (ctx: ImageGenerationProviderConfiguredContext) => Promise<boolean>;
  generateImage: (req: ImageGenerationRequest) => Promise<ImageGenerationResult>;
};
