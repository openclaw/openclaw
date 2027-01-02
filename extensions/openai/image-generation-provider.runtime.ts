import path from "node:path";
import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type {
  ImageGenerationRequest,
  ImageGenerationProvider,
  ImageGenerationResult,
} from "openclaw/plugin-sdk/image-generation";
import { extensionForMime } from "openclaw/plugin-sdk/media-mime";
import { splitTrailingAuthProfile } from "openclaw/plugin-sdk/model-ref-parse";
import { resolveIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import type { AuthProfileStore } from "openclaw/plugin-sdk/provider-auth";
import type { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "openclaw/plugin-sdk/provider-onboard";
import { hasConfiguredSecretInput } from "openclaw/plugin-sdk/secret-input";
import { isPrivateNetworkOptInEnabled } from "openclaw/plugin-sdk/ssrf-policy";
import { filterStringRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  canonicalizeCodexResponsesBaseUrl,
  isOpenAICodexBaseUrl,
  OPENAI_CODEX_RESPONSES_BASE_URL,
  resolveConfiguredOpenAIImageBaseUrl,
  resolveConfiguredOpenAIImageModel,
} from "./base-url.js";
import { OPENAI_CODEX_DEFAULT_MODEL } from "./default-models.js";
import {
  annotateDirectImageAuthFailure,
  sanitizeLogValue,
} from "./image-generation-diagnostics.js";
import { isValidFlexibleOpenAIImageSize } from "./image-generation-models.js";
import type { OpenAIImageModelAuth } from "./image-generation-provider.js";
import {
  DEFAULT_OUTPUT_MIME,
  resolveOpenAIImageOptions,
  resolveOpenAIImageRequestModel,
  resolveOpenAIImageRequestSize,
  resolveOutputMime,
} from "./image-generation-request-options.js";
import { OPENAI_CHATGPT_MODERN_MODEL_IDS } from "./model-route-contract.js";
import { resolveModelAuthPolicy } from "./provider-policy-api.js";

const DEFAULT_OPENAI_IMAGE_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_OPENAI_CODEX_IMAGE_BASE_URL = OPENAI_CODEX_RESPONSES_BASE_URL;
const OPENAI_MODEL_REF_PREFIX = "openai/";
const DEFAULT_OPENAI_CODEX_IMAGE_RESPONSES_MODEL = OPENAI_CODEX_DEFAULT_MODEL.slice(
  OPENAI_MODEL_REF_PREFIX.length,
);
const OPENAI_CODEX_IMAGE_INSTRUCTIONS = "You are an image generation assistant.";
const DEFAULT_OPENAI_IMAGE_TIMEOUT_MS = 180_000;
const DEFAULT_AZURE_OPENAI_IMAGE_TIMEOUT_MS = 600_000;
const OPENAI_MAX_IMAGE_RESULTS = 4;
const MOCK_OPENAI_PROVIDER_ID = "mock-openai";

const AZURE_HOSTNAME_SUFFIXES = [
  ".openai.azure.com",
  ".services.ai.azure.com",
  ".cognitiveservices.azure.com",
] as const;

const DEFAULT_AZURE_OPENAI_API_VERSION = "2024-12-01-preview";

function resolveOpenAIImageTimeoutMs(
  timeoutMs: number | undefined,
  options?: { isAzure?: boolean },
): number {
  return (
    timeoutMs ??
    (options?.isAzure ? DEFAULT_AZURE_OPENAI_IMAGE_TIMEOUT_MS : DEFAULT_OPENAI_IMAGE_TIMEOUT_MS)
  );
}

function isPublicOpenAIImageBaseUrl(baseUrl: string): boolean {
  const parsed = URL.parse(baseUrl.trim());
  if (!parsed) {
    return false;
  }
  const pathName = parsed.pathname.replace(/\/+$/, "");
  return (
    parsed.protocol === "https:" &&
    parsed.hostname.toLowerCase() === "api.openai.com" &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.search === "" &&
    parsed.hash === "" &&
    pathName === "/v1"
  );
}

function isAzureOpenAIBaseUrl(baseUrl?: string): boolean {
  const hostname = URL.parse(baseUrl?.trim() ?? "")?.hostname.toLowerCase();
  return (
    hostname !== undefined && AZURE_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  );
}

function resolveAzureApiVersion(): string {
  return process.env.AZURE_OPENAI_API_VERSION?.trim() || DEFAULT_AZURE_OPENAI_API_VERSION;
}

function buildAzureImageUrl(
  rawBaseUrl: string,
  model: string,
  action: "generations" | "edits",
): string {
  const cleanBase = rawBaseUrl
    .replace(/\/+$/, "")
    .replace(/\/openai\/v1$/, "")
    .replace(/\/v1$/, "");
  return `${cleanBase}/openai/deployments/${model}/images/${action}?api-version=${resolveAzureApiVersion()}`;
}

function shouldAllowPrivateImageEndpoint(req: ImageGenerationRequest) {
  if (req.provider === MOCK_OPENAI_PROVIDER_ID) {
    return true;
  }
  if (isPrivateNetworkOptInEnabled(req.cfg?.browser?.ssrfPolicy)) {
    return true;
  }
  const baseUrl = resolveConfiguredOpenAIImageBaseUrl(req.cfg, req.model);
  if (!baseUrl.startsWith("http://127.0.0.1:") && !baseUrl.startsWith("http://localhost:")) {
    return false;
  }
  return process.env.OPENCLAW_QA_ALLOW_LOCAL_IMAGE_PROVIDER === "1";
}

async function resolveRequestAuthStore(
  req: { authStore?: AuthProfileStore; agentDir?: string },
  modelAuth: OpenAIImageModelAuth,
): Promise<AuthProfileStore | undefined> {
  if (req.authStore) {
    return req.authStore;
  }
  const agentDir = req.agentDir?.trim();
  if (!agentDir) {
    return undefined;
  }
  return modelAuth.ensureAuthProfileStoreAsync(agentDir, {
    allowKeychainPrompt: false,
  });
}

function hasOpenAIImageApiKeyProfile(
  store: AuthProfileStore | undefined,
  modelAuth: OpenAIImageModelAuth,
): boolean {
  if (!store) {
    return false;
  }
  const profileIds = modelAuth.listProfilesForProvider(store, "openai");
  if (profileIds.length === 0) {
    return false;
  }
  return profileIds.some((profileId) => store.profiles[profileId]?.type === "api_key");
}

function hasCodexResponseTransportProfileConfigured(
  store: AuthProfileStore | undefined,
  modelAuth: OpenAIImageModelAuth,
): boolean {
  if (!store) {
    return false;
  }
  return modelAuth.listProfilesForProvider(store, "openai").some((profileId) => {
    const credential = store.profiles[profileId];
    return (
      (credential?.type === "oauth" || credential?.type === "token") &&
      resolveModelAuthPolicy({
        provider: "openai",
        mode: credential.type,
        authFlow: credential.type === "oauth" ? credential.authFlow : undefined,
        capability: "image-generation",
      })?.compatible === true
    );
  });
}

function hasExplicitOpenAIImageApiKeyConfig(cfg: OpenClawConfig | undefined): boolean {
  const providerConfig = cfg?.models?.providers?.openai;
  return providerConfig?.apiKey !== undefined || providerConfig?.auth === "api-key";
}

function hasDirectOpenAIImageRoute(cfg: OpenClawConfig | undefined): boolean {
  return (
    isPublicOpenAIImageBaseUrl(resolveConfiguredOpenAIImageBaseUrl(cfg)) ||
    hasExplicitOpenAIImageApiKeyConfig(cfg) ||
    Boolean(process.env.OPENAI_API_KEY?.trim())
  );
}

function hasOpenAIImageProfileRoute(
  cfg: OpenClawConfig | undefined,
  authStore: AuthProfileStore | undefined,
  modelAuth: OpenAIImageModelAuth,
): boolean {
  return (
    hasOpenAIImageApiKeyProfile(authStore, modelAuth) ||
    (hasChatGPTImageRouteConfig(cfg) &&
      hasCodexResponseTransportProfileConfigured(authStore, modelAuth))
  );
}

function hasExplicitDirectOpenAIImageConfig(cfg: OpenClawConfig | undefined): boolean {
  const providerConfig = cfg?.models?.providers?.openai;
  if (!providerConfig) {
    return false;
  }
  return (
    hasExplicitOpenAIImageApiKeyConfig(cfg) ||
    providerConfig.headers !== undefined ||
    providerConfig.authHeader !== undefined ||
    providerConfig.request !== undefined ||
    (providerConfig.api !== undefined && providerConfig.api !== "openai-chatgpt-responses")
  );
}

function hasChatGPTImageRouteConfig(cfg: OpenClawConfig | undefined): boolean {
  const providerConfig = cfg?.models?.providers?.openai;
  return (
    isOpenAICodexBaseUrl(resolveConfiguredOpenAIImageBaseUrl(cfg)) ||
    providerConfig?.api === "openai-chatgpt-responses"
  );
}

function forceOpenAIImageApiKeyAuth(cfg: OpenClawConfig | undefined): OpenClawConfig | undefined {
  if (!hasExplicitOpenAIImageApiKeyConfig(cfg)) {
    return cfg;
  }
  const providerConfig = cfg?.models?.providers?.openai;
  if (!providerConfig) {
    return cfg;
  }
  return {
    ...cfg,
    models: {
      ...cfg?.models,
      providers: {
        ...cfg?.models?.providers,
        openai: {
          ...providerConfig,
          auth: "api-key",
        },
      },
    },
  };
}

function isCodexSubscriptionAuthMode(mode: unknown): boolean {
  return mode === "oauth" || mode === "token";
}

function isCodexImageTokenInvalidated(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const httpError = error as Error & {
    status?: unknown;
    errorCode?: unknown;
    errorBody?: unknown;
  };
  if (httpError.status !== 401) {
    return false;
  }
  return (
    httpError.errorCode === "token_invalidated" ||
    (typeof httpError.errorBody === "string" &&
      httpError.errorBody.includes("token_invalidated")) ||
    httpError.message.includes("token_invalidated")
  );
}

function inferImageUploadFileName(params: {
  fileName?: string;
  mimeType?: string;
  index: number;
}): string {
  const fileName = params.fileName?.trim();
  if (fileName) {
    return path.basename(fileName);
  }
  const mimeType = params.mimeType?.trim().toLowerCase() || DEFAULT_OUTPUT_MIME;
  const ext = extensionForMime(mimeType)?.slice(1) ?? "png";
  return `image-${params.index + 1}.${ext}`;
}

async function resolveOptionalImageAuth(
  req: ImageGenerationRequest,
  apiKeyOnly = false,
  refresh?: { profileId: string; signal?: AbortSignal },
) {
  const { resolveApiKeyForProvider } = await import("openclaw/plugin-sdk/provider-auth-runtime");
  try {
    return await resolveApiKeyForProvider({
      provider: "openai",
      capability: "image-generation",
      cfg: apiKeyOnly ? forceOpenAIImageApiKeyAuth(req.cfg) : req.cfg,
      agentDir: req.agentDir,
      store: req.authStore,
      // Recovery must stay on the profile that supplied the rejected token: without
      // lockedProfile the resolver may fall back to another OAuth account.
      ...(refresh
        ? {
            profileId: refresh.profileId,
            forceRefresh: true,
            lockedProfile: true,
            signal: refresh.signal,
          }
        : {}),
      ...(apiKeyOnly &&
      (!hasConfiguredSecretInput(
        req.cfg?.models?.providers?.openai?.apiKey,
        req.cfg?.secrets?.defaults,
      ) ||
        !isAzureOpenAIBaseUrl(resolveConfiguredOpenAIImageBaseUrl(req.cfg, req.model)))
        ? { credentialPrecedence: "env-first" }
        : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!message.startsWith('No API key found for provider "openai".')) {
      throw error;
    }
    return null;
  }
}

async function resolveCodexImageRetryModels({
  cfg,
  agent,
}: ImageGenerationRequest): Promise<string[]> {
  const { buildModelAliasIndex, resolveModelRefFromString } =
    await import("openclaw/plugin-sdk/agent-runtime");
  const selection = { cfg, agentId: agent?.id, defaultProvider: "openai" };
  const aliasIndex = buildModelAliasIndex(selection);
  const agentModel = agent ?? cfg.agents?.defaults?.model;
  const retryModels = new Set<string>();
  for (const ref of [
    resolveAgentModelPrimaryValue(agentModel),
    ...resolveAgentModelFallbackValues(agentModel),
  ]) {
    if (!ref) {
      continue;
    }
    const { model: modelRef } = splitTrailingAuthProfile(ref);
    const resolved = resolveModelRefFromString({ ...selection, aliasIndex, raw: ref });
    const qualified =
      resolved && (resolved.alias || OPENAI_CHATGPT_MODERN_MODEL_IDS.includes(modelRef))
        ? `${resolved.ref.provider}/${resolved.ref.model}`
        : modelRef;
    if (!qualified.startsWith(OPENAI_MODEL_REF_PREFIX)) {
      continue;
    }
    const modelId = qualified.slice(OPENAI_MODEL_REF_PREFIX.length);
    if (modelId && modelId !== DEFAULT_OPENAI_CODEX_IMAGE_RESPONSES_MODEL) {
      retryModels.add(modelId);
    }
  }
  return [...retryModels];
}

function isCodexModelUnavailableBody(body: string | undefined, model: string): boolean {
  if (!body) {
    return false;
  }
  try {
    const payload: unknown = JSON.parse(body);
    return (
      typeof payload === "object" &&
      payload !== null &&
      "detail" in payload &&
      payload.detail ===
        `The '${model}' model is not supported when using Codex with a ChatGPT account.`
    );
  } catch {
    return false;
  }
}

async function generateOpenAICodexImage(params: {
  req: ImageGenerationRequest;
  apiKey: string;
  authMode?: unknown;
  // Retries only the rejected request after the caller refreshed the credentials,
  // so completed images and the selected Responses model survive the retry.
  recoverInvalidatedAuth?: () => Promise<{ apiKey: string; authMode?: unknown } | null>;
}): Promise<ImageGenerationResult> {
  const { req } = params;
  let apiKey = params.apiKey;
  let authMode = params.authMode;
  const timeoutMs = resolveOpenAIImageTimeoutMs(req.timeoutMs);
  const { createSubsystemLogger: createLogger } = await import("openclaw/plugin-sdk/logging-core");
  const model = resolveOpenAIImageRequestModel(req, {
    allowTransparentDefaultReroute: true,
  });
  const log = createLogger("image-generation/openai");
  log.info(
    `image auth selected: provider=openai mode=${sanitizeLogValue(
      authMode,
    )} transport=codex-responses requestedModel=${sanitizeLogValue(
      model,
    )} responsesModel=${DEFAULT_OPENAI_CODEX_IMAGE_RESPONSES_MODEL} timeoutMs=${timeoutMs}`,
  );
  const [
    {
      ProviderHttpError,
      assertOkOrThrowHttpError,
      postJsonRequest,
      resolveProviderHttpRequestConfig,
      sanitizeConfiguredModelProviderRequest,
    },
    { toImageDataUrl },
    { resolveClosestSize },
    { readCodexImageGenerationResponse },
  ] = await Promise.all([
    import("openclaw/plugin-sdk/provider-http"),
    import("openclaw/plugin-sdk/image-generation"),
    import("openclaw/plugin-sdk/media-generation-runtime"),
    import("./image-generation-codex-response.js"),
  ]);
  const inputImages = req.inputImages ?? [];
  const openAIProviderConfig = req.cfg?.models?.providers?.openai;
  const codexProviderConfig =
    openAIProviderConfig?.api === "openai-chatgpt-responses" ? openAIProviderConfig : undefined;
  const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
    resolveProviderHttpRequestConfig({
      baseUrl: canonicalizeCodexResponsesBaseUrl(codexProviderConfig?.baseUrl),
      defaultBaseUrl: DEFAULT_OPENAI_CODEX_IMAGE_BASE_URL,
      defaultHeaders: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "text/event-stream",
      },
      request: sanitizeConfiguredModelProviderRequest(codexProviderConfig?.request),
      provider: "openai",
      api: "openai-chatgpt-responses",
      capability: "image",
      transport: "http",
    });

  const count = resolveIntegerOption(req.count, 1, { min: 1, max: OPENAI_MAX_IMAGE_RESULTS });
  const sizeResolution = resolveOpenAIImageRequestSize(
    {
      model,
      requestedSize: req.size,
      applyNativeLimits: true,
    },
    resolveClosestSize,
  );
  const size = sizeResolution.size;
  headers.set("Content-Type", "application/json");
  const content: Array<Record<string, unknown>> = [
    { type: "input_text", text: req.prompt },
    ...inputImages.map((image) => ({
      type: "input_image",
      image_url: toImageDataUrl({ buffer: image.buffer, mimeType: image.mimeType }),
      detail: "auto",
    })),
  ];
  const requestImage = async (responsesModel: string): Promise<ImageGenerationResult> => {
    // Per-request header copy so a refreshed token cannot mutate an earlier request's headers.
    const requestHeaders = new Headers(headers);
    requestHeaders.set("Authorization", `Bearer ${apiKey}`);
    const requestResult = await postJsonRequest({
      url: `${baseUrl}/responses`,
      headers: requestHeaders,
      body: {
        model: responsesModel,
        input: [
          {
            role: "user",
            content,
          },
        ],
        instructions: OPENAI_CODEX_IMAGE_INSTRUCTIONS,
        tools: [
          {
            type: "image_generation",
            model,
            size,
            ...resolveOpenAIImageOptions(req),
          },
        ],
        tool_choice: { type: "image_generation" },
        stream: true,
        store: false,
      },
      timeoutMs,
      signal: req.signal,
      fetchFn: fetch,
      allowPrivateNetwork,
      ssrfPolicy: req.ssrfPolicy,
      dispatcherPolicy,
    });
    const { response, release } = requestResult;
    try {
      await assertOkOrThrowHttpError(response, "OpenAI Codex image generation failed");
      return await readCodexImageGenerationResponse(response, {
        model,
        ...resolveOutputMime(req.outputFormat),
      });
    } finally {
      await release();
    }
  };
  let retryResponsesModels: string[] | undefined;
  let responsesModel = DEFAULT_OPENAI_CODEX_IMAGE_RESPONSES_MODEL;
  let refreshAttempted = false;
  const results: ImageGenerationResult[] = [];
  for (let index = 0; index < count; index += 1) {
    for (;;) {
      try {
        results.push(await requestImage(responsesModel));
        break;
      } catch (error) {
        if (
          params.recoverInvalidatedAuth &&
          !refreshAttempted &&
          isCodexImageTokenInvalidated(error)
        ) {
          // Refresh once and replay only this request: images already generated in
          // this batch and the Responses model selected so far are kept.
          refreshAttempted = true;
          const recovered = await params.recoverInvalidatedAuth();
          if (!recovered) {
            throw error;
          }
          apiKey = recovered.apiKey;
          authMode = recovered.authMode;
          log.info(
            `codex image access token invalidated: refreshed credentials and retried request mode=${sanitizeLogValue(
              authMode,
            )}`,
          );
          continue;
        }
        if (
          !(error instanceof ProviderHttpError) ||
          error.status !== 400 ||
          !isCodexModelUnavailableBody(error.errorBody, responsesModel)
        ) {
          throw error;
        }
        retryResponsesModels ??= await resolveCodexImageRetryModels(req);
        const nextResponsesModel = retryResponsesModels.shift();
        if (!nextResponsesModel) {
          throw error;
        }
        log.info(
          `codex image responses model unavailable: responsesModel=${sanitizeLogValue(
            responsesModel,
          )} retryResponsesModel=${sanitizeLogValue(nextResponsesModel)}`,
        );
        responsesModel = nextResponsesModel;
      }
    }
  }
  const images = results.flatMap((result) => result.images);
  return {
    images: images.map((image, index) =>
      Object.assign({}, image, {
        fileName: `image-${index + 1}${extensionForMime(image.mimeType)}`,
      }),
    ),
    model,
    metadata: {
      ...sizeResolution.metadata,
      responses: results.map((result) => result.metadata).filter(Boolean),
    },
  };
}

export function buildOpenAIImageGenerationRuntime(
  modelAuth: OpenAIImageModelAuth,
): Required<Pick<ImageGenerationProvider, "isConfiguredAsync" | "generateImage">> {
  return {
    async isConfiguredAsync({ cfg, agentDir }) {
      const directRoute = hasDirectOpenAIImageRoute(cfg);
      const authStore = directRoute
        ? undefined
        : await resolveRequestAuthStore({ agentDir }, modelAuth);
      const configured = await modelAuth.isProviderApiKeyConfiguredAsync({
        provider: "openai",
        agentDir,
        cfg,
        store: authStore,
        capability: "image-generation",
      });
      return configured && (directRoute || hasOpenAIImageProfileRoute(cfg, authStore, modelAuth));
    },
    async generateImage(req) {
      const inputImages = req.inputImages ?? [];
      const isEdit = inputImages.length > 0;
      const rawBaseUrl = resolveConfiguredOpenAIImageBaseUrl(req.cfg, req.model);
      const publicOpenAIBaseUrl = isPublicOpenAIImageBaseUrl(rawBaseUrl);
      const chatGPTBaseUrl = isOpenAICodexBaseUrl(rawBaseUrl);
      const codexResponsesConfigured =
        req.cfg?.models?.providers?.openai?.api === "openai-chatgpt-responses";
      const explicitOpenAIApiKeyConfig = hasExplicitOpenAIImageApiKeyConfig(req.cfg);
      const explicitDirectOpenAIConfig =
        !chatGPTBaseUrl && !codexResponsesConfigured && hasExplicitDirectOpenAIImageConfig(req.cfg);
      const useCodexResponseTransportRoute =
        (publicOpenAIBaseUrl || chatGPTBaseUrl || codexResponsesConfigured) &&
        !explicitDirectOpenAIConfig &&
        hasCodexResponseTransportProfileConfigured(
          await resolveRequestAuthStore(req, modelAuth),
          modelAuth,
        );
      type ImageAuth = NonNullable<Awaited<ReturnType<typeof resolveApiKeyForProvider>>>;
      const generateCodexImageWithRefresh = async (auth: ImageAuth) => {
        if (!auth.apiKey) {
          throw new Error("OpenAI Codex OAuth missing");
        }
        const profileId = auth.profileId;
        return generateOpenAICodexImage({
          req,
          apiKey: auth.apiKey,
          authMode: auth.mode,
          recoverInvalidatedAuth:
            auth.mode === "oauth" && profileId
              ? async () => {
                  let refreshed: ImageAuth | null;
                  try {
                    refreshed = await resolveOptionalImageAuth(req, false, {
                      profileId,
                      signal: req.signal,
                    });
                  } catch {
                    // Cancellation during the refresh wait must surface as cancellation,
                    // not as the original 401; any other refresh failure keeps the
                    // original 401 as the reported error.
                    req.signal?.throwIfAborted();
                    return null;
                  }
                  if (
                    !refreshed?.apiKey ||
                    refreshed.apiKey === auth.apiKey ||
                    refreshed.profileId !== profileId
                  ) {
                    return null;
                  }
                  return { apiKey: refreshed.apiKey, authMode: refreshed.mode };
                }
              : undefined,
        });
      };
      let imageAuth: ImageAuth | null | undefined;
      if (explicitOpenAIApiKeyConfig) {
        const directAuth = await resolveOptionalImageAuth(req, true);
        imageAuth =
          directAuth?.apiKey && (directAuth.mode === undefined || directAuth.mode === "api-key")
            ? directAuth
            : null;
      }
      if (useCodexResponseTransportRoute) {
        const codexAuth = await resolveOptionalImageAuth(req);
        if (!codexAuth?.apiKey) {
          throw new Error("OpenAI Codex OAuth missing");
        }
        if (codexAuth.mode === "api-key") {
          imageAuth = codexAuth;
        } else {
          return generateCodexImageWithRefresh(codexAuth);
        }
      }

      if (imageAuth === undefined) {
        imageAuth = await resolveOptionalImageAuth(req);
      }
      if (
        !explicitDirectOpenAIConfig &&
        imageAuth?.apiKey &&
        isCodexSubscriptionAuthMode(imageAuth.mode)
      ) {
        if (publicOpenAIBaseUrl) {
          return generateCodexImageWithRefresh(imageAuth);
        }
        imageAuth = undefined;
      }
      if (!imageAuth?.apiKey) {
        if (!publicOpenAIBaseUrl) {
          throw new Error("OpenAI API key missing");
        }
        throw new Error("OpenAI API key or Codex OAuth missing");
      }
      const [
        {
          createProviderOperationDeadline,
          postJsonRequest,
          postMultipartRequest,
          resolveProviderHttpRequestConfig,
          sanitizeConfiguredModelProviderRequest,
        },
        { readOpenAIImageGenerationResponse },
        { resolveClosestSize, resolveGeneratedImageDownloadMaxBytes },
      ] = await Promise.all([
        import("openclaw/plugin-sdk/provider-http"),
        import("./image-generation-response.js"),
        import("openclaw/plugin-sdk/media-generation-runtime"),
      ]);
      const isAzure = isAzureOpenAIBaseUrl(rawBaseUrl);
      const openAIProviderConfig = req.cfg?.models?.providers?.openai;
      const configuredHeaders = new Headers();
      for (const source of [
        filterStringRecord(openAIProviderConfig?.headers),
        resolveConfiguredOpenAIImageModel(req.cfg, req.model)?.headers,
      ]) {
        for (const [name, value] of Object.entries(source ?? {})) {
          configuredHeaders.set(name, value);
        }
      }

      const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
        resolveProviderHttpRequestConfig({
          baseUrl: rawBaseUrl,
          defaultBaseUrl: DEFAULT_OPENAI_IMAGE_BASE_URL,
          allowPrivateNetwork: shouldAllowPrivateImageEndpoint(req),
          headers: configuredHeaders,
          request: sanitizeConfiguredModelProviderRequest(openAIProviderConfig?.request),
          api: openAIProviderConfig?.api,
          defaultHeaders: isAzure
            ? { "api-key": imageAuth.apiKey }
            : { Authorization: `Bearer ${imageAuth.apiKey}` },
          provider: "openai",
          capability: "image",
          transport: "http",
        });

      const model = resolveOpenAIImageRequestModel(req, {
        allowTransparentDefaultReroute: publicOpenAIBaseUrl,
      });
      const count = resolveIntegerOption(req.count, 1, { min: 1, max: OPENAI_MAX_IMAGE_RESULTS });
      const timeoutMs = resolveOpenAIImageTimeoutMs(req.timeoutMs, { isAzure });
      const operation = isEdit ? "OpenAI image edit" : "OpenAI image generation";
      const deadline = createProviderOperationDeadline({ timeoutMs, label: operation });
      const sizeResolution = isValidFlexibleOpenAIImageSize(model, req.size)
        ? { size: req.size }
        : resolveOpenAIImageRequestSize(
            {
              model,
              requestedSize: req.size,
              applyNativeLimits: publicOpenAIBaseUrl || isAzure,
            },
            resolveClosestSize,
          );
      const url = isAzure
        ? buildAzureImageUrl(rawBaseUrl, model, isEdit ? "edits" : "generations")
        : `${baseUrl}/images/${isEdit ? "edits" : "generations"}`;
      const body: Record<string, unknown> = {
        ...(!isAzure ? { model } : {}),
        prompt: req.prompt,
        n: count,
        size: sizeResolution.size,
        ...resolveOpenAIImageOptions(req),
        ...(req.providerOptions?.openai?.user !== undefined
          ? { user: req.providerOptions.openai.user }
          : {}),
      };
      const requestOptions = {
        url,
        headers: new Headers(headers),
        timeoutMs,
        signal: req.signal,
        fetchFn: fetch,
        allowPrivateNetwork,
        ssrfPolicy: req.ssrfPolicy,
        dispatcherPolicy,
      };
      const form = isEdit ? new FormData() : undefined;
      if (form) {
        for (const [key, value] of Object.entries(body)) {
          form.set(key, String(value));
        }
        for (const [index, image] of inputImages.entries()) {
          const mimeType = image.mimeType?.trim() || DEFAULT_OUTPUT_MIME;
          form.append(
            "image[]",
            new Blob([bufferToBlobPart(image.buffer)], { type: mimeType }),
            inferImageUploadFileName({ fileName: image.fileName, mimeType, index }),
          );
        }
        requestOptions.headers.delete("Content-Type");
      } else {
        requestOptions.headers.set("Content-Type", "application/json");
      }
      const requestResult = form
        ? await postMultipartRequest({ ...requestOptions, body: form })
        : await postJsonRequest({ ...requestOptions, body });
      const { response, release } = requestResult;
      try {
        const { images, usage } = await readOpenAIImageGenerationResponse(response, {
          operation,
          providerUrl: url,
          deadline,
          timeoutMs,
          signal: req.signal,
          maxImages: count,
          maxDownloads: OPENAI_MAX_IMAGE_RESULTS,
          maxBytes: resolveGeneratedImageDownloadMaxBytes(req.cfg),
          defaultMimeType: resolveOutputMime(req.outputFormat).mimeType,
          allowPrivateNetwork:
            isPrivateNetworkOptInEnabled(req.cfg?.browser?.ssrfPolicy) ||
            openAIProviderConfig?.request?.allowPrivateNetwork === true,
          ssrfPolicy: req.ssrfPolicy,
          dispatcherPolicy,
        }).catch((error: unknown) => {
          if (!response.ok) {
            annotateDirectImageAuthFailure(error, {
              url,
              authMode: imageAuth.mode,
              authSource: imageAuth.source,
              authOverridden: isAzure
                ? requestOptions.headers.get("api-key") !== imageAuth.apiKey
                : requestOptions.headers.get("authorization") !== `Bearer ${imageAuth.apiKey}`,
              explicitDirectRoute: explicitDirectOpenAIConfig,
            });
          }
          throw error;
        });

        const metadata = usage ? { ...sizeResolution.metadata, usage } : sizeResolution.metadata;
        return {
          images,
          model,
          ...(metadata ? { metadata } : {}),
        };
      } finally {
        await release();
      }
    },
  };
}
