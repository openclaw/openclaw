import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import type {
  ProviderAuthContext,
  ProviderAuthResult,
  ProviderAuthMethod,
  ProviderAuthMethodNonInteractiveContext,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  applyAuthProfileConfig,
  buildApiKeyCredential,
  captureProviderApiKey,
  normalizeOptionalSecretInput,
  persistProviderApiKey,
} from "openclaw/plugin-sdk/provider-auth-api-key";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import {
  buildProviderReplayFamilyHooks,
  resolveFamilyForwardCompatModel,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  createPayloadPatchStreamWrapper,
  createToolStreamWrapper,
  defaultToolStreamExtraParams,
  mapAssistantMessageStream,
  transformProviderStreamMessages,
} from "openclaw/plugin-sdk/provider-stream-shared";
import { fetchZaiUsage } from "openclaw/plugin-sdk/provider-usage";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { detectZaiEndpoint, type ZaiEndpointId } from "./detect.js";
import { buildZaiModelDefinition, resolveZaiBaseUrl } from "./model-definitions.js";
import {
  applyZaiConnectionConfig,
  applyZaiProviderConnectionConfig,
  resolveZaiModelId,
} from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { resolveThinkingProfile, resolveZaiReasoningEffort } from "./provider-policy-api.js";
import { buildZaiVideoGenerationProvider } from "./video-generation-provider.js";

const PROVIDER_ID = "zai";
const PROVIDER_ALIASES = Object.entries(manifest.modelCatalog.aliases)
  .filter(([, target]) => target.provider === PROVIDER_ID)
  .map(([alias]) => alias);
const RETRY_AFTER_SUFFIX = /; Retry-After: \S+ seconds$/;
const PLAN_WINDOW_CODES = new Set([
  "1308",
  "1309",
  "1310",
  "1314",
  "1316",
  "1317",
  "1318",
  "1319",
  "1320",
  "1321",
]);

const EXPIRED_ENTERPRISE_PLAN_MESSAGES = new Set([
  "Your enterprise package has expired. Please contact your enterprise administrator.",
  "您的企业套餐已失效，请联系企业管理员。",
]);

function isPlanWindowDetail(detail: string, code: string): boolean {
  const expiry = code === "1314" ? EXPIRED_ENTERPRISE_PLAN_MESSAGES : undefined;
  if (!detail || detail === "status code (no body)" || expiry?.has(detail)) {
    return true;
  }
  if (!detail.startsWith("{")) {
    return false;
  }
  try {
    const error: unknown = JSON.parse(detail);
    return (
      isRecord(error) &&
      (error.code === code || error.code === Number(code)) &&
      Object.entries(error).every(
        ([key, value]) =>
          key === "code" ||
          value == null ||
          (typeof value === "string" && !value.trim()) ||
          (key === "message" && typeof value === "string" && expiry?.has(value)),
      )
    );
  } catch {
    return false;
  }
}

function normalizePlanWindowError(message: AssistantMessage) {
  if (message.stopReason !== "error" || message.errorType?.trim()) {
    return;
  }
  const code = message.errorCode?.trim();
  if (!code || !PLAN_WINDOW_CODES.has(code)) {
    return;
  }
  const text = message.errorMessage?.replace(RETRY_AFTER_SUFFIX, "");
  const detail = /^429\b:?\s*(.*)$/s.exec(text ?? "")?.[1];
  if (detail === undefined || !isPlanWindowDetail(detail, code)) {
    return;
  }
  const body = message.errorBody?.trim();
  if (!body || body === detail || isPlanWindowDetail(body, code)) {
    message.errorType = "usage_limit_reached";
  }
}

function withPlanWindowErrors(streamFn: StreamFn): StreamFn {
  return (model, context, options) =>
    mapAssistantMessageStream(streamFn(model, context, options), (stream) => {
      // This release's shared transform skips error events. Cover both iterator and result consumers.
      const iterate = stream[Symbol.asyncIterator].bind(stream);
      stream[Symbol.asyncIterator] = function () {
        const iterator = iterate();
        const next = iterator.next.bind(iterator);
        iterator.next = async (...args) => {
          const result = await next(...args);
          if (!result.done && result.value.type === "error") {
            normalizePlanWindowError(result.value.error);
          }
          return result;
        };
        return iterator;
      };
      return transformProviderStreamMessages(stream, normalizePlanWindowError);
    });
}

const GLM5_TEMPLATE_MODEL_ID = "glm-4.7";
const PROFILE_ID = "zai:default";

function wrapZaiStreamFn(ctx: ProviderWrapStreamFnContext) {
  const streamFn = createToolStreamWrapper(ctx.streamFn, ctx.extraParams?.tool_stream !== false);
  const preserveThinking =
    ctx.extraParams?.preserveThinking === true || ctx.extraParams?.preserve_thinking === true;
  const reasoningEffort = resolveZaiReasoningEffort(ctx.modelId, ctx.thinkingLevel);
  const disableThinking = ctx.thinkingLevel === "off" && !reasoningEffort;

  if (!disableThinking && !preserveThinking && !reasoningEffort) {
    return streamFn;
  }

  return createPayloadPatchStreamWrapper(streamFn, ({ payload, model }) => {
    if ((ctx.sourceApi ?? model.api) !== "openai-completions" || model.provider !== PROVIDER_ID) {
      return;
    }

    if (disableThinking) {
      payload.thinking = { type: "disabled" };
      return;
    }

    if (reasoningEffort) {
      payload.reasoning_effort = reasoningEffort;
      delete payload.thinking;
      delete payload.enable_thinking;
    }

    if (preserveThinking) {
      payload.thinking = { type: "enabled", clear_thinking: false };
    }
  });
}

type SimpleReasoningLevel = NonNullable<NonNullable<Parameters<StreamFn>[2]>["reasoning"]>;

function readRowDefaultReasoning(compat: unknown): SimpleReasoningLevel | undefined {
  if (typeof compat !== "object" || compat === null || !("defaultThinkingLevel" in compat)) {
    return undefined;
  }
  switch (compat.defaultThinkingLevel) {
    case "off":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return compat.defaultThinkingLevel;
    default:
      return undefined;
  }
}

function wrapZaiSimpleCompletionStreamFn(ctx: ProviderWrapStreamFnContext): StreamFn {
  // Direct completion wrappers are prepared once and reused across requests.
  return (model, context, options) => {
    const selectedReasoning =
      options?.reasoning ?? ctx.thinkingLevel ?? readRowDefaultReasoning(model.compat);
    const thinkingLevel =
      selectedReasoning ??
      resolveThinkingProfile({ provider: ctx.provider, modelId: model.id }).defaultLevel;
    // The direct transport treats missing reasoning as disabled. A binary on default needs
    // the same option as explicit on. Scalar levels are encoded by the wrapper instead.
    const forwarded =
      selectedReasoning ??
      (thinkingLevel === "low" && !resolveZaiReasoningEffort(model.id, thinkingLevel)
        ? thinkingLevel
        : undefined);
    const nextOptions =
      options?.reasoning === undefined && forwarded && forwarded !== "adaptive"
        ? { ...options, reasoning: forwarded }
        : options;
    return wrapZaiStreamFn({ ...ctx, modelId: model.id, thinkingLevel })(
      model,
      context,
      nextOptions,
    );
  };
}

async function promptForZaiEndpoint(ctx: ProviderAuthContext): Promise<ZaiEndpointId> {
  return await ctx.prompter.select<ZaiEndpointId>({
    message: "Select Z.AI endpoint",
    initialValue: "global",
    options: [
      { value: "global", label: "Global", hint: "Z.AI Global (api.z.ai)" },
      { value: "cn", label: "CN", hint: "Z.AI CN (open.bigmodel.cn)" },
      {
        value: "coding-global",
        label: "Coding-Plan-Global",
        hint: "GLM Coding Plan Global (api.z.ai)",
      },
      {
        value: "coding-cn",
        label: "Coding-Plan-CN",
        hint: "GLM Coding Plan CN (open.bigmodel.cn)",
      },
    ],
  });
}

async function runZaiApiKeyAuth(
  ctx: ProviderAuthContext,
  endpoint?: ZaiEndpointId,
): Promise<ProviderAuthResult> {
  const { apiKey, input, mode } = await captureProviderApiKey(ctx, {
    token:
      normalizeOptionalSecretInput(ctx.opts?.zaiApiKey) ??
      normalizeOptionalSecretInput(ctx.opts?.token),
    tokenProvider: normalizeOptionalSecretInput(ctx.opts?.zaiApiKey)
      ? PROVIDER_ID
      : normalizeOptionalSecretInput(ctx.opts?.tokenProvider),
    expectedProviders: [PROVIDER_ID, "z-ai"],
    provider: PROVIDER_ID,
    envLabel: "ZAI_API_KEY",
    promptMessage: "Enter Z.AI API key",
    missingInputMessage: "Missing Z.AI API key.",
  });

  const detected = await detectZaiEndpoint({ apiKey, ...(endpoint ? { endpoint } : {}) });
  const modelIdOverride = detected?.modelId;
  const nextEndpoint = detected?.endpoint ?? endpoint ?? (await promptForZaiEndpoint(ctx));
  const preset = {
    endpoint: nextEndpoint,
    ...(modelIdOverride ? { modelId: modelIdOverride } : {}),
  };
  return {
    profiles: [
      {
        profileId: PROFILE_ID,
        credential: buildApiKeyCredential(
          PROVIDER_ID,
          input,
          undefined,
          mode ? { secretInputMode: mode } : undefined,
        ),
      },
    ],
    configPatch: applyZaiProviderConnectionConfig(ctx.config, preset),
    defaultModel: `zai/${resolveZaiModelId(preset)}`,
    ...(detected?.note ? { notes: [detected.note] } : {}),
  };
}

async function runZaiApiKeyAuthNonInteractive(
  ctx: ProviderAuthMethodNonInteractiveContext,
  endpoint?: ZaiEndpointId,
) {
  const resolved = await ctx.resolveApiKey({
    provider: PROVIDER_ID,
    flagValue: normalizeOptionalSecretInput(ctx.opts.zaiApiKey),
    flagName: "--zai-api-key",
    envVar: "ZAI_API_KEY",
  });
  if (!resolved) {
    return null;
  }
  const detected = await detectZaiEndpoint({
    apiKey: resolved.key,
    ...(endpoint ? { endpoint } : {}),
  });
  const modelIdOverride = detected?.modelId;
  const nextEndpoint = detected?.endpoint ?? endpoint;

  if (
    !(await persistProviderApiKey(ctx, PROFILE_ID, {
      provider: PROVIDER_ID,
      resolved,
    }))
  ) {
    return null;
  }

  const next = applyAuthProfileConfig(ctx.config, {
    profileId: PROFILE_ID,
    provider: PROVIDER_ID,
    mode: "api_key",
  });
  return applyZaiConnectionConfig(next, {
    ...(nextEndpoint ? { endpoint: nextEndpoint } : {}),
    ...(modelIdOverride ? { modelId: modelIdOverride } : {}),
  });
}

function buildZaiApiKeyMethod(
  choice: (typeof manifest.providerAuthChoices)[number],
): ProviderAuthMethod {
  const endpoint = (["global", "cn", "coding-global", "coding-cn"] as const).find(
    (id) => id === choice.method,
  );
  return {
    id: choice.method,
    label: choice.choiceLabel,
    hint: choice.choiceHint,
    kind: "api_key",
    wizard: {
      choiceId: choice.choiceId,
      choiceLabel: choice.choiceLabel,
      ...(choice.choiceHint ? { choiceHint: choice.choiceHint } : {}),
      groupId: choice.groupId,
      groupLabel: choice.groupLabel,
      groupHint: choice.groupHint,
    },
    run: async (ctx) => await runZaiApiKeyAuth(ctx, endpoint),
    runNonInteractive: async (ctx) => await runZaiApiKeyAuthNonInteractive(ctx, endpoint),
  };
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Z.AI Provider",
  description: "Bundled Z.AI provider plugin",
  manifest,
  provider: {
    label: "Z.AI",
    aliases: PROVIDER_ALIASES,
    docsPath: "/providers/models",
    envVars: ["ZAI_API_KEY", "Z_AI_API_KEY"],
    auth: [],
    extraAuth: manifest.providerAuthChoices.map(buildZaiApiKeyMethod),
    catalog: { allowExplicitBaseUrl: true, liveModelDiscovery: true, discoveryMode: "strict" },
    resolveDynamicModel: (ctx) => {
      const model = resolveFamilyForwardCompatModel({
        providerId: PROVIDER_ID,
        ctx,
        cases: [
          {
            match: (id) => id.startsWith("glm-5"),
            templateIds: [GLM5_TEMPLATE_MODEL_ID],
            patch: ({ modelId, template }) => {
              const def = buildZaiModelDefinition({ id: modelId });
              return {
                name: def.name,
                // Native models must never fall through to the OpenAI SDK's default host.
                baseUrl: ctx.providerConfig?.baseUrl ?? template?.baseUrl ?? resolveZaiBaseUrl(),
                api: "openai-completions",
                provider: PROVIDER_ID,
                reasoning: def.reasoning,
                input: def.input as ("text" | "image")[],
                cost: def.cost,
                contextWindow: def.contextWindow,
                maxTokens: def.maxTokens,
              };
            },
          },
        ],
        preserveExisting: true,
        synthesize: true,
      });
      // A retained general-API row cannot lend native Coding Plan route support.
      // Keep its metadata, but bind the fallback to the connection selected during setup.
      const baseUrl = ctx.providerConfig?.baseUrl;
      return model && baseUrl && model.baseUrl !== baseUrl ? { ...model, baseUrl } : model;
    },
    classifyFailoverReason: ({ code, status, errorMessage }) => {
      if (code?.trim() !== "1113") {
        return undefined;
      }
      return status === 429 ||
        (status === undefined && errorMessage.replace(RETRY_AFTER_SUFFIX, "") === "429")
        ? "billing"
        : undefined;
    },
    matchesPrimaryResponseContextOverflow: (code) => code === "1261",
    matchesContextOverflowError: ({ code, status, errorMessage, provider }) => {
      const route = normalizeLowercaseStringOrEmpty(provider);
      return (
        (code === "1261" &&
          (route === PROVIDER_ID || PROVIDER_ALIASES.includes(route)) &&
          (status === undefined || status === 400)) ||
        /\b(?:tokens? in request more than max tokens? allowed|prompt exceeds max(?:imum)? length)\b/i.test(
          errorMessage,
        )
      );
    },
    ...buildProviderReplayFamilyHooks({
      family: "openai-compatible",
      dropReasoningFromHistory: false,
    }),
    prepareExtraParams: (ctx) => defaultToolStreamExtraParams(ctx.extraParams),
    wrapStreamFn: (ctx) => withPlanWindowErrors(wrapZaiStreamFn(ctx)),
    wrapSimpleCompletionStreamFn: (ctx) =>
      withPlanWindowErrors(wrapZaiSimpleCompletionStreamFn(ctx)),
    resolveThinkingProfile,
    isModernModelRef: ({ modelId }) => {
      const lower = normalizeLowercaseStringOrEmpty(modelId);
      return lower.startsWith("glm-5") || lower.startsWith("glm-4.7");
    },
    resolveUsageAuth: async (ctx) => {
      const apiKey = (
        await ctx.resolveApiKeyCandidatesFromConfigAndStore?.({
          providerIds: [PROVIDER_ID, "z-ai"],
          envDirect: [ctx.env.ZAI_API_KEY, ctx.env.Z_AI_API_KEY],
        })
      )?.[0];
      return apiKey ? { token: apiKey } : null;
    },
    fetchUsageSnapshot: async (ctx) => await fetchZaiUsage(ctx.token, ctx.timeoutMs, ctx.fetchFn),
    isCacheTtlEligible: () => true,
  },
  register(api) {
    api.registerMediaUnderstandingProvider({
      id: "zai",
      capabilities: ["image"],
      defaultModels: { image: "glm-4.6v" },
      autoPriority: { image: 60 },
      describeImage: undefined,
      describeImages: undefined,
    });
    api.registerVideoGenerationProvider(buildZaiVideoGenerationProvider());
  },
});
