import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionEntry } from "./types.js";

export type ModelOverrideProvenanceEntry = Pick<
  SessionEntry,
  | "providerOverride"
  | "modelOverride"
  | "modelOverrideSource"
  | "modelOverrideFallbackOriginProvider"
  | "modelOverrideFallbackOriginModel"
>;

export function hasLegacyAutoFallbackWithoutOrigin(
  entry:
    | Pick<
        ModelOverrideProvenanceEntry,
        | "modelOverrideSource"
        | "modelOverrideFallbackOriginProvider"
        | "modelOverrideFallbackOriginModel"
      >
    | null
    | undefined,
): boolean {
  return (
    entry?.modelOverrideSource === "auto" &&
    (!normalizeOptionalString(entry.modelOverrideFallbackOriginProvider) ||
      !normalizeOptionalString(entry.modelOverrideFallbackOriginModel))
  );
}

export function isStaleLegacyAutoFallback(
  entry: Parameters<typeof hasLegacyAutoFallbackWithoutOrigin>[0],
  stored: { provider: string; model: string },
  incoming: { provider: string; model?: string } | undefined,
): boolean {
  return (
    hasLegacyAutoFallbackWithoutOrigin(entry) &&
    (incoming?.provider !== stored.provider || incoming?.model !== stored.model)
  );
}

export function hasSessionAutoModelFallbackProvenance(
  entry: ModelOverrideProvenanceEntry | undefined,
  selected?: { provider: string; model: string },
): boolean {
  const provider = normalizeOptionalString(entry?.modelOverrideFallbackOriginProvider);
  const model = normalizeOptionalString(entry?.modelOverrideFallbackOriginModel);
  if (!entry || !provider || !model) {
    return false;
  }
  return entry.modelOverrideSource === "user"
    ? normalizeOptionalString(entry.providerOverride) === provider &&
        normalizeOptionalString(entry.modelOverride) === model &&
        (!selected || (selected.provider === provider && selected.model === model))
    : Boolean(
        normalizeOptionalString(entry.providerOverride) ||
        normalizeOptionalString(entry.modelOverride),
      );
}

export function hasUserPinnedModelSelection(
  entry: ModelOverrideProvenanceEntry | undefined,
): boolean {
  if (!entry?.modelOverride) {
    return false;
  }
  if (entry.modelOverrideSource === "user") {
    return true;
  }
  if (entry.modelOverrideSource !== undefined) {
    return false;
  }
  return !hasSessionAutoModelFallbackProvenance(entry);
}

export function resolveSessionModelOverrideSource(
  entry: ModelOverrideProvenanceEntry | undefined,
): "auto" | "user" | null {
  if (entry?.modelOverrideSource === "default") {
    return null;
  }
  if (!normalizeOptionalString(entry?.modelOverride)) {
    return null;
  }
  if (entry?.modelOverrideSource === "user" || entry?.modelOverrideSource === "auto") {
    return entry.modelOverrideSource;
  }
  return hasUserPinnedModelSelection(entry) ? "user" : "auto";
}

export function hasSessionAutoModelSelection(
  entry: ModelOverrideProvenanceEntry | undefined,
): boolean {
  return (
    resolveSessionModelOverrideSource(entry) === "auto" &&
    hasSessionAutoModelFallbackProvenance(entry)
  );
}

export function resolveSessionModelOverrideRouteResolution(
  entry:
    | Pick<
        SessionEntry,
        | "providerOverride"
        | "modelOverride"
        | "modelOverrideRouteResolution"
        | "modelOverrideFallbackOriginProvider"
        | "modelOverrideFallbackOriginModel"
      >
    | undefined,
): "raw" | "resolved" {
  return (
    entry?.modelOverrideRouteResolution ??
    (hasSessionAutoModelFallbackProvenance(entry) ? "resolved" : "raw")
  );
}

export function hasSessionActiveAutoModelFallback(
  entry: ModelOverrideProvenanceEntry | undefined,
): boolean {
  if (!entry) {
    return false;
  }
  if (
    !hasSessionAutoModelFallbackProvenance(entry) ||
    (entry.modelOverrideSource !== undefined && entry.modelOverrideSource !== "auto")
  ) {
    return false;
  }
  const originProvider = normalizeOptionalString(entry.modelOverrideFallbackOriginProvider);
  const originModel = normalizeOptionalString(entry.modelOverrideFallbackOriginModel);
  const overrideProvider = normalizeOptionalString(entry.providerOverride) ?? originProvider;
  const overrideModel = normalizeOptionalString(entry.modelOverride) ?? originModel;
  return overrideProvider !== originProvider || overrideModel !== originModel;
}
