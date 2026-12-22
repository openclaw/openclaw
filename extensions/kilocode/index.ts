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
    let injected: InjectedEffort | undefined;
    return underlying(model, context, {
      ...options,
      headers,
      onPayload: wrapProviderPayloadHook(
        options?.onPayload,
        (payload, result) => finishKilocodePayload(result, asOptionalRecord(payload), injected),
        (payload) => {
          const payloadObj = asOptionalRecord(payload);
          if (payloadObj) {
            const previous = asOptionalRecord(payloadObj.reasoning)?.effort;
            normalizeOpenAICompatibleReasoningPayload(
              payloadObj,
              skipEffort ? undefined : (options?.reasoning ?? ctx.thinkingLevel),
            );
            const target = asOptionalRecord(payloadObj.reasoning);
            injected =
              previous === undefined && target?.effort !== undefined
                ? { target, effort: target.effort }
                : undefined;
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
