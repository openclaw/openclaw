import type { FastMode } from "@openclaw/normalization-core/string-coerce";

type SessionPreferences = {
  thinkingLevel?: string;
  contextWindow?: string;
};

const preferenceFields = ["thinkingLevel", "contextWindow"] as const;

export type AgentPatchedSessionModelFallback = {
  prevModel: string;
  prevProvider: string;
  prevModelOverride?: string;
  prevProviderOverride?: string;
  prevModelOverrideSource?: "auto" | "user" | "default";
  prevModelOverrideRouteResolution?: "resolved";
  prevModelOverrideFallbackOriginProvider?: string;
  prevModelOverrideFallbackOriginModel?: string;
  prevAuthProfileOverride?: string;
  prevAuthProfileOverrideSource?: "auto" | "user" | "user-link";
  prevAuthProfileOverrideCompactionCount?: number;
  prevAuthProfileOverrideRequired?: true;
  prevContextWindow?: string;
  prevThinkingLevel?: string;
  prevFastMode?: FastMode | null;
  outgoingSpeeds?: { ts: number; fastMode: FastMode | null }[];
  preferencePatchTs?: Partial<Record<keyof SessionPreferences, number>>;
  lastValidatedPatchTs?: number;
  ts: number;
  source: "agent-patch";
};

export function createAgentPatchedSessionModelFallback(params: {
  model: string;
  provider: string;
  entry: SessionPreferences & {
    fastMode?: FastMode;
    modelOverride?: string;
    providerOverride?: string;
    modelOverrideSource?: "auto" | "user" | "default";
    modelOverrideRouteResolution?: "resolved";
    modelOverrideFallbackOriginProvider?: string;
    modelOverrideFallbackOriginModel?: string;
    authProfileOverride?: string;
    authProfileOverrideSource?: "auto" | "user" | "user-link";
    authProfileOverrideCompactionCount?: number;
    authProfileOverrideRequired?: true;
  };
  ts: number;
}): AgentPatchedSessionModelFallback {
  const { entry } = params;
  return {
    prevModel: params.model,
    prevProvider: params.provider,
    ...(entry.modelOverride ? { prevModelOverride: entry.modelOverride } : {}),
    ...(entry.providerOverride ? { prevProviderOverride: entry.providerOverride } : {}),
    ...(entry.modelOverrideSource ? { prevModelOverrideSource: entry.modelOverrideSource } : {}),
    ...(entry.modelOverrideRouteResolution
      ? { prevModelOverrideRouteResolution: entry.modelOverrideRouteResolution }
      : {}),
    ...(entry.modelOverrideFallbackOriginProvider
      ? { prevModelOverrideFallbackOriginProvider: entry.modelOverrideFallbackOriginProvider }
      : {}),
    ...(entry.modelOverrideFallbackOriginModel
      ? { prevModelOverrideFallbackOriginModel: entry.modelOverrideFallbackOriginModel }
      : {}),
    ...(entry.authProfileOverride ? { prevAuthProfileOverride: entry.authProfileOverride } : {}),
    ...(entry.authProfileOverrideSource
      ? { prevAuthProfileOverrideSource: entry.authProfileOverrideSource }
      : {}),
    ...(entry.authProfileOverrideCompactionCount !== undefined
      ? { prevAuthProfileOverrideCompactionCount: entry.authProfileOverrideCompactionCount }
      : {}),
    ...(entry.authProfileOverrideRequired
      ? { prevAuthProfileOverrideRequired: true as const }
      : {}),
    ...(entry.contextWindow ? { prevContextWindow: entry.contextWindow } : {}),
    ...(entry.thinkingLevel ? { prevThinkingLevel: entry.thinkingLevel } : {}),
    prevFastMode: entry.fastMode ?? null,
    ts: params.ts,
    source: "agent-patch",
  };
}

// Mark explicit preference edits with the pending switch that observed them.
// Speed belongs to the selected route and must roll back with its model.
function copyPreferences(
  target: AgentPatchedSessionModelFallback,
  source: SessionPreferences,
  revision: (field: keyof SessionPreferences) => number | undefined,
) {
  const next = { ...target };
  for (const key of preferenceFields) {
    const ts = revision(key);
    if (ts === undefined) {
      continue;
    }
    next.preferencePatchTs = { ...next.preferencePatchTs, [key]: ts };
    // Absent keys must compare equal after a reset and a storage round trip.
    const previous = key === "thinkingLevel" ? "prevThinkingLevel" : "prevContextWindow";
    if (source[key] === undefined) {
      delete next[previous];
    } else {
      next[previous] = source[key];
    }
  }
  return next;
}

export function realignModelFallbackPreferences(
  entry: SessionPreferences & { modelFallback?: AgentPatchedSessionModelFallback },
  fields: readonly string[],
) {
  const marker = entry.modelFallback;
  if (marker?.source === "agent-patch" && preferenceFields.some((key) => fields.includes(key))) {
    entry.modelFallback = copyPreferences(marker, entry, (key) =>
      fields.includes(key) ? marker.ts : undefined,
    );
  }
}

// Each in-flight validation only knows its starting speed. Capture the departure
// speed with the switch, bounding history even if no run settles for this session.
const MAX_PENDING_SPEEDS = 16;

export function advancePendingModelFallback(
  marker: AgentPatchedSessionModelFallback,
  outgoing: FastMode | undefined,
  now: number,
): AgentPatchedSessionModelFallback {
  return {
    ...marker,
    outgoingSpeeds: [
      ...(marker.outgoingSpeeds ?? []).slice(1 - MAX_PENDING_SPEEDS),
      { ts: marker.ts, fastMode: outgoing ?? null },
    ],
    ts: Math.max(now, marker.ts + 1),
  };
}

export function promoteValidatedModelFallback(
  validated: AgentPatchedSessionModelFallback,
  marker: AgentPatchedSessionModelFallback,
) {
  // A late success can promote its model, never erase edits since that switch.
  const speeds = marker.outgoingSpeeds;
  const outgoing = speeds?.find((item) => item.ts === validated.ts);
  const pending = speeds?.filter((item) => item.ts > validated.ts);
  return copyPreferences(
    {
      ...validated,
      ts: marker.ts,
      lastValidatedPatchTs: validated.ts,
      // An evicted switch must not resurrect a superseded fast-mode override.
      prevFastMode: speeds ? (outgoing?.fastMode ?? null) : validated.prevFastMode,
      ...(pending?.length ? { outgoingSpeeds: pending } : {}),
    },
    { thinkingLevel: marker.prevThinkingLevel, contextWindow: marker.prevContextWindow },
    (key) => {
      const ts = marker.preferencePatchTs?.[key];
      return ts !== undefined && ts >= validated.ts ? ts : undefined;
    },
  );
}
