import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { unsetConfigValueAtPath } from "./config-paths.js";
import { INCLUDE_KEY } from "./includes.js";
import { runConfigIoAsync, runConfigIoSync, type ConfigIoOperation } from "./io.effects.js";
import { AUTO_MANAGED_CONFIG_META_PATHS } from "./io.meta.js";
import { readConfigBaselineContent } from "./io.observe-state.js";
import type { NormalizedConfigIoDeps } from "./io.read.types.js";

type ConfigObserveSuspiciousBaseline = {
  hash?: string;
  bytes: number;
  gatewayMode: string | null;
};

function isUpdateChannelOnlyRoot(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "update") {
    return false;
  }
  const update = value.update;
  if (!isRecord(update)) {
    return false;
  }
  const updateKeys = Object.keys(update);
  return updateKeys.length === 1 && typeof update.channel === "string";
}

const inheritedAnomalyReason = "inherited-config-anomaly";

export function createInheritedConfigAnomalySignature(hash: string): string {
  return `${hash}:${inheritedAnomalyReason}`;
}

export function resolveConfigShapeAnomalies(
  baseline: ConfigObserveSuspiciousBaseline,
  params: { gatewayMode: string | null; parsed: unknown },
): string[] {
  const reasons: string[] = [];
  if (baseline.gatewayMode && !params.gatewayMode) {
    reasons.push("gateway-mode-missing-vs-last-good");
  }
  if (baseline.gatewayMode && isUpdateChannelOnlyRoot(params.parsed)) {
    reasons.push("update-channel-only-root");
  }
  return reasons;
}

function retainsListItems(before: readonly unknown[], after: readonly unknown[]): boolean {
  const counts = new Map<string, number>();
  for (const item of after) {
    const key = stableStringify(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const item of before) {
    const key = stableStringify(item);
    const count = counts.get(key);
    if (!count) {
      return false;
    }
    counts.set(key, count - 1);
  }
  return true;
}

// A ConfigMap can omit writer stamps. Compare the same settings for both
// key retention and size, without stripping user-owned migration progress.
function comparisonSettings(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) {
    return null;
  }
  const { $schema: _schema, ...settings } = value;
  if (isRecord(settings.meta)) {
    const meta = structuredClone(settings.meta);
    settings.meta = meta;
    for (const path of AUTO_MANAGED_CONFIG_META_PATHS) {
      unsetConfigValueAtPath(settings, [...path]);
    }
    if (isRecord(meta.migrations) && Object.keys(meta.migrations).length === 0) {
      delete meta.migrations;
    }
    if (Object.keys(meta).length === 0) {
      delete settings.meta;
    }
  }
  return settings;
}

function retainsSettings(before: unknown, after: unknown, underInclude = false): boolean {
  if (Array.isArray(before)) {
    return Array.isArray(after) && before.length <= after.length && retainsListItems(before, after);
  }
  if (!isRecord(before)) {
    // An empty object or blank string can clear a setting even when its key survives.
    return (
      before === after ||
      before === null ||
      (after != null &&
        typeof after !== "object" &&
        (typeof after !== "string" || after.trim() !== ""))
    );
  }
  if (!isRecord(after) || !isDeepStrictEqual(before[INCLUDE_KEY], after[INCLUDE_KEY])) {
    return false;
  }
  // A new sibling can override an included value, even deep in an existing
  // object. The root backup doesn't contain that value for comparison.
  const canOverride = underInclude || Object.hasOwn(before, INCLUDE_KEY);
  const keys = Object.keys(before);
  return (
    (!canOverride || keys.length === Object.keys(after).length) &&
    keys.every(
      (key) =>
        key === INCLUDE_KEY ||
        (Object.hasOwn(after, key) && retainsSettings(before[key], after[key], canOverride)),
    )
  );
}

export function createConfigObservationCheck(
  deps: Pick<NormalizedConfigIoDeps, "fs">,
  configPath: string,
  params: {
    hash: string;
    lastObservedSuspiciousSignature?: string | null;
    valid: boolean;
    bytes: number;
    gatewayMode: string | null;
    parsed: unknown;
    lastKnownGood?: ConfigObserveSuspiciousBaseline;
  },
) {
  function* inspect(): ConfigIoOperation<string[]> {
    const baseline = params.lastKnownGood;
    const inherited =
      params.lastObservedSuspiciousSignature === createInheritedConfigAnomalySignature(params.hash);
    if (!baseline) {
      return inherited ? [inheritedAnomalyReason] : [];
    }
    const reasons = resolveConfigShapeAnomalies(baseline, params);
    const shrank = baseline.bytes >= 512 && params.bytes < Math.floor(baseline.bytes * 0.5);
    if (shrank || inherited) {
      const before = comparisonSettings(
        params.valid ? yield* readConfigBaselineContent(deps, configPath, baseline) : null,
      );
      const after = before && comparisonSettings(params.parsed);
      if (
        !before ||
        !after ||
        !retainsSettings(before, after) ||
        Buffer.byteLength(JSON.stringify(after), "utf8") <
          Math.floor(Buffer.byteLength(JSON.stringify(before), "utf8") * 0.5)
      ) {
        reasons.unshift(
          shrank
            ? `size-drop-vs-last-good:${baseline.bytes}->${params.bytes}`
            : inheritedAnomalyReason,
        );
      }
    }
    return reasons;
  }
  return {
    sync: () => runConfigIoSync(inspect()),
    async: () => runConfigIoAsync(inspect()),
  };
}
