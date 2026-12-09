import type { InternalSessionEntry, SessionEntry } from "./types.js";

/** Host tools have a broader boundary than the original offline runner. */
export function antigravityHostFullAccessReceipt(model: string): string {
  return `gateway-host:${model}`;
}

/** Only an exact session pin identifies the route; effective defaults and last-run telemetry do not. */
export function resolvePinnedAntigravityModel(entry: SessionEntry): string | undefined {
  const model = entry.modelOverride;
  return entry.providerOverride === "antigravity-native" &&
    entry.agentRuntimeOverride === "antigravity-native" &&
    entry.modelOverrideSource !== "default" &&
    entry.modelOverrideSource !== "auto" &&
    typeof model === "string" &&
    model.length > 0 &&
    !model.includes("/")
    ? model
    : undefined;
}

/** Derive the only receipt a writer may commit, never from the replacement's private fields. */
export function resolveAntigravityFullAccessWrite(
  next: SessionEntry,
  previous: InternalSessionEntry | undefined,
  explicitModel?: string,
): string | undefined {
  if (next.permissionMode !== "full" || next.incognito) {
    return undefined;
  }
  const model = resolvePinnedAntigravityModel(next);
  if (!model) {
    return undefined;
  }
  const receipt = antigravityHostFullAccessReceipt(model);
  return explicitModel === model ||
    (previous?.sessionId === next.sessionId &&
      previous.lifecycleRevision === next.lifecycleRevision &&
      previous.permissionMode === "full" &&
      previous.antigravityFullAccessModel === receipt &&
      resolvePinnedAntigravityModel(previous) === model)
    ? receipt
    : undefined;
}
