import type fs from "node:fs";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { CONFIG_BACKUP_COUNT } from "./backup-rotation.js";
import { resolveConfigIoEffect, type ConfigIoOperation } from "./io.effects.js";
import type {
  ConfigHealthEntry,
  ConfigHealthFingerprint,
  ConfigHealthState,
} from "./io.health-state.types.js";
import {
  hashConfigRaw,
  hasConfigMeta,
  parseConfigJson5,
  resolveGatewayMode,
} from "./io.read-helpers.js";
import type { NormalizedConfigIoDeps } from "./io.read.types.js";
import { resolveConfigStatMetadata } from "./io.write-safety.js";

type ConfigFingerprintDeps = Pick<NormalizedConfigIoDeps, "fs">;

export function readConfigHealthEntry(
  state: ConfigHealthState,
  configPath: string,
): ConfigHealthEntry {
  const entry = state.entries?.[configPath];
  return isRecord(entry) ? entry : {};
}

// A previous writer may have rotated the only matching copy. These files
// provide comparison bytes only, never a replacement recovery target.
const baselineSuffixes = [
  ".last-good",
  ...Array.from({ length: CONFIG_BACKUP_COUNT }, (_, i) => (i === 0 ? ".bak" : `.bak.${i}`)),
];

export function* readConfigBaselineContent(
  deps: ConfigFingerprintDeps,
  configPath: string,
  hash: string,
): ConfigIoOperation<Record<string, unknown> | null> {
  for (const suffix of baselineSuffixes) {
    try {
      const file = `${configPath}${suffix}`;
      const raw = yield* resolveConfigIoEffect({
        sync: () => deps.fs.readFileSync(file, "utf8"),
        async: () => deps.fs.promises.readFile(file, "utf8"),
      });
      if (hashConfigRaw(raw) !== hash) {
        continue;
      }
      const parsed = parseConfigJson5(raw);
      return parsed.ok && isRecord(parsed.parsed) ? parsed.parsed : null;
    } catch {
      continue;
    }
  }
  return null;
}

export function createConfigHealthFingerprint(params: {
  raw: string;
  parsed: unknown;
  resolved?: unknown;
  stat: fs.Stats | null;
  observedAt?: string;
}): ConfigHealthFingerprint {
  return {
    hash: hashConfigRaw(params.raw),
    bytes: Buffer.byteLength(params.raw, "utf-8"),
    mtimeMs: params.stat?.mtimeMs ?? null,
    ctimeMs: params.stat?.ctimeMs ?? null,
    ...resolveConfigStatMetadata(params.stat),
    hasMeta: hasConfigMeta(params.parsed),
    gatewayMode: resolveGatewayMode(params.resolved ?? params.parsed),
    observedAt: params.observedAt ?? new Date().toISOString(),
  };
}

function createConfigFingerprintFromRead(params: {
  raw: string;
  stat: fs.Stats | null;
}): ConfigHealthFingerprint | null {
  const parsed = parseConfigJson5(params.raw);
  return parsed.ok && isRecord(parsed.parsed)
    ? createConfigHealthFingerprint({ raw: params.raw, parsed: parsed.parsed, stat: params.stat })
    : null;
}

export async function readConfigFingerprintForPath(
  deps: ConfigFingerprintDeps,
  configPath: string,
): Promise<ConfigHealthFingerprint | null> {
  try {
    const raw = await deps.fs.promises.readFile(configPath, "utf-8");
    const stat = await deps.fs.promises.stat(configPath).catch(() => null);
    return createConfigFingerprintFromRead({ raw, stat });
  } catch {
    return null;
  }
}

export function readConfigFingerprintForPathSync(
  deps: ConfigFingerprintDeps,
  configPath: string,
): ConfigHealthFingerprint | null {
  try {
    const raw = deps.fs.readFileSync(configPath, "utf-8");
    let stat: fs.Stats | null = null;
    try {
      stat = deps.fs.statSync(configPath, { throwIfNoEntry: false }) ?? null;
    } catch {}
    return createConfigFingerprintFromRead({ raw, stat });
  } catch {
    return null;
  }
}

export function extractRestoreErrorDetails(error: unknown): {
  code: string | null;
  message: string | null;
} {
  if (!error || typeof error !== "object") {
    return { code: null, message: typeof error === "string" ? error : null };
  }
  return {
    code: "code" in error && typeof error.code === "string" ? error.code : null,
    message: "message" in error && typeof error.message === "string" ? error.message : null,
  };
}
