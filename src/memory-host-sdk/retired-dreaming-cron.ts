import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

const MANAGED_DREAMING_DECLARATION_KEY = "memory-core:memory-dreaming-promotion";
const MANAGED_MEMORY_DREAMING_CRON_NAME = "Memory Dreaming Promotion";
const MANAGED_MEMORY_DREAMING_CRON_TAG = "[managed-by=memory-core.short-term-promotion]";
const MEMORY_DREAMING_SYSTEM_EVENT_TEXT = "__openclaw_memory_core_short_term_promotion_dream__";
const LEGACY_MEMORY_LIGHT_DREAMING_CRON_NAME = "Memory Light Dreaming";
const LEGACY_MEMORY_LIGHT_DREAMING_CRON_TAG = "[managed-by=memory-core.dreaming.light]";
const LEGACY_MEMORY_LIGHT_DREAMING_EVENT_TEXT = "__openclaw_memory_core_light_sleep__";
const LEGACY_MEMORY_REM_DREAMING_CRON_NAME = "Memory REM Dreaming";
const LEGACY_MEMORY_REM_DREAMING_CRON_TAG = "[managed-by=memory-core.dreaming.rem]";
const LEGACY_MEMORY_REM_DREAMING_EVENT_TEXT = "__openclaw_memory_core_rem_sleep__";

type DreamingCronKind = "declared" | "legacy" | "phase" | "ambiguous";

export function classifyDreamingCronJob(
  raw: Record<string, unknown>,
): DreamingCronKind | undefined {
  if (isRecord(raw.createdActor) && raw.createdActor.type === "human") {
    return undefined;
  }
  const declared = raw.declarationKey === MANAGED_DREAMING_DECLARATION_KEY;
  if (!declared && raw.declarationKey != null) {
    return undefined;
  }
  const name = normalizeOptionalString(raw.name);
  const description = normalizeOptionalString(raw.description);
  const payload = isRecord(raw.payload) ? raw.payload : {};
  const kind = normalizeOptionalString(payload.kind)?.toLowerCase();
  const token = normalizeOptionalString(
    kind === "systemevent" ? payload.text : kind === "agentturn" ? payload.message : undefined,
  );
  if (declared) {
    return token === MEMORY_DREAMING_SYSTEM_EVENT_TEXT ? "declared" : "ambiguous";
  }
  let phase: "phase" | undefined;
  for (const [phaseName, tag, event] of [
    [
      LEGACY_MEMORY_LIGHT_DREAMING_CRON_NAME,
      LEGACY_MEMORY_LIGHT_DREAMING_CRON_TAG,
      LEGACY_MEMORY_LIGHT_DREAMING_EVENT_TEXT,
    ],
    [
      LEGACY_MEMORY_REM_DREAMING_CRON_NAME,
      LEGACY_MEMORY_REM_DREAMING_CRON_TAG,
      LEGACY_MEMORY_REM_DREAMING_EVENT_TEXT,
    ],
  ] as const) {
    if (description?.includes(tag)) {
      if (token !== event && token !== MEMORY_DREAMING_SYSTEM_EVENT_TEXT) {
        return "ambiguous";
      }
      phase = "phase";
    }
    if (name === phaseName && kind === "systemevent" && token === event) {
      phase = "phase";
    }
  }
  if (description?.includes(MANAGED_MEMORY_DREAMING_CRON_TAG)) {
    if (token === MEMORY_DREAMING_SYSTEM_EVENT_TEXT) {
      return "legacy";
    }
    return phase ?? "ambiguous";
  }
  if (name === MANAGED_MEMORY_DREAMING_CRON_NAME && token === MEMORY_DREAMING_SYSTEM_EVENT_TEXT) {
    return "legacy";
  }
  return phase;
}
