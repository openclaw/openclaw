import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { normalizeThinkLevel } from "../../../../src/auto-reply/thinking.shared.js";
import type { GatewaySessionRow, ModelCatalogEntry, SessionsListResult } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { registerModelControlsEnglish } from "../../i18n/locales/en-model-controls.ts";
import { resolveModelRuntimeEntry } from "../model-runtime-choice.ts";
import { areUiSessionKeysEquivalent } from "../sessions/session-key.ts";

registerModelControlsEnglish();

type ThinkingSessionDefaults = SessionsListResult["defaults"] | undefined;

export type ChatThinkingTarget = Pick<
  GatewaySessionRow,
  | "agentRuntime"
  | "model"
  | "modelProvider"
  | "thinkingDefault"
  | "thinkingLevel"
  | "effectiveThinkingLevel"
  | "thinkingLevels"
  | "thinkingOptions"
>;

export type ChatThinkingSelectState = {
  adjusted: boolean;
  selection: {
    source: "override" | "default";
    value: string;
    displayLabel: string;
  } & ({ kind: "anchored"; index: number } | { kind: "unanchored" });
  inherited: { value: string; displayLabel: string; named: boolean };
  options: Array<{ value: string; label: string }>;
};

function hasConfirmedThinkingLevels(levels: ChatThinkingTarget["thinkingLevels"]): boolean {
  return Boolean(
    levels &&
    (levels.every((level) => !level.fallback) ||
      levels.some((level) => !level.fallback && level.id !== "ultra")),
  );
}

function concreteRuntimeId(id: string | undefined): string | undefined {
  return id === "auto" || id === "default" ? undefined : id;
}

type ThinkingProfile =
  | (Pick<ChatThinkingTarget, "agentRuntime" | "thinkingLevels" | "thinkingDefault"> & {
      reasoning?: boolean;
    })
  | undefined;

export function resolveThinkingProfileForSession(
  session: ChatThinkingTarget | undefined,
  defaults: ThinkingSessionDefaults,
  catalog: readonly ModelCatalogEntry[],
): ThinkingProfile {
  return resolveThinkingProfile(session, defaults, catalog, false);
}

export function resolveThinkingDisplayProfile(
  session: ChatThinkingTarget | undefined,
  defaults: ThinkingSessionDefaults,
  catalog: readonly ModelCatalogEntry[],
): ThinkingProfile {
  return resolveThinkingProfile(session, defaults, catalog, true);
}

function resolveThinkingProfile(
  session: ChatThinkingTarget | undefined,
  defaults: ThinkingSessionDefaults,
  catalog: readonly ModelCatalogEntry[],
  recoverFromCatalog: boolean,
): ThinkingProfile {
  const target = session?.model || session?.modelProvider ? session : defaults;
  const provider = target?.modelProvider ?? null;
  const model = target?.model ?? null;
  const sessionRuntime = session?.agentRuntime?.id?.trim();
  const runtime = recoverFromCatalog ? concreteRuntimeId(sessionRuntime) : sessionRuntime;
  const entry = catalog.find((candidate) => {
    const entryRuntime = candidate.agentRuntime?.id?.trim();
    return (
      candidate.provider === provider &&
      candidate.id === model &&
      (!runtime ||
        !entryRuntime ||
        runtime === entryRuntime ||
        candidate.runtimeChoices?.some((choice) => choice.agentRuntime.id === runtime))
    );
  });
  const catalogEntry =
    runtime && (entry?.agentRuntime?.id || entry?.runtimeChoices?.length)
      ? resolveModelRuntimeEntry(entry, runtime)
      : entry;
  const defaultRuntime = defaults?.agentRuntime?.id?.trim();
  const candidates: Array<
    | Pick<
        ChatThinkingTarget,
        "agentRuntime" | "thinkingLevels" | "thinkingOptions" | "thinkingDefault"
      >
    | undefined
  > = [
    session,
    (!session?.modelProvider || session.modelProvider === defaults?.modelProvider) &&
    (!session?.model || session.model === defaults?.model) &&
    (!sessionRuntime || !defaultRuntime || sessionRuntime === defaultRuntime)
      ? defaults
      : undefined,
    catalogEntry,
  ];
  const hasChoices = (candidate: (typeof candidates)[number]) =>
    candidate?.thinkingLevels !== undefined || candidate?.thinkingOptions !== undefined;
  const first = candidates.find(
    (candidate) => hasChoices(candidate) || candidate?.thinkingDefault !== undefined,
  );
  const supplier = candidates.find(hasChoices);
  const recovered =
    recoverFromCatalog && supplier?.thinkingLevels?.some((level) => level.fallback)
      ? candidates.find((candidate) => hasConfirmedThinkingLevels(candidate?.thinkingLevels))
      : undefined;
  const profile = recovered ?? first;
  if (!profile) {
    return undefined;
  }
  const choices = recovered ?? supplier;
  const confirmedLevels =
    recovered === supplier
      ? undefined
      : recovered?.thinkingLevels?.filter((level) => !level.fallback);
  const configured =
    !hasChoices(first) &&
    recovered?.thinkingLevels?.some(
      (level) => !level.fallback && level.id === first?.thinkingDefault,
    )
      ? first?.thinkingDefault
      : undefined;
  return {
    agentRuntime: profile.agentRuntime,
    thinkingLevels:
      confirmedLevels ??
      choices?.thinkingLevels ??
      choices?.thinkingOptions?.map((label) => ({
        id: normalizeThinkingOptionValue(label),
        label,
      })),
    thinkingDefault:
      configured ??
      profile.thinkingDefault ??
      (recovered &&
      hasChoices(first) &&
      profile.thinkingLevels?.some((level) => level.id !== "ultra")
        ? first?.thinkingDefault
        : undefined),
    reasoning: catalogEntry?.reasoning,
  };
}

export function resolveThinkingCommandArgOptionsForSession(
  session: ChatThinkingTarget | undefined,
  defaults?: SessionsListResult["defaults"],
  catalog: readonly ModelCatalogEntry[] = [],
): string[] {
  const levels = resolveThinkingProfileForSession(session, defaults, catalog)?.thinkingLevels ?? [];
  const options = levels.map((level) => normalizeThinkingOptionValue(level.id));
  return options.length > 0
    ? ["default", ...new Set(options.filter((option) => option && option !== "default"))]
    : [];
}

export function formatThinkingCommandOptionsForSession(
  session: ChatThinkingTarget | undefined,
  defaults?: SessionsListResult["defaults"],
  catalog: readonly ModelCatalogEntry[] = [],
): string {
  const levels = resolveThinkingProfileForSession(session, defaults, catalog)?.thinkingLevels;
  if (levels === undefined) {
    return t("common.unknown");
  }
  const options = levels.map((level) => level.label);
  return options.length === 0
    ? t("common.none")
    : (options.includes("default") ? options : ["default", ...options]).join(", ");
}

export function resolveThinkingLevelInput(
  rawLevel: string,
  session: ChatThinkingTarget | undefined,
  defaults: ThinkingSessionDefaults,
  catalog: readonly ModelCatalogEntry[] = [],
): string | undefined {
  const normalized = normalizeThinkLevel(rawLevel);
  if (normalized) {
    return normalized;
  }
  const rawKey = normalizeLowercaseStringOrEmpty(rawLevel);
  return (resolveThinkingProfileForSession(session, defaults, catalog)?.thinkingLevels ?? [])
    .map((option) => ({
      id: normalizeThinkingOptionValue(option.id),
      label: normalizeLowercaseStringOrEmpty(option.label),
    }))
    .find((option) => option.id === rawKey || option.label === rawKey)?.id;
}

export function isThinkingLevelOptionForSession(
  session: ChatThinkingTarget | undefined,
  defaults: ThinkingSessionDefaults,
  level: string,
  catalog: readonly ModelCatalogEntry[] = [],
): boolean | undefined {
  return resolveThinkingProfileForSession(session, defaults, catalog)?.thinkingLevels?.some(
    (option) => {
      const id = normalizeThinkingOptionValue(option.id);
      return id === level || normalizeThinkLevel(option.label) === level;
    },
  );
}

export function resolveCurrentThinkingLevel(
  session: ChatThinkingTarget | undefined,
  defaults: ThinkingSessionDefaults,
  models: ModelCatalogEntry[],
): string {
  const persisted = session?.thinkingLevel?.trim();
  const profile = resolveThinkingProfileForSession(session, defaults, models);
  if (persisted) {
    return (
      profile?.thinkingLevels?.find(
        (level) =>
          normalizeThinkingOptionValue(level.id) === normalizeThinkingOptionValue(persisted),
      )?.label ?? persisted
    );
  }
  return profile?.thinkingDefault ?? t("common.unknown");
}

export function resolveChatThinkingSelectState(params: {
  catalog: readonly ModelCatalogEntry[];
  defaults?: SessionsListResult["defaults"] & { keepThinkingReset?: boolean };
  session?: ChatThinkingTarget;
  sessionKey: string;
  sessionsResult: SessionsListResult | null;
}): ChatThinkingSelectState {
  const session =
    params.session ??
    params.sessionsResult?.sessions?.find((row) =>
      areUiSessionKeysEquivalent(row.key, params.sessionKey),
    );
  const persisted = session?.thinkingLevel;
  const currentOverride =
    typeof persisted === "string" && persisted.trim()
      ? (normalizeThinkLevel(persisted) ?? persisted.trim())
      : "";
  const defaults = params.defaults ?? params.sessionsResult?.defaults;
  const profile = resolveThinkingProfileForSession(session, defaults, params.catalog);
  const seen = new Set<string>();
  const options: ChatThinkingSelectState["options"] = [];
  let ultra: ChatThinkingSelectState["options"][number] | undefined;
  let hasFallback = false;
  for (const level of profile?.thinkingLevels ?? []) {
    const value = normalizeThinkingOptionValue(level.id);
    if (!value || seen.has(value)) {
      continue;
    }
    if (level.fallback) {
      hasFallback = true;
      continue;
    }
    seen.add(value);
    const option = { value, label: formatThinkingOverrideLabel(value, level.label) };
    if (value === "ultra") {
      ultra = option;
    } else {
      options.push(option);
    }
  }
  const offOnly =
    profile?.reasoning === false && !ultra && options.length === 1 && options[0]?.value === "off";
  const useDefault = options.length === 0 && (hasFallback || ultra !== undefined);
  const nonReasoningOffOnly = offOnly && !params.defaults?.keepThinkingReset;
  if (offOnly) {
    options.length = 0;
  } else if (useDefault) {
    options.push({ value: "", label: t("chat.modelControls.default") });
  }
  if (params.defaults?.keepThinkingReset && currentOverride && !useDefault) {
    options.unshift({ value: "", label: t("chat.modelControls.default") });
  }
  if (ultra) {
    options.push(ultra);
  }
  const defaultLevel = profile?.thinkingDefault ?? "";
  const active = session?.effectiveThinkingLevel;
  const selected =
    currentOverride && !seen.has(currentOverride) && active && seen.has(active)
      ? active
      : currentOverride;
  const effectiveOverride = nonReasoningOffOnly && selected === "off" ? "" : selected;
  const defaultValue = normalizeThinkingOptionValue(defaultLevel);
  const named = !useDefault || (ultra !== undefined && defaultValue === "ultra");
  const inherited = {
    value: defaultValue,
    displayLabel: named
      ? formatInheritedThinkingLabel(defaultLevel)
      : t("chat.modelControls.default"),
    named,
  };
  const selectionValue = effectiveOverride || defaultValue;
  const selectionIndex =
    !effectiveOverride && !named
      ? 0
      : options.findIndex((option) => option.value === selectionValue);
  const source = effectiveOverride ? "override" : "default";
  const displayLabel = effectiveOverride
    ? (options[selectionIndex]?.label ?? formatThinkingOverrideLabel(effectiveOverride))
    : inherited.displayLabel;
  return {
    adjusted: selected !== currentOverride,
    selection:
      selectionIndex >= 0
        ? { kind: "anchored", source, value: selectionValue, displayLabel, index: selectionIndex }
        : { kind: "unanchored", source, value: selectionValue, displayLabel },
    inherited,
    options,
  };
}

export function normalizeThinkingOptionValue(raw: string): string {
  return normalizeThinkLevel(raw) ?? normalizeLowercaseStringOrEmpty(raw);
}

function formatInheritedThinkingLabel(effectiveLevel: string | null | undefined): string {
  if (!effectiveLevel) {
    return t("common.unknown");
  }
  const normalized = normalizeThinkingOptionValue(effectiveLevel);
  return `Inherited: ${formatThinkingLevelDisplayLabel(normalized)}`;
}

export function formatThinkingOverrideLabel(value: string, label?: string | null): string {
  const normalized = normalizeThinkingOptionValue(value);
  if (!normalized || normalized === "off") {
    return "Off";
  }
  return formatThinkingLevelDisplayLabel(label?.trim() || normalized);
}

const THINKING_LEVEL_LABELS = new Map([
  ["adaptive", "Adaptive"],
  ["minimal", "Minimal"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra high"],
  ["max", "Max"],
  ["ultra", "Ultra"],
]);

function formatThinkingLevelDisplayLabel(value: string): string {
  const raw = normalizeLowercaseStringOrEmpty(value);
  if (["on", "enable", "enabled"].includes(raw)) {
    return "On";
  }
  return (
    THINKING_LEVEL_LABELS.get(normalizeThinkingOptionValue(value)) ??
    value.charAt(0).toUpperCase() + value.slice(1)
  );
}
