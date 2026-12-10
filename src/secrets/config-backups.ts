import fs from "node:fs";
import path from "node:path";
import { rewriteConfigBackups } from "../config/backup-rotation.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.js";
import { rejectConfigNonFiniteNumbers } from "../config/value-tree.js";
import { isPathInside } from "../security/scan-paths.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import { classifyConfigSecretTarget } from "./config-secret-target.js";
import { deletePathStrict, getPath } from "./path-utils.js";
import { isRecord } from "./shared.js";
import { discoverConfigSecretTargets } from "./target-registry.js";

type ConfigBackupSource = {
  path: string;
  prefix: readonly string[];
  writable: boolean;
};

export function listSecretsConfigBackupSources(snapshot: ConfigFileSnapshot): ConfigBackupSource[] {
  const sources: ConfigBackupSource[] = [{ path: snapshot.path, prefix: [], writable: true }];
  const configRoot = snapshot.includeProvenance?.length
    ? fs.realpathSync(path.dirname(snapshot.path))
    : undefined;
  for (const ownership of snapshot.includeProvenance ?? []) {
    for (const targetPath of ownership.targetPaths ??
      (ownership.targetPath ? [ownership.targetPath] : [])) {
      if (
        !sources.some(
          (source) =>
            source.path === targetPath && source.prefix.join("\0") === ownership.path.join("\0"),
        )
      ) {
        sources.push({
          path: targetPath,
          prefix: ownership.path,
          writable: configRoot !== undefined && isPathInside(configRoot, targetPath),
        });
      }
    }
  }
  return sources;
}

export function parseSecretsConfigBackup(params: {
  raw: string;
  backupPath: string;
  source: ConfigBackupSource;
  snapshot: ConfigFileSnapshot;
}): OpenClawConfig {
  let value: unknown;
  try {
    value = parseJsonWithJson5Fallback(params.raw);
  } catch {
    throw new Error(`Config backup is not valid JSON/JSON5: ${params.backupPath}`);
  }
  for (let index = params.source.prefix.length - 1; index >= 0; index--) {
    const segment = params.source.prefix[index]!;
    const parent =
      index === 0
        ? params.snapshot.config
        : getPath(params.snapshot.config, params.source.prefix.slice(0, index));
    if (Array.isArray(parent)) {
      const array: unknown[] = [];
      array[Number(segment)] = value;
      value = array;
    } else {
      value = { [segment]: value };
    }
  }
  if (!isRecord(value)) {
    throw new Error(`Config backup must contain a config object: ${params.backupPath}`);
  }
  return value;
}

export function scrubSecretsConfigBackups(params: {
  snapshot: ConfigFileSnapshot;
  targetPaths: readonly string[][];
  env: NodeJS.ProcessEnv;
  write: boolean;
}): string[] {
  const selectedPaths = new Set(params.targetPaths.map((segments) => JSON.stringify(segments)));
  const changedFiles = new Set<string>();
  for (const source of listSecretsConfigBackupSources(params.snapshot)) {
    if (
      !params.targetPaths.some((segments) =>
        source.prefix.every((segment, index) => segments[index] === segment),
      )
    ) {
      continue;
    }
    for (const changedPath of rewriteConfigBackups(
      source.path,
      (raw, backupPath) => {
        const config = parseSecretsConfigBackup({
          raw,
          backupPath,
          source,
          snapshot: params.snapshot,
        });
        let changed = false;
        for (const target of discoverConfigSecretTargets(config, { env: params.env })) {
          if (
            selectedPaths.has(JSON.stringify(target.pathSegments)) &&
            classifyConfigSecretTarget(config, target).plaintext
          ) {
            changed = deletePathStrict(config, target.pathSegments) || changed;
          }
        }
        if (!changed) {
          return raw;
        }
        if (!source.writable) {
          throw new Error(`Cannot scrub backups of external config include ${source.path}`);
        }
        const value = source.prefix.length === 0 ? config : getPath(config, [...source.prefix]);
        rejectConfigNonFiniteNumbers(value);
        return `${JSON.stringify(value ?? null, null, 2)}\n`;
      },
      params.write,
    )) {
      changedFiles.add(changedPath);
    }
  }
  return [...changedFiles];
}
