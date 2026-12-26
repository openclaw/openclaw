import { isRecord } from "@openclaw/normalization-core/record-coerce";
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

// A compact rewrite can drop settings even if other values grew. Compare authored
// paths, before defaults or includes can hide a loss. Reseeds may omit writer metadata.
function retainsSettings(before: unknown, after: unknown, root = true): boolean {
  if (Array.isArray(before)) {
    // List entries can move. Comparing by index would reject a reorder or insertion.
    return Array.isArray(after) && before.length <= after.length;
  }
  if (!isRecord(before)) {
    return true;
  }
  return (
    isRecord(after) &&
    Object.keys(before).every(
      (key) =>
        (root && (key === "meta" || key === "$schema")) ||
        (Object.hasOwn(after, key) && retainsSettings(before[key], after[key], false)),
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
    if (!baseline) {
      return [];
    }
    const reasons = resolveConfigShapeAnomalies(baseline, params);
    if (baseline.bytes >= 512 && params.bytes < Math.floor(baseline.bytes * 0.5)) {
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
        reasons.unshift(`size-drop-vs-last-good:${baseline.bytes}->${params.bytes}`);
      }
    }
    if (
      reasons.length === 0 &&
      params.lastObservedSuspiciousSignature === createInheritedConfigAnomalySignature(params.hash)
    ) {
      reasons.push(inheritedAnomalyReason);
    }
    return reasons;
  }
  return {
    sync: () => runConfigIoSync(inspect()),
    async: () => runConfigIoAsync(inspect()),
  };
}
