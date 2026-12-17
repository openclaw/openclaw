import { clampThinkingLevel, resolveOpenAIRequestReasoning } from "openclaw/plugin-sdk/llm";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import { readConfiguredProviderCatalogEntries } from "openclaw/plugin-sdk/provider-catalog-shared";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { resolveProviderRequestHeaders } from "openclaw/plugin-sdk/provider-http";
import {
  buildProviderReplayFamilyHooks,
  isProxyReasoningUnsupportedModelHint,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  normalizeOpenAICompatibleReasoningPayload,
  wrapProviderPayloadHook,
} from "openclaw/plugin-sdk/provider-stream-shared";
import {
  asOptionalRecord,
  normalizeOptionalLowercaseString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { applyKilocodeConfig, KILOCODE_DEFAULT_MODEL_REF } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { buildKilocodeProvider, buildKilocodeProviderWithDiscovery } from "./provider-catalog.js";

const PROVIDER_ID = "kilocode";

type InjectedEffort = { target: Record<string, unknown>; effort: unknown };

function finishKilocodePayload(
  value: unknown,
  fallbackPayload: Record<string, unknown> | undefined,
  injected: InjectedEffort | undefined,
): unknown {
  const payload = asOptionalRecord(value) ?? fallbackPayload;
  if (
    injected &&
    payload?.reasoning_effort !== undefined &&
    payload.reasoning === injected.target &&
    injected.target.effort === injected.effort
  ) {
    delete injected.target.effort;
    if (!Object.keys(injected.target).length) {
      delete payload.reasoning;
    }
  }
  if (typeof payload?.stop === "string") {
    payload.stop = [payload.stop];
  }
  return value;
}

function wrapKilocodeStream(
  ctx: ProviderWrapStreamFnContext,
): ProviderWrapStreamFnContext["streamFn"] {
  if (normalizeOptionalLowercaseString(ctx.provider) !== PROVIDER_ID || !ctx.streamFn) {
    return undefined;
  }
  const underlying = ctx.streamFn;
  const skipEffort =
    ctx.modelId === "kilo-auto/balanced" || isProxyReasoningUnsupportedModelHint(ctx.modelId);
  return (model, context, options) => {
    const headers = resolveProviderRequestHeaders({
      provider: model.provider,
      api: model.api,
      baseUrl: model.baseUrl,
      capability: "llm",
      transport: "stream",
      callerHeaders: options?.headers,
      defaultHeaders: {
        "X-KILOCODE-FEATURE": process.env.KILOCODE_FEATURE?.trim() || "openclaw",
      },
      precedence: "defaults-win",
    });
    const compat = asOptionalRecord(model.compat);
    const level = options?.reasoning ?? ctx.thinkingLevel;
    const direct = typeof asOptionalRecord(options)?.reasoningEffort === "string";
    const hasEffortPolicy =
      model.thinkingLevelMap || compat?.reasoningEffortMap || compat?.supportedReasoningEfforts;
    let injected: InjectedEffort | undefined;
    return underlying(model, context, {
      ...options,
      headers,
      onPayload: wrapProviderPayloadHook(
        options?.onPayload,
        (payload, result) => finishKilocodePayload(result, asOptionalRecord(payload), injected),
        (payload) => {
          injected = undefined;
          const body = asOptionalRecord(payload);
          if (!body) {
            return;
          }
          const scalar = body.reasoning_effort;
          delete body.reasoning_effort;
          const nested = asOptionalRecord(body.reasoning);
          if (
            skipEffort ||
            !model.reasoning ||
            compat?.supportsReasoningEffort === false ||
            (body.reasoning !== undefined &&
              (!nested || "max_tokens" in nested || "effort" in nested))
          ) {
            return;
          }
          // Keep the transport's mapped value or its deliberate omission. Only
          // a level inherited from the wrapper still needs model resolution.
          if (direct || (level && hasEffortPolicy)) {
            let effort = scalar;
            if (!direct && level && options?.reasoning === undefined) {
              // Adaptive uses the compatible payload's medium baseline before model exclusions.
              const inherited = clampThinkingLevel(model, level === "adaptive" ? "medium" : level);
              effort = resolveOpenAIRequestReasoning(model, inherited).effort;
            }
            if (typeof effort === "string") {
              body.reasoning = { ...nested, effort };
            }
          } else {
            normalizeOpenAICompatibleReasoningPayload(body, level);
          }
          const target = asOptionalRecord(body.reasoning);
          if (target?.effort !== undefined) {
            injected = { target, effort: target.effort };
          }
        },
      ),
    });
  };
}

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Kilo Gateway Provider",
  description: "Bundled Kilo Gateway provider plugin",
  manifest,
  provider: {
    label: "Kilo Gateway",
    docsPath: "/providers/kilocode",
    manifestAuth: {
      defaultModel: KILOCODE_DEFAULT_MODEL_REF,
      applyConfig: applyKilocodeConfig,
    },
    catalog: {
      discoveryMode: "strict",
      buildProvider: () => buildKilocodeProviderWithDiscovery({ discoveryMode: "strict" }),
      buildStaticProvider: buildKilocodeProvider,
    },
    augmentModelCatalog: ({ config }) =>
      readConfiguredProviderCatalogEntries({
        config,
        providerId: PROVIDER_ID,
      }),
    ...buildProviderReplayFamilyHooks({ family: "passthrough-gemini" }),
    wrapStreamFn: wrapKilocodeStream,
    wrapSimpleCompletionStreamFn: wrapKilocodeStream,
    isCacheTtlEligible: (ctx) => ctx.modelId.startsWith("anthropic/"),
  },
});
