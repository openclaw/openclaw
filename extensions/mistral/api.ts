import { MISTRAL_MODEL_TRANSPORT_PATCH } from "openclaw/plugin-sdk/provider-model-shared";
import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveMistralReasoningEffortMap } from "./provider-policy-api.js";

export { buildMistralProvider } from "./provider-catalog.js";
export {
  buildMistralModelDefinition,
  MISTRAL_BASE_URL,
  MISTRAL_DEFAULT_MODEL_ID,
  MISTRAL_DEFAULT_MODEL_REF,
} from "./model-definitions.js";
export { applyMistralConfig, applyMistralProviderConfig } from "./onboard.js";
export {
  MISTRAL_SMALL_LATEST_ID,
  MISTRAL_SMALL_4_ID,
  MISTRAL_MEDIUM_3_5_ID,
} from "./provider-policy-api.js";

export { MISTRAL_MODEL_TRANSPORT_PATCH };

export function resolveMistralCompatPatch(model: { id?: string }) {
  const reasoningEffortMap = resolveMistralReasoningEffortMap(model.id);
  return {
    ...MISTRAL_MODEL_TRANSPORT_PATCH,
    supportsReasoningEffort: reasoningEffortMap !== undefined,
    reasoningEffortMap,
  };
}

export function applyMistralModelCompat<T extends { compat?: unknown; id?: string }>(model: T): T {
  const compat = asOptionalObjectRecord(model.compat);
  const patch =
    compat?.supportsReasoningEffort === false
      ? { ...MISTRAL_MODEL_TRANSPORT_PATCH, supportsReasoningEffort: false }
      : resolveMistralCompatPatch(model);
  if (Object.entries(patch).every(([key, value]) => compat?.[key] === value)) {
    return model;
  }
  return {
    ...model,
    compat: { ...compat, ...patch },
  };
}
