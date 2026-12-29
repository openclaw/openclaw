import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import {
  inferUniqueProviderFromConfiguredModels,
  isCliProvider,
  normalizeStoredOverrideModel,
  parseModelRef,
  resolvePersistedSelectedModelRef,
  type CliProviderClassifier,
} from "../agents/model-selection.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export function resolveSessionDisplayModelRef(
  cfg: OpenClawConfig,
  row: Pick<SessionEntry, "model" | "modelProvider" | "modelOverride" | "providerOverride"> & {
    key: string;
  },
  classifier: CliProviderClassifier | undefined,
  ownerAgentId: string | undefined,
): ModelRef | undefined {
  const agentId =
    ownerAgentId ?? (row.key.startsWith("agent:") ? row.key.split(":")[1] : undefined);
  const defaultRef = resolveDefaultModelForAgent({
    cfg,
    agentId,
    allowManifestNormalization: false,
    allowPluginNormalization: false,
  });
  const normalizedOverride = normalizeStoredOverrideModel({
    providerOverride: row.providerOverride,
    modelOverride: row.modelOverride,
  });
  const persistedRef = resolvePersistedSelectedModelRef({
    defaultProvider: defaultRef?.provider ?? DEFAULT_PROVIDER,
    runtimeProvider: row.modelProvider,
    runtimeModel: row.model,
    overrideProvider: normalizedOverride.providerOverride,
    overrideModel: normalizedOverride.modelOverride,
    allowManifestNormalization: false,
    allowPluginNormalization: false,
  });
  if (!persistedRef) {
    return defaultRef;
  }
  if (normalizedOverride.modelOverride) {
    return persistedRef;
  }
  const classifyCliProvider = classifier ?? ((provider: string) => isCliProvider(provider, cfg));
  if (!classifyCliProvider(persistedRef.provider)) {
    return persistedRef;
  }
  const parsed = parseModelRef(persistedRef.model, defaultRef?.provider ?? DEFAULT_PROVIDER, {
    allowManifestNormalization: false,
    allowPluginNormalization: false,
  });
  if (persistedRef.model.includes("/") && parsed) {
    if (!classifyCliProvider(parsed.provider)) {
      return parsed;
    }
  }
  const inferredProvider = inferUniqueProviderFromConfiguredModels({
    cfg,
    model: persistedRef.model,
    agentId,
  });
  if (inferredProvider && !classifyCliProvider(inferredProvider)) {
    return { provider: inferredProvider, model: persistedRef.model };
  }
  if (parsed && !classifyCliProvider(parsed.provider)) {
    return parsed;
  }
  return {
    provider: defaultRef?.provider || persistedRef.provider,
    model: parsed?.model || persistedRef.model,
  };
}
