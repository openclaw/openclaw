import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { isImplicitPrimaryEraConfig } from "./implicit-primary-era.js";
import { INCLUDE_KEY } from "./includes.js";
import { runConfigIoAsync, runConfigIoSync, type ConfigIoOperation } from "./io.effects.js";
import { readConfigBaselineContent } from "./io.observe-state.js";
import type { NormalizedConfigIoDeps } from "./io.read.types.js";
import { compareOpenClawVersions } from "./version.js";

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
  // Stable serialization narrows the search, but JSON5 Infinity and "Infinity"
  // share a key. Consume one exact match so duplicates keep their original types.
  const buckets = new Map<string, unknown[]>();
  for (const item of after) {
    const key = stableStringify(item);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(item);
    } else {
      buckets.set(key, [item]);
    }
  }
  for (const item of before) {
    const bucket = buckets.get(stableStringify(item));
    if (!bucket) {
      return false;
    }
    const index = bucket.findIndex((candidate) => isDeepStrictEqual(item, candidate));
    if (index === -1) {
      return false;
    }
    bucket[index] = bucket[bucket.length - 1];
    bucket.pop();
  }
  return true;
}

// Doctor may consult the state database when the stamp is absent. A backup
// alone cannot prove that dropping it keeps the same implicit primary. Allow
// forward edits within one era without losing the older-binary guard.
function retainsWriterVersion(before: unknown, after: unknown): boolean {
  return (
    before === after ||
    (typeof before === "string" &&
      typeof after === "string" &&
      (compareOpenClawVersions(after, before) ?? -1) >= 0 &&
      isImplicitPrimaryEraConfig(undefined, before) ===
        isImplicitPrimaryEraConfig(undefined, after))
  );
}

// Keep migration progress in both comparisons. Only the editor hint and
// the separately checked writer version are irrelevant to the size of settings.
function comparisonSettings(value: unknown) {
  if (!isRecord(value)) {
    return null;
  }
  const { $schema: _schema, ...settings } = value;
  let version: unknown;
  if (isRecord(settings.meta)) {
    const { lastTouchedVersion, ...meta } = settings.meta;
    version = lastTouchedVersion;
    settings.meta = meta;
    if (isRecord(meta.migrations) && Object.keys(meta.migrations).length === 0) {
      delete meta.migrations;
    }
    if (Object.keys(meta).length === 0) {
      delete settings.meta;
    }
  }
  return { settings, version };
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
        !retainsWriterVersion(before.version, after.version) ||
        !retainsSettings(before.settings, after.settings) ||
        Buffer.byteLength(JSON.stringify(after.settings), "utf8") <
          Math.floor(Buffer.byteLength(JSON.stringify(before.settings), "utf8") * 0.5)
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
