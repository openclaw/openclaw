import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  resolveOpenAIModelReasoningEfforts,
  resolveOpenAIRequestReasoning,
} from "openclaw/plugin-sdk/llm";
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
  streamWithPayloadPatch,
  resolveOpenAICompatibleEffortTiers,
  createToolStreamWrapper,
  defaultToolStreamExtraParams,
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
import {
  zaiReasoningEffortTiers,
  resolveThinkingProfile,
  resolveZaiReasoningEffort,
} from "./provider-policy-api.js";
import { buildZaiVideoGenerationProvider } from "./video-generation-provider.js";

const PROVIDER_ID = "zai";
const PROVIDER_ALIASES = Object.entries(manifest.modelCatalog.aliases)
  .filter(([, target]) => target.provider === PROVIDER_ID)
  .map(([alias]) => alias);
const GLM5_TEMPLATE_MODEL_ID = "glm-4.7";
const PROFILE_ID = "zai:default";

function wrapZaiStreamFn(ctx: ProviderWrapStreamFnContext): StreamFn {
  const streamFn = createToolStreamWrapper(ctx.streamFn, ctx.extraParams?.tool_stream !== false);
  const preserveThinking =
    ctx.extraParams?.preserveThinking === true || ctx.extraParams?.preserve_thinking === true;
  const reasoningEffort = resolveZaiReasoningEffort(ctx.modelId, ctx.thinkingLevel);
  const disableThinking = ctx.thinkingLevel === "off" && !reasoningEffort;
  const extraBody = ctx.extraParams?.extra_body ?? ctx.extraParams?.extraBody;
  const configuredThinking = isRecord(extraBody) ? extraBody.thinking : undefined;
  const configuredEffort = isRecord(extraBody) ? extraBody.reasoning_effort : undefined;

  if (!disableThinking && !preserveThinking && !reasoningEffort) {
    return streamFn;
  }

  return (model, context, options) => {
    if ((ctx.sourceApi ?? model.api) !== "openai-completions" || model.provider !== PROVIDER_ID) {
      return streamFn(model, context, options);
    }
    const tiers = zaiReasoningEffortTiers(ctx.modelId);
    const { allowed, mapped, disabled } = resolveOpenAICompatibleEffortTiers(
      model,
      ctx.thinkingLevel,
      tiers,
    );
    // A disabled alias follows the same mandatory minimum as an explicit off selection.
    const target = disabled
      ? resolveZaiReasoningEffort(ctx.modelId, "off")
      : (mapped ?? reasoningEffort);
    const turnOff = disableThinking || (disabled && !target);
    // Only the encoder knows whether this route accepted a scalar off value.
    // Restore that decision if a hook edits or replaces the request.
    let offEffort: string | false | undefined;
    const effort =
      target &&
      (allowed.findLast((tier) => tiers.indexOf(tier) <= tiers.indexOf(target)) ?? allowed[0]);
    // A proxy can explicitly accept a wire value outside the native ladder.
    // Only honor it when both the account and the operator opted in.
    const override =
      typeof configuredEffort === "string" &&
      configuredEffort !== "none" &&
      configuredEffort !== "off" &&
      resolveOpenAIModelReasoningEfforts({ compat: model.compat })?.includes(configuredEffort)
        ? configuredEffort
        : undefined;
    return streamWithPayloadPatch(
      streamFn,
      model,
      context,
      options,
      (payload) => {
        // The managed payload policy installs the operator's exact object in
        // place. Rechecking the scalar must not undo that explicit override.
        const keepThinking =
          configuredThinking !== undefined && payload.thinking === configuredThinking;
        if (turnOff) {
          // An off alias can reach the encoder as an enabled request. Keep
          // a provider-specific scalar only if explicit off would send it.
          const scalar = payload.reasoning_effort;
          offEffort ??=
            typeof scalar === "string" &&
            (scalar === "none" ||
              scalar === "off" ||
              scalar === resolveOpenAIRequestReasoning(model, "off").effort)
              ? scalar
              : false;
          if (!keepThinking) {
            payload.thinking = { type: "disabled" };
          }
          if (
            model.compat &&
            "thinkingFormat" in model.compat &&
            model.compat.thinkingFormat === "qwen"
          ) {
            payload.enable_thinking = false;
          } else {
            delete payload.enable_thinking;
          }
          if (offEffort) {
            payload.reasoning_effort = offEffort;
          } else {
            delete payload.reasoning_effort;
          }
          return;
        }
        if (reasoningEffort) {
          delete payload.enable_thinking;
          const selected = override && payload.reasoning_effort === override ? override : effort;
          if (selected) {
            payload.reasoning_effort = selected;
            if (!keepThinking) {
              delete payload.thinking;
            }
          } else {
            delete payload.reasoning_effort;
            // The transport may omit the switch or encode a missing option as off.
            // Keep its replay settings when it already enabled thinking.
            if (
              !keepThinking &&
              (!isRecord(payload.thinking) || payload.thinking.type !== "enabled")
            ) {
              payload.thinking = { type: "enabled" };
            }
          }
        }
        if (preserveThinking && !keepThinking) {
          payload.thinking = { type: "enabled", clear_thinking: false };
        }
      },
      ({ reasoning_effort }) =>
        disabled ||
        turnOff ||
        (reasoningEffort !== undefined &&
          (!effort ||
            (reasoning_effort !== undefined &&
              !allowed.some((tier) => tier === reasoning_effort)))),
    );
  };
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
    resolveDynamicModel: (ctx) =>
      resolveFamilyForwardCompatModel({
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
      }),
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
    resolveRequestOutputTokens: (_model, _options, transportLimit) => transportLimit,
    wrapStreamFn: wrapZaiStreamFn,
    wrapSimpleCompletionStreamFn: wrapZaiSimpleCompletionStreamFn,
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
