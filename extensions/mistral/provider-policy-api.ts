import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export const MISTRAL_SMALL_LATEST_ID = "mistral-small-latest";
export const MISTRAL_SMALL_4_ID = "mistral-small-2603";
export const MISTRAL_MEDIUM_3_5_ID = "mistral-medium-3-5";

const ADAPTIVE_EFFORT = "high";

export type MistralReasoningModel = {
  id?: string;
  reasoning?: boolean;
  thinkingLevelMap?: unknown;
  compat?: unknown;
};

function isEffortMap(record: Record<string, unknown>): record is Record<string, string> {
  const efforts = Object.values(record);
  return (
    efforts.length > 0 && efforts.every((effort) => typeof effort === "string" && effort.trim())
  );
}

function readEffortMap(value: unknown): Record<string, string> | undefined {
  const record = asOptionalObjectRecord(value);
  if (!record) {
    return undefined;
  }
  if (isEffortMap(record)) {
    return record;
  }
  const entries = Object.entries(record).flatMap(([level, effort]) =>
    typeof effort === "string" && effort.trim() ? [[level.trim(), effort.trim()] as const] : [],
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

const BUNDLED_REASONING_EFFORT_MAPS: ReadonlyMap<string, Record<string, string>> = new Map(
  manifest.modelCatalog.providers.mistral.models.flatMap((row) => {
    const map = readEffortMap(row.thinkingLevelMap);
    if (!map) {
      return [];
    }
    const levels =
      row.compat?.adaptiveThinking === true ? { ...map, adaptive: ADAPTIVE_EFFORT } : map;
    return [[row.id, levels]];
  }),
);

function readSupportedReasoningEfforts(compat: Record<string, unknown> | undefined) {
  const efforts = compat?.supportedReasoningEfforts;
  return Array.isArray(efforts) && efforts.length > 0 ? efforts : undefined;
}

export type MistralReasoningCompat = {
  supportsReasoningEffort: boolean;
  reasoningEffortMap?: Record<string, string>;
};

export function resolveMistralReasoningCompat(
  model: MistralReasoningModel,
): MistralReasoningCompat {
  const compat = asOptionalObjectRecord(model.compat);
  const authored = readEffortMap(compat?.reasoningEffortMap);
  if (authored) {
    return { supportsReasoningEffort: true, reasoningEffortMap: authored };
  }
  const rowLevels = readEffortMap(model.thinkingLevelMap);
  if (rowLevels) {
    const levels =
      compat?.adaptiveThinking === true ? { ...rowLevels, adaptive: ADAPTIVE_EFFORT } : rowLevels;
    return { supportsReasoningEffort: true, reasoningEffortMap: levels };
  }
  if (readSupportedReasoningEfforts(compat)) {
    return { supportsReasoningEffort: true };
  }
  const bundled = model.id === undefined ? undefined : BUNDLED_REASONING_EFFORT_MAPS.get(model.id);
  if (bundled) {
    return { supportsReasoningEffort: true, reasoningEffortMap: bundled };
  }
  // Past the facts above, an authored opt-in or opt-out wins over the fallback below.
  if (typeof compat?.supportsReasoningEffort === "boolean") {
    return { supportsReasoningEffort: compat.supportsReasoningEffort };
  }
  // No effort list is known, so the transport sends the selected level unchanged and
  // omits `off` rather than inventing a wire value this model may reject.
  if (model.reasoning === true) {
    return { supportsReasoningEffort: true };
  }
  return { supportsReasoningEffort: false };
}
