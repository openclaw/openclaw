// QA Lab suite model selection follows an explicitly selected scenario lane.
import {
  isQaFastModeEnabled,
  normalizeQaProviderMode,
  splitQaModelRef,
  type QaProviderMode,
} from "./model-selection.js";
import { resolveQaRuntimeModelPair } from "./model-selection.runtime.js";
import { DEFAULT_QA_LIVE_PROVIDER_MODE } from "./providers/index.js";
import { readQaLiveProviderConfig } from "./providers/live-config.js";
import {
  resolveQaScenarioRequiredProviderMode,
  type QaSeedScenarioWithSource,
} from "./scenario-catalog.js";

export function resolveRequestedQaSuiteModels(params: {
  alternateModel?: string;
  fastMode?: boolean;
  primaryModel?: string;
  providerMode?: QaProviderMode;
  scenarioIds?: readonly string[];
  scenarios: readonly QaSeedScenarioWithSource[];
}) {
  // A scenario supplies a single-run default; an explicit provider always owns the selected lane.
  const selectedScenario =
    params.providerMode === undefined && params.scenarioIds?.length === 1
      ? params.scenarios.find((scenario) => scenario.id === params.scenarioIds?.[0])
      : undefined;
  const selectedProviderMode =
    selectedScenario?.execution.kind === "flow"
      ? resolveQaScenarioRequiredProviderMode(selectedScenario)
      : undefined;
  const providerMode = normalizeQaProviderMode(
    params.providerMode ?? selectedProviderMode ?? DEFAULT_QA_LIVE_PROVIDER_MODE,
  );
  const { primaryModel, alternateModel } = resolveQaRuntimeModelPair({
    providerMode,
    primaryModel: params.primaryModel,
    alternateModel: params.alternateModel,
  });
  return {
    alternateModel,
    fastMode: params.fastMode ?? isQaFastModeEnabled({ primaryModel, alternateModel }),
    primaryModel,
    providerMode,
  };
}

export async function resolveQaEfficiencyBenchmarkModels(
  params: Parameters<typeof resolveRequestedQaSuiteModels>[0],
) {
  const models = resolveRequestedQaSuiteModels(params);
  if (models.providerMode !== "live-frontier") {
    return models;
  }
  const refs = [...new Set([models.primaryModel, models.alternateModel])];
  const entries = refs.flatMap((ref) => {
    const model = splitQaModelRef(ref);
    return model ? [{ ref, ...model }] : [];
  });
  const { providers } = await readQaLiveProviderConfig({
    providerIds: entries.map(({ provider }) => provider),
  });
  for (const { ref, provider, model } of entries) {
    const id = provider.toLowerCase();
    // Native-command auth is Codex-only. Both cells must be able to run this model.
    let comparable =
      (id === "openai" || id === "codex") && providers[provider]?.auth !== "native-command";
    if (comparable && (providers[provider] || id === "codex")) {
      const { readQaCodexModelRouteSupport } = await import("openclaw/plugin-sdk/qa-runtime");
      const { transportOverrides, compatibleIds } = await readQaCodexModelRouteSupport(
        { models: { providers } },
        provider,
        model,
      );
      comparable =
        transportOverrides !== "present" &&
        (!compatibleIds || (compatibleIds.includes("openclaw") && compatibleIds.includes("codex")));
    }
    if (!comparable) {
      throw new Error(
        `--token-efficiency cannot compare ${ref} across OpenClaw and Codex. Select models and provider routes supported by both runtimes with --model and --alt-model.`,
      );
    }
  }
  return models;
}
