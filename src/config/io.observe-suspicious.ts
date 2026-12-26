import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { INCLUDE_KEY } from "./includes.js";
import { runConfigIoAsync, runConfigIoSync, type ConfigIoOperation } from "./io.effects.js";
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

function retainsSettings(before: unknown, after: unknown, root = true): boolean {
  if (Array.isArray(before)) {
    return Array.isArray(after) && before.length <= after.length && retainsListItems(before, after);
  }
  if (!isRecord(before)) {
    return true;
  }
  if (!isRecord(after) || !isDeepStrictEqual(before[INCLUDE_KEY], after[INCLUDE_KEY])) {
    return false;
  }
  return Object.keys(before).every(
    (key) =>
      key === INCLUDE_KEY ||
      (root && (key === "meta" || key === "$schema")) ||
      (Object.hasOwn(after, key) && retainsSettings(before[key], after[key], false)),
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
      const before =
        params.valid && baseline.hash
          ? yield* readConfigBaselineContent(deps, configPath, baseline.hash)
          : null;
      if (
        before === null ||
        !retainsSettings(before, params.parsed) ||
        Buffer.byteLength(JSON.stringify(params.parsed), "utf8") <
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
