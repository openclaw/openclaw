import { resolveOpenAIReasoningEffortMapping } from "openclaw/plugin-sdk/llm";
import type { ProviderThinkingProfile } from "openclaw/plugin-sdk/plugin-entry";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { buildProviderReplayFamilyHooks } from "openclaw/plugin-sdk/provider-model-shared";
import { META_EMBEDDED_MAX_CAPABLE_DEFAULT_THINKING_LEVELS } from "./model-profiles/embedded-max-capable.generated.js";
import { META_EMBEDDED_SPARK_STANDARD_DEFAULT_THINKING_LEVELS } from "./model-profiles/embedded-spark-standard.generated.js";
import { runMuseLogin } from "./muse-login.js";
import { applyMetaConnectionConfig } from "./onboard.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { META_MODEL_CATALOG } from "./provider-catalog.js";
import { wrapMetaProviderStream } from "./stream.js";

const META_REASONING_MODELS = new Map(
  META_MODEL_CATALOG.filter((model) => model.reasoning).map((model) => [
    model.id.toLowerCase(),
    model,
  ]),
);

const META_THINKING_LEVEL_IDS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

const META_THINKING_PROFILE = {
  levels: META_THINKING_LEVEL_IDS.map((id) => ({ id })),
  defaultLevel: "high",
} satisfies ProviderThinkingProfile;

const META_MAX_THINKING_PROFILE = {
  ...META_THINKING_PROFILE,
  levels: [...META_THINKING_PROFILE.levels, { id: "max" }],
} satisfies ProviderThinkingProfile;

const PROVIDER_ID = "meta";

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Meta Provider",
  description: "Meta provider plugin",
  manifest,
  provider: {
    label: "Meta",
    docsPath: "/providers/meta",
    manifestAuth: {
      applyConfig: applyMetaConnectionConfig,
      noteMessage: "Meta provides Responses API inference.",
      noteTitle: "Meta",
    },
    extraAuth: [
      {
        id: "muse-code",
        label: "Muse Code",
        kind: "device_code",
        starterModel: "meta/muse-spark-1.3",
        run: runMuseLogin,
      },
    ],
    catalog: { discoveryMode: "strict", liveModelDiscovery: true },
    ...buildProviderReplayFamilyHooks({ family: "openai-compatible" }),
    wrapSimpleCompletionStreamFn: wrapMetaProviderStream,
    wrapStreamFn: wrapMetaProviderStream,
    resolveThinkingProfile: (context) => {
      const catalogModel = META_REASONING_MODELS.get(context.modelId.toLowerCase());
      if (!(context.reasoning ?? catalogModel?.reasoning)) {
        return undefined;
      }
      const efforts =
        context.compat?.supportedReasoningEfforts ?? catalogModel?.compat.supportedReasoningEfforts;
      const profile =
        context.thinkingLevelMap?.max !== null && efforts?.includes("max")
          ? META_MAX_THINKING_PROFILE
          : META_THINKING_PROFILE;
      // The Responses fallback belongs to these exact API models. Native Muse
      // inventory and account-discovered models retain the provider fallback.
      const embeddedDefault =
        context.agentRuntime === "openclaw" &&
        context.provider === PROVIDER_ID &&
        context.compat?.supportsReasoningEffort !== false &&
        (!context.api || context.api === "openai-responses") &&
        (context.params?.canonicalModelId === undefined ||
          context.params.canonicalModelId === context.modelId)
          ? (META_EMBEDDED_SPARK_STANDARD_DEFAULT_THINKING_LEVELS.get(context.modelId) ??
            META_EMBEDDED_MAX_CAPABLE_DEFAULT_THINKING_LEVELS.get(context.modelId))
          : undefined;
      const fallback =
        embeddedDefault === undefined ? profile : { ...profile, defaultLevel: embeddedDefault };
      const requested =
        (context.agentRuntime === "muse" || embeddedDefault !== undefined) &&
        context.modelProfileDefaultThinkingLevel !== undefined
          ? profile.levels.find(({ id }) => id === context.modelProfileDefaultThinkingLevel)?.id
          : undefined;
      if (requested === undefined || context.thinkingLevelMap?.[requested] === null) {
        return fallback;
      }
      // Responses applies the operator's wire mapping before checking efforts.
      // Muse uses the catalog's off-to-minimal translation.
      const embeddedEffort =
        embeddedDefault !== undefined
          ? (resolveOpenAIReasoningEffortMapping(requested, context.compat?.reasoningEffortMap) ??
            context.thinkingLevelMap?.[requested])
          : undefined;
      const requestedEffort =
        embeddedEffort ?? (requested === "off" ? catalogModel?.thinkingLevelMap.off : requested);
      return efforts?.some((effort) => effort === requestedEffort)
        ? { ...fallback, requestedDefaultLevel: requested }
        : fallback;
    },
  },
});
