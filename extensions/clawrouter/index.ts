import { loadBundledEntryExportSync } from "openclaw/plugin-sdk/channel-entry-contract";
import { withTrustedEnvProxyGuardedFetchMode } from "openclaw/plugin-sdk/fetch-runtime";
import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderResolveDynamicModelContext,
  ProviderThinkingProfile,
  AnyAgentTool,
  ProviderNormalizeToolSchemasContext,
  ProviderToolSchemaDiagnostic,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import {
  buildProviderToolCompatFamilyHooks,
  findUnsupportedSchemaKeywords,
  SCHEMA_MAP_KEYS,
  SCHEMA_NESTED_KEYS,
} from "openclaw/plugin-sdk/provider-tools";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedHostname,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { asOptionalRecord as readRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { clawrouterMediaUnderstandingProvider } from "./audio-transcription.js";
import { normalizeClawRouterApiBaseUrl, normalizeClawRouterRootUrl } from "./base-url.js";
import type { createClawRouterConverseStream } from "./converse-stream.js";
import { buildClawRouterDecisionProvider } from "./decision-provider.js";
import { clawrouterEmbeddingProvider } from "./embedding-provider.js";
import { buildClawRouterImageGenerationProvider } from "./image-generation-provider.js";
import { listClawRouterImageModelCatalog } from "./image-model-catalog.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { parseClawRouterPool, type ClawRouterPoolResult } from "./pool.js";
import {
  buildClawRouterProviderConfig,
  ClawRouterCatalogRefusal,
  CLAWROUTER_CATALOG_UNAVAILABLE_CODE,
  CLAWROUTER_MODEL_NOT_OFFERED_CODE,
  CLAWROUTER_POOL_UNAVAILABLE_CODE,
  decisionCapabilities,
  CLAWROUTER_REASONING_EFFORT_LEVELS,
  isClawRouterCatalogRefusal,
  normalizeClawRouterReasoningEfforts,
  normalizeClawRouterResolvedModel,
} from "./provider-catalog.js";
import {
  prepareModelProfileExtraParams,
  resolveFastModeSupport,
  resolveModelProfileClasses,
  resolveNativeWebSearch,
  resolveServiceTiers,
} from "./provider-policy-api.js";
import { buildClawRouterSpeechProvider } from "./speech-provider.js";
import type { resolveOpenCodeProxyTurnState, wrapClawRouterStream } from "./stream-runtime.js";
import { fetchClawRouterUsage } from "./usage.js";
import { createClawRouterWebSearchProvider } from "./web-search-provider.js";

const PERPLEXITY_UNSUPPORTED_SCHEMA_KEYWORDS = new Set([
  "patternProperties",
  "additionalProperties",
]);

const UPSTREAM_SPEND_CODES = new Set([
  "api_key_spend_limit_exceeded",
  "credit_balance_exhausted",
  "insufficient_quota",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
]);

function stripRetryTiming(message: string): string {
  return message.replace(/; Retry-After: (?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|Infinity) seconds$/i, "");
}

function isUpstreamSpendDenial(code: string | undefined, message: string): boolean {
  if (code && code !== "429" && code !== "rate_limit_error") {
    return UPSTREAM_SPEND_CODES.has(code);
  }
  try {
    const envelope = stripRetryTiming(message).replace(/^429(?:\s+|:\s*)/, "");
    const body = readRecord(JSON.parse(envelope));
    const error = readRecord(body?.error);
    if (typeof error?.code === "string") {
      return UPSTREAM_SPEND_CODES.has(error.code);
    }
    const reason = readRecord(error?.details)?.error_code;
    return reason === "credits_required" || reason === "enforced_spend_limit_reached";
  } catch {
    return false;
  }
}

function wrapClawRouterProviderStream(ctx: ProviderWrapStreamFnContext) {
  if (!ctx.streamFn) {
    return undefined;
  }
  return loadBundledEntryExportSync<typeof wrapClawRouterStream>(import.meta.url, {
    specifier: "./stream-runtime.js",
    exportName: "wrapClawRouterStream",
  })(ctx, ctx.streamFn);
}

function isObjectType(type: unknown): boolean {
  return type === "object" || (Array.isArray(type) && type.includes("object"));
}

function normalizeSchemaMap(value: unknown): unknown {
  const record = readRecord(value);
  if (!record) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, schema]) => [key, normalizePerplexitySchema(schema)]),
  );
}

function normalizePerplexitySchema(value: object): object;
function normalizePerplexitySchema(value: unknown): unknown;
function normalizePerplexitySchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizePerplexitySchema);
  }
  const record = readRecord(value);
  if (!record) {
    return value;
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    if (PERPLEXITY_UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) {
      continue;
    }
    normalized[key] = SCHEMA_MAP_KEYS.has(key)
      ? normalizeSchemaMap(child)
      : SCHEMA_NESTED_KEYS.has(key)
        ? normalizePerplexitySchema(child)
        : child;
  }
  if (isObjectType(normalized.type) && !("properties" in normalized)) {
    normalized.properties = {};
  }
  return normalized;
}

function findObjectSchemasMissingProperties(schema: unknown, path: string): string[] {
  if (Array.isArray(schema)) {
    return schema.flatMap((child, index) =>
      findObjectSchemasMissingProperties(child, `${path}[${index}]`),
    );
  }
  const record = readRecord(schema);
  if (!record) {
    return [];
  }
  const violations =
    isObjectType(record.type) && !("properties" in record) ? [`${path}.properties`] : [];
  for (const [key, child] of Object.entries(record)) {
    if (PERPLEXITY_UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) {
      continue;
    }
    if (SCHEMA_MAP_KEYS.has(key)) {
      const schemas = readRecord(child);
      if (schemas) {
        for (const [name, nestedSchema] of Object.entries(schemas)) {
          violations.push(
            ...findObjectSchemasMissingProperties(nestedSchema, `${path}.${key}.${name}`),
          );
        }
      }
      continue;
    }
    if (SCHEMA_NESTED_KEYS.has(key)) {
      violations.push(...findObjectSchemasMissingProperties(child, `${path}.${key}`));
    }
  }
  return violations;
}

const MAX_BYTES = 1024 * 1024;
const unavailable = (): ClawRouterPoolResult => ({
  status: "unavailable",
  message: "Couldn’t load ClawRouter pool status. Select Refresh to try again.",
});
const unsupported = (): ClawRouterPoolResult => ({
  status: "unsupported",
  message: "This ClawRouter deployment doesn’t provide pool status.",
});

async function readJson(response: Response, timeoutMs: number): Promise<unknown> {
  const bytes = await readResponseWithLimit(response, MAX_BYTES, { chunkTimeoutMs: timeoutMs });
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

const PROVIDER_ID = "clawrouter";
const ENV_VAR = "CLAWROUTER_API_KEY";

const mistralReplay = buildProviderReplayFamilyHooks({ family: "mistral" });
const openAiReplay = buildProviderReplayFamilyHooks({
  family: "openai-compatible",
  dropReasoningFromHistory: false,
});
const anthropicReplay = buildProviderReplayFamilyHooks({
  family: "native-anthropic-by-model",
});
const googleReplay = buildProviderReplayFamilyHooks({ family: "google-gemini" });
const openAiTools = buildProviderToolCompatFamilyHooks("openai");
const deepSeekTools = buildProviderToolCompatFamilyHooks("deepseek");
const geminiTools = buildProviderToolCompatFamilyHooks("gemini");
const perplexityTools = {
  normalizeToolSchemas(ctx: ProviderNormalizeToolSchemasContext): AnyAgentTool[] {
    return ctx.tools.map((tool) => {
      if (!tool.parameters || typeof tool.parameters !== "object") {
        return tool;
      }
      return {
        ...tool,
        parameters: normalizePerplexitySchema(tool.parameters),
      };
    });
  },
  inspectToolSchemas(ctx: ProviderNormalizeToolSchemasContext): ProviderToolSchemaDiagnostic[] {
    return ctx.tools.flatMap((tool, toolIndex) => {
      const path = `${tool.name}.parameters`;
      const violations = [
        ...findUnsupportedSchemaKeywords(
          tool.parameters,
          path,
          PERPLEXITY_UNSUPPORTED_SCHEMA_KEYWORDS,
        ),
        ...findObjectSchemasMissingProperties(tool.parameters, path),
      ];
      return violations.length > 0 ? [{ toolName: tool.name, toolIndex, violations }] : [];
    });
  },
};

function resolveClawRouterThinkingProfile(
  ctx: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile | undefined {
  const efforts = normalizeClawRouterReasoningEfforts(ctx.compat?.supportedReasoningEfforts);
  if (!efforts) {
    return undefined;
  }
  const supported = new Set(efforts);
  const levels: Array<ProviderThinkingProfile["levels"][number]> =
    CLAWROUTER_REASONING_EFFORT_LEVELS.filter(([effort]) => supported.has(effort)).map(
      ([, id]) => ({ id }),
    );
  const runtime = ctx.agentRuntime?.trim().toLowerCase();
  if (
    levels.some((level) => level.id === "max") &&
    (runtime === "openclaw" || runtime === "auto")
  ) {
    levels.push({ id: "ultra" });
  }
  return { levels };
}

function configuredBaseUrl(
  config: ProviderResolveDynamicModelContext["config"],
): string | undefined {
  return config?.models?.providers?.[PROVIDER_ID]?.baseUrl;
}

function resolveToolFamily(modelId: string) {
  const normalized = modelId.toLowerCase();
  if (normalized.startsWith("deepseek/")) {
    return deepSeekTools;
  }
  if (normalized.startsWith("google/")) {
    return geminiTools;
  }
  if (normalized.startsWith("perplexity/")) {
    return perplexityTools;
  }
  return openAiTools;
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "ClawRouter",
  description: "Managed multi-provider model routing and quotas",
  manifest,
  register(api) {
    api.registerSpeechProvider(buildClawRouterSpeechProvider);
    api.registerEmbeddingProvider(clawrouterEmbeddingProvider);
    api.registerWebSearchProvider(createClawRouterWebSearchProvider());
    api.registerMediaUnderstandingProvider(clawrouterMediaUnderstandingProvider);
    api.registerDecisionProvider(buildClawRouterDecisionProvider());
    api.registerImageGenerationProvider(buildClawRouterImageGenerationProvider());
    api.registerModelCatalogProvider({
      provider: "clawrouter",
      kinds: ["image_generation"],
      liveCatalog: listClawRouterImageModelCatalog,
    });
    api.registerGatewayMethod(
      "clawrouter.pool.get",
      async (request) => {
        const config = request.context.getRuntimeConfig();
        const signal = request.signal;
        const current = () => {
          signal?.throwIfAborted();
          request.client?.connectionSignal?.throwIfAborted();
          if (request.hasCurrentClientAuthority?.() === false) {
            throw new Error("Retired pool request");
          }
        };
        let result: ClawRouterPoolResult;
        try {
          current();
          const { resolveApiKeyForProvider } =
            await import("openclaw/plugin-sdk/provider-auth-runtime");
          let token: string | undefined;
          try {
            token = (
              await resolveApiKeyForProvider({
                provider: "clawrouter",
                cfg: config,
                signal,
              })
            )?.apiKey;
          } catch {}
          current();
          if (!token) {
            result = {
              status: "not_configured",
              message:
                "No ClawRouter API key is available. Ask an admin to add one in Settings → Models.",
            };
          } else {
            const baseUrl = normalizeClawRouterRootUrl(
              config.models?.providers?.clawrouter?.baseUrl,
            );
            const timeoutMs = resolveTimeoutMs("plugin.clawrouter.pool-status", 10_000, config);
            const { response, release } = await fetchWithSsrFGuard(
              withTrustedEnvProxyGuardedFetchMode({
                url: `${baseUrl}/v1/pool`,
                init: { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } },
                timeoutMs,
                signal,
                policy: ssrfPolicyFromHttpBaseUrlAllowedHostname(baseUrl),
                auditContext: "clawrouter.pool",
              }),
            );
            try {
              if (response.status === 401 || response.status === 403) {
                result = {
                  status: "unauthorized",
                  message:
                    "ClawRouter rejected the API key. Ask an admin to replace the key OpenClaw uses.",
                };
              } else if (response.status === 404) {
                const body = readRecord(await readJson(response, timeoutMs).catch(() => undefined));
                const error = readRecord(body?.error);
                result =
                  body?.code === "pool_status_hidden" ||
                  error?.code === "pool_status_hidden" ||
                  body?.error === "pool_status_hidden"
                    ? {
                        status: "hidden",
                        message: "Ask your ClawRouter admin to enable pool status for this policy.",
                      }
                    : unsupported();
              } else if (response.status === 405) {
                result = unsupported();
              } else if (!response.ok) {
                result = unavailable();
              } else {
                const pool = parseClawRouterPool(await readJson(response, timeoutMs));
                result = pool ? { status: "ok", pool } : unavailable();
              }
            } finally {
              void response.body?.cancel().catch(() => undefined);
              await release();
            }
          }
          current();
        } catch {
          result = unavailable();
        }
        request.respond(true, result);
      },
      { scope: "operator.read" },
    );
  },
  provider() {
    const unreachableCatalogs = new Map<string, Promise<unknown> | undefined>();
    return {
      label: "ClawRouter",
      docsPath: "/providers/clawrouter",
      classifyFailoverReason: ({ provider, status, code, errorMessage }) => {
        if (
          status === 429 &&
          provider?.trim().toLowerCase() === PROVIDER_ID &&
          isUpstreamSpendDenial(code, errorMessage)
        ) {
          return "route_unavailable";
        }
        if (code === CLAWROUTER_MODEL_NOT_OFFERED_CODE) {
          return "model_not_found";
        }
        if (code === CLAWROUTER_CATALOG_UNAVAILABLE_CODE) {
          return "route_unavailable";
        }
        if (code === CLAWROUTER_POOL_UNAVAILABLE_CODE && status === undefined) {
          return "route_unavailable";
        }
        if (provider?.trim().toLowerCase() !== PROVIDER_ID) {
          return undefined;
        }
        if (status === 402 || status === 403) {
          const routeCodes =
            status === 402
              ? ["provider_budget_exhausted"]
              : ["model_not_allowed", "oauth_not_allowed_for_organization"];
          if (code && routeCodes.includes(code)) {
            return "route_unavailable";
          }
          if (code === undefined || code === String(status)) {
            try {
              const prefix = status === 402 ? /^402(?:\s+|:\s*)/ : /^403(?:\s+|:\s*)/;
              const body = readRecord(
                JSON.parse(stripRetryTiming(errorMessage).replace(prefix, "")),
              );
              const error = readRecord(body?.error);
              const errorCode = error?.code ?? readRecord(error?.details)?.error_code;
              if (typeof errorCode === "string" && routeCodes.includes(errorCode)) {
                return "route_unavailable";
              }
            } catch {}
          }
        }
        return status === 400 && /\bcredit balance is too low\b/i.test(errorMessage)
          ? "route_unavailable"
          : undefined;
      },
      manifestAuth: {
        async selectModel(ctx, apiKey) {
          const progress = ctx.prompter.progress(
            "Loading models available to your ClawRouter key…",
          );
          const provider = ctx.config.models?.providers?.[PROVIDER_ID];
          const catalog = await buildClawRouterProviderConfig({
            apiKey,
            discoveryApiKey: apiKey,
            baseUrl: provider?.baseUrl,
            timeoutMs:
              provider?.timeoutSeconds === undefined ? undefined : provider.timeoutSeconds * 1_000,
            signal: ctx.signal,
          })
            .catch(() => undefined)
            .finally(() => progress.stop());
          ctx.signal?.throwIfAborted();
          ctx.assertCurrent?.();
          if (!catalog) {
            return {
              error:
                "Could not load ClawRouter models. Check the connection and key, then retry or choose another provider.",
            };
          }
          const options = catalog.models
            .filter(
              (model) =>
                model.inference?.chat !== false && model.inference?.chatEvidence !== "unlikely",
            )
            .map(({ id }) => ({ value: `${PROVIDER_ID}/${id}`, label: id }));
          if (!options.length) {
            return {
              error:
                "This ClawRouter key has no available chat models. Use a key with chat access or choose another provider.",
            };
          }
          return options.length === 1
            ? options[0]!.value
            : await ctx.prompter.select({ message: "ClawRouter model", searchable: true, options });
        },
        hint: "Credential-scoped access to approved models and budgets",
        noteTitle: "ClawRouter",
        noteMessage: [
          "Use the proxy key issued by your ClawRouter administrator.",
          "OpenClaw discovers only the models granted to that key.",
        ].join("\n"),
      },
      catalog: {
        order: "simple",
        run: async (ctx) => {
          const auth = ctx.resolveProviderAuth(PROVIDER_ID);
          let discoveryApiKey = auth.discoveryApiKey;
          if (!discoveryApiKey) {
            const { isProviderAuthError, resolveApiKeyForProvider } =
              await import("openclaw/plugin-sdk/provider-auth-runtime");
            try {
              discoveryApiKey = (
                await resolveApiKeyForProvider({
                  provider: PROVIDER_ID,
                  cfg: ctx.config,
                  ...(ctx.agentDir ? { agentDir: ctx.agentDir } : {}),
                  ...(ctx.workspaceDir ? { workspaceDir: ctx.workspaceDir } : {}),
                  ...(auth.profileId ? { profileId: auth.profileId, lockedProfile: true } : {}),
                })
              )?.apiKey;
            } catch (error) {
              if (isProviderAuthError(error, "missing-provider-auth")) {
                return null;
              }
              throw error;
            }
          }
          const apiKey = auth.apiKey ?? discoveryApiKey;
          if (!apiKey || !discoveryApiKey) {
            return null;
          }
          return {
            provider: await buildClawRouterProviderConfig({
              apiKey,
              discoveryApiKey,
              baseUrl: configuredBaseUrl(ctx.config),
            }),
          };
        },
      },
      augmentModelCatalog: ({ entries }) =>
        entries
          .filter(
            ({ provider, id, api }) =>
              provider === PROVIDER_ID && id === "openai/gpt-6-luna" && api === "openai-responses",
          )
          .map((entry) =>
            Object.assign({}, entry, {
              inference: { ...decisionCapabilities, chat: entry.inference?.chat ?? true },
            }),
          ),
      preferRuntimeResolvedModel: () => true,
      prepareDynamicModel: async (ctx) => {
        const { resolveApiKeyForProvider } =
          await import("openclaw/plugin-sdk/provider-auth-runtime");
        const apiKey = (
          await resolveApiKeyForProvider({
            provider: PROVIDER_ID,
            cfg: ctx.config,
            ...(ctx.agentDir ? { agentDir: ctx.agentDir } : {}),
            ...(ctx.workspaceDir ? { workspaceDir: ctx.workspaceDir } : {}),
            ...(ctx.authProfileId ? { profileId: ctx.authProfileId, lockedProfile: true } : {}),
          })
        )?.apiKey;
        if (!apiKey) {
          return undefined;
        }
        const baseUrl = ctx.providerConfig?.baseUrl ?? configuredBaseUrl(ctx.config);
        const registered = ctx.modelRegistry?.find(PROVIDER_ID, ctx.modelId);
        const modelApi = ctx.providerConfig?.models?.find((model) => model.id === ctx.modelId)?.api;
        const usePublishedRoute = () => {
          if (!ctx.modelId.startsWith("anthropic/") || modelApi === "anthropic-messages") {
            return undefined;
          }
          const retained = registered && normalizeClawRouterResolvedModel(registered);
          if (retained) {
            return retained;
          }
          throw new ClawRouterCatalogRefusal(
            `ClawRouter cannot verify a route for ${ctx.modelId}. Refresh ClawRouter models or select an available model before retrying.`,
            CLAWROUTER_CATALOG_UNAVAILABLE_CODE,
          );
        };
        const loadCatalog = () =>
          buildClawRouterProviderConfig({
            apiKey,
            discoveryApiKey: apiKey,
            baseUrl,
            requestedModelId: ctx.modelId,
            requestedModelApi: modelApi ?? registered?.api ?? ctx.providerConfig?.api,
          });
        const scope = JSON.stringify([normalizeClawRouterRootUrl(baseUrl), apiKey]);
        if (unreachableCatalogs.has(scope)) {
          if (!unreachableCatalogs.get(scope)) {
            unreachableCatalogs.set(
              scope,
              loadCatalog().then(
                () => unreachableCatalogs.delete(scope),
                (error: unknown) =>
                  isClawRouterCatalogRefusal(error)
                    ? unreachableCatalogs.delete(scope)
                    : unreachableCatalogs.set(scope, undefined),
              ),
            );
          }
          return usePublishedRoute();
        }
        const providerConfig = await loadCatalog().catch(async (error: unknown) => {
          if (isClawRouterCatalogRefusal(error)) {
            throw error;
          }
          unreachableCatalogs.set(scope, undefined);
          const { createSubsystemLogger } = await import("openclaw/plugin-sdk/runtime-env");
          createSubsystemLogger("clawrouter").warn(
            `catalog refresh failed for ${ctx.modelId}: ${String(error)}`,
          );
          return undefined;
        });
        const model = providerConfig?.models.find((entry) => entry.id === ctx.modelId);
        if (!providerConfig || !model) {
          return usePublishedRoute();
        }
        const route = {
          api: model.api ?? providerConfig.api,
          baseUrl: model.baseUrl ?? providerConfig.baseUrl,
        };
        const runtimeModel = {
          ...model,
          ...route,
          provider: PROVIDER_ID,
          [Symbol.for("openclaw.internal.endpoint-input.v1")]: {
            ...route,
            modalities: model.input,
          },
          input: model.input.filter(
            (entry): entry is "text" | "image" => entry === "text" || entry === "image",
          ),
        };
        return normalizeClawRouterResolvedModel(runtimeModel) ?? runtimeModel;
      },
      normalizeConfig: ({ providerConfig }) => {
        const baseUrl = normalizeClawRouterApiBaseUrl(providerConfig.baseUrl);
        return baseUrl !== providerConfig.baseUrl ? { ...providerConfig, baseUrl } : undefined;
      },
      normalizeResolvedModel: ({ model }) => normalizeClawRouterResolvedModel(model),
      resolveRequestOutputTokens: (model, options, transportLimit) => {
        if (model.api === "openai-completions") {
          return transportLimit;
        }
        return model.api === "bedrock-converse-stream" && !model.reasoning
          ? options.maxTokens
          : undefined;
      },
      createStreamFn: (ctx) =>
        ctx.model.api === "bedrock-converse-stream"
          ? loadBundledEntryExportSync<typeof createClawRouterConverseStream>(import.meta.url, {
              specifier: "./converse-stream.js",
              exportName: "createClawRouterConverseStream",
            })(ctx)
          : undefined,
      resolveModelProfileClasses,
      prepareModelProfileExtraParams,
      resolveFastModeSupport,
      resolveServiceTiers,
      resolveNativeWebSearch,
      wrapSimpleCompletionStreamFn: (ctx) =>
        wrapClawRouterProviderStream({ ...ctx, nativeWebSearchAllowedByToolPolicy: false }),
      wrapStreamFn: wrapClawRouterProviderStream,
      resolveTransportTurnState: (ctx) => {
        if (!ctx.model || ctx.transport !== "stream") {
          return undefined;
        }
        return loadBundledEntryExportSync<typeof resolveOpenCodeProxyTurnState>(import.meta.url, {
          specifier: "./stream-runtime.js",
          exportName: "resolveOpenCodeProxyTurnState",
        })(ctx);
      },
      buildReplayPolicy: (ctx) => {
        if (ctx.modelApi === "openai-completions" && ctx.modelId?.startsWith("mistral/")) {
          return mistralReplay.buildReplayPolicy?.(ctx);
        }
        if (ctx.modelApi === "anthropic-messages" || ctx.modelApi === "bedrock-converse-stream") {
          return anthropicReplay.buildReplayPolicy?.(ctx);
        }
        if (ctx.modelApi === "google-generative-ai") {
          return googleReplay.buildReplayPolicy?.(ctx);
        }
        return openAiReplay.buildReplayPolicy?.(ctx);
      },
      sanitizeReplayHistoryAsync: (ctx) =>
        ctx.modelApi === "google-generative-ai"
          ? googleReplay.sanitizeReplayHistoryAsync?.(ctx)
          : undefined,
      resolveReasoningOutputMode: ({ modelApi }) =>
        modelApi === "google-generative-ai" ? "native" : undefined,
      resolveThinkingProfile: resolveClawRouterThinkingProfile,
      normalizeToolSchemas: (ctx) => resolveToolFamily(ctx.modelId ?? "").normalizeToolSchemas(ctx),
      inspectToolSchemas: (ctx) => resolveToolFamily(ctx.modelId ?? "").inspectToolSchemas(ctx),
      isModernModelRef: () => true,
      resolveUsageAuth: async (ctx) => {
        const apiKey = (
          await ctx.resolveApiKeyCandidatesFromConfigAndStore?.({
            envDirect: [ctx.env[ENV_VAR]],
          })
        )?.[0];
        return apiKey ? { token: apiKey } : null;
      },
      fetchUsageSnapshot: async (ctx) =>
        await fetchClawRouterUsage({
          token: ctx.token,
          baseUrl: configuredBaseUrl(ctx.config),
          timeoutMs: ctx.timeoutMs,
          signal: ctx.signal,
        }),
    };
  },
});
