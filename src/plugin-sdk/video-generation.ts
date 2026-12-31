import {
  asSafeIntegerInRange,
  clampPositiveTimerTimeoutMs,
  MAX_TIMER_TIMEOUT_MS,
} from "@openclaw/normalization-core/number-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  DASHSCOPE_WAN_VIDEO_CATALOG_BY_MODEL,
  DASHSCOPE_WAN_VIDEO_CAPABILITIES,
  DASHSCOPE_WAN_VIDEO_MODELS,
  DEFAULT_DASHSCOPE_WAN_VIDEO_MODEL,
  DEFAULT_VIDEO_GENERATION_TIMEOUT_MS,
  resolveDashscopeWanVideoModelCapabilities,
  runDashscopeVideoGenerationTask,
} from "../video-generation/dashscope-compatible.js";
import type {
  VideoGenerationProvider,
  VideoGenerationProviderConfiguredContext,
} from "../video-generation/provider-types.js";
import type { VideoGenerationResult } from "../video-generation/types.js";
import { resolveApiKeyForProvider } from "./provider-auth-runtime.js";
import { isProviderApiKeyConfigured, isProviderApiKeyConfiguredAsync } from "./provider-auth.js";
import {
  resolveProviderHttpRequestConfig,
  sanitizeConfiguredModelProviderRequest,
} from "./provider-http.js";

export { resolveVideoOperationTimeoutMs } from "../video-generation/request-timeout.js";
export { formatUnsupportedVideoReferenceInputError } from "../video-generation/capabilities.js";

export {
  normalizeVideoGenerationDuration,
  selectSupportedVideoDuration,
} from "../video-generation/duration-support.js";

export type {
  VideoGenerationProviderConfiguredContext,
  VideoGenerationModelCapabilitiesContext,
  VideoGenerationRequest,
  VideoGenerationProvider,
} from "../video-generation/provider-types.js";
export type {
  GeneratedVideoAsset,
  VideoGenerationResolution,
  VideoGenerationAssetRole,
  VideoGenerationSourceAsset,
  VideoGenerationResult,
  VideoGenerationModeCapabilities,
  VideoGenerationProviderCapabilities,
  VideoGenerationCatalogModelEntry,
} from "../video-generation/types.js";

const VIDEO_TIMEOUT_KEY = "media.video.generation";

export type DashscopeVideoGenerationProviderOptions = {
  providerId: string;
  label: string;
  taskLabel: string;
  apiKeyLabel?: string;
  defaultBaseUrl: string;
  resolveRequestBaseUrl?: (configuredBaseUrl: string | undefined) => string;
  resolveAigcBaseUrl?: (baseUrl: string) => string;
  credentialPolicy?: {
    acceptsApiKey: (apiKey: string) => boolean;
    acceptsBaseUrl?: (configuredBaseUrl: string | undefined) => boolean;
    unsupportedMessage: string;
  };
};

export function buildDashscopeVideoGenerationProvider(
  options: DashscopeVideoGenerationProviderOptions,
): VideoGenerationProvider {
  const resolveRequestBaseUrl =
    options.resolveRequestBaseUrl ??
    ((configuredBaseUrl) => configuredBaseUrl?.trim() || options.defaultBaseUrl);
  const resolveAigcBaseUrl =
    options.resolveAigcBaseUrl ?? ((baseUrl) => baseUrl.replace(/\/+$/u, ""));
  const resolveAuthConfig = (
    ctx: VideoGenerationProviderConfiguredContext,
  ): Parameters<typeof isProviderApiKeyConfigured>[0] | undefined => {
    const baseUrl = ctx.cfg?.models?.providers?.[options.providerId]?.baseUrl;
    if (options.credentialPolicy?.acceptsBaseUrl?.(baseUrl) === false) {
      return undefined;
    }
    return {
      provider: options.providerId,
      ...ctx,
      profileTypes: options.credentialPolicy ? ["api_key"] : undefined,
      acceptsApiKey: options.credentialPolicy?.acceptsApiKey,
    };
  };

  return {
    id: options.providerId,
    label: options.label,
    defaultModel: DEFAULT_DASHSCOPE_WAN_VIDEO_MODEL,
    models: [...DASHSCOPE_WAN_VIDEO_MODELS],
    catalogByModel: DASHSCOPE_WAN_VIDEO_CATALOG_BY_MODEL,
    resolveModelCapabilities: ({ model, inputImageRoles }) =>
      resolveDashscopeWanVideoModelCapabilities(model, inputImageRoles?.length),
    isConfigured: (ctx) => {
      const authConfig = resolveAuthConfig(ctx);
      return authConfig ? isProviderApiKeyConfigured(authConfig) : false;
    },
    isConfiguredAsync: async (ctx) => {
      const authConfig = resolveAuthConfig(ctx);
      return authConfig ? isProviderApiKeyConfiguredAsync(authConfig) : false;
    },
    capabilities: DASHSCOPE_WAN_VIDEO_CAPABILITIES,
    async generateVideo(req): Promise<VideoGenerationResult> {
      const providerConfig = req.cfg?.models?.providers?.[options.providerId];
      if (options.credentialPolicy?.acceptsBaseUrl?.(providerConfig?.baseUrl) === false) {
        throw new Error(options.credentialPolicy.unsupportedMessage);
      }
      const auth = await resolveApiKeyForProvider({
        provider: options.providerId,
        cfg: req.cfg,
        agentDir: req.agentDir,
        store: req.authStore,
      });
      if (!auth.apiKey) {
        throw new Error(`${options.apiKeyLabel ?? options.label} API key missing`);
      }
      if (options.credentialPolicy?.acceptsApiKey(auth.apiKey) === false) {
        throw new Error(options.credentialPolicy.unsupportedMessage);
      }

      const requestBaseUrl = resolveRequestBaseUrl(providerConfig?.baseUrl);
      const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
        resolveProviderHttpRequestConfig({
          baseUrl: requestBaseUrl,
          defaultBaseUrl: options.defaultBaseUrl,
          defaultHeaders: {
            Authorization: `Bearer ${auth.apiKey}`,
            "Content-Type": "application/json",
            "X-DashScope-Async": "enable",
          },
          provider: options.providerId,
          capability: "video",
          transport: "http",
          request: sanitizeConfiguredModelProviderRequest(providerConfig?.request),
        });
      const aigcBaseUrl = resolveAigcBaseUrl(baseUrl);

      return await runDashscopeVideoGenerationTask({
        providerLabel: options.taskLabel,
        model: req.model?.trim() || DEFAULT_DASHSCOPE_WAN_VIDEO_MODEL,
        req,
        url: `${aigcBaseUrl}/api/v1/services/aigc/video-generation/video-synthesis`,
        headers,
        baseUrl: aigcBaseUrl,
        fetchFn: fetch,
        allowPrivateNetwork,
        dispatcherPolicy,
        defaultTimeoutMs:
          clampPositiveTimerTimeoutMs(req.timeoutMs) ??
          asSafeIntegerInRange(req.cfg?.timeouts?.[VIDEO_TIMEOUT_KEY], {
            min: 1,
            max: MAX_TIMER_TIMEOUT_MS,
          }) ??
          resolveTimeoutMs(VIDEO_TIMEOUT_KEY, DEFAULT_VIDEO_GENERATION_TIMEOUT_MS),
      });
    },
  };
}

export {
  DASHSCOPE_WAN_VIDEO_CAPABILITIES,
  DASHSCOPE_WAN_VIDEO_MODELS,
  DEFAULT_DASHSCOPE_WAN_VIDEO_MODEL,
  DEFAULT_VIDEO_GENERATION_DURATION_SECONDS,
  DEFAULT_VIDEO_GENERATION_TIMEOUT_MS,
  DEFAULT_VIDEO_RESOLUTION_TO_SIZE,
  buildDashscopeVideoGenerationInput,
  buildDashscopeVideoGenerationParameters,
  downloadDashscopeGeneratedVideos,
  extractDashscopeVideoUrls,
  pollDashscopeVideoTaskUntilComplete,
  resolveVideoGenerationReferenceUrls,
  runDashscopeVideoGenerationTask,
} from "../video-generation/dashscope-compatible.js";
