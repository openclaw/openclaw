import path from "node:path";
import { rewriteConfigBackups } from "../config/backup-rotation.js";
import { isInternalIncludeWriteTarget, resolveConfigIncludeWritePath } from "../config/includes.js";
import { resolveIncludeRoots } from "../config/paths.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.js";
import { rejectConfigNonFiniteNumbers } from "../config/value-tree.js";
import { realpathViaExistingPrefixSync } from "../infra/path-containment.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import { classifyConfigSecretTarget } from "./config-secret-target.js";
import { deletePathStrict, getPath } from "./path-utils.js";
import { isRecord } from "./shared.js";
import { discoverConfigSecretTargets } from "./target-registry.js";

type ConfigBackupSource = {
  path: string;
  backupPaths: string[];
  prefix: readonly string[];
  writable: boolean;
};

export function listSecretsConfigBackupSources(
  snapshot: ConfigFileSnapshot,
  options: {
    env: NodeJS.ProcessEnv;
    includeFileTargetsForWrite?: Record<string, string>;
  },
): ConfigBackupSource[] {
  const backupBasePath = (filePath: string) =>
    path.join(
      realpathViaExistingPrefixSync(path.dirname(filePath)) ?? path.dirname(path.resolve(filePath)),
      path.basename(filePath),
    );
  const rootPath = realpathViaExistingPrefixSync(snapshot.path) ?? path.resolve(snapshot.path);
  const sources: ConfigBackupSource[] = [
    {
      path: rootPath,
      backupPaths: [...new Set([rootPath, backupBasePath(snapshot.path)])],
      prefix: [],
      writable: true,
    },
  ];
  const allowedRoots = resolveIncludeRoots(options.env);
  for (const ownership of snapshot.includeProvenance ?? []) {
    for (const targetPath of ownership.targetPaths ??
      (ownership.targetPath ? [ownership.targetPath] : [])) {
      const canonicalPath =
        options.includeFileTargetsForWrite?.[path.normalize(targetPath)] ??
        resolveConfigIncludeWritePath({
          configPath: snapshot.path,
          includePath: targetPath,
          allowedRoots,
        });
      const backupPaths = [canonicalPath, backupBasePath(targetPath)];
      const existing = sources.find(
        (source) =>
          source.path === canonicalPath && source.prefix.join("\0") === ownership.path.join("\0"),
      );
      if (existing) {
        existing.backupPaths = [...new Set([...existing.backupPaths, ...backupPaths])];
      } else {
        sources.push({
          path: canonicalPath,
          backupPaths: [...new Set(backupPaths)],
          prefix: ownership.path,
          writable: isInternalIncludeWriteTarget({
            configPath: snapshot.path,
            includePath: canonicalPath,
          }),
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

type ConfigBackupSelection = {
  snapshot: ConfigFileSnapshot;
  sources: readonly ConfigBackupSource[];
  targetPaths: readonly string[][];
  env: NodeJS.ProcessEnv;
};

function scrubSecretsConfigBackupSource(
  params: ConfigBackupSelection & {
    source: ConfigBackupSource;
    raw: string;
    backupPath: string;
    write: boolean;
  },
): string {
  const selectedPaths = new Set(params.targetPaths.map((segments) => JSON.stringify(segments)));
  const config = parseSecretsConfigBackup(params);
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
    return params.raw;
  }
  if (
    !params.source.writable ||
    (params.write &&
      !isInternalIncludeWriteTarget({
        configPath: params.snapshot.path,
        includePath: params.backupPath,
      }))
  ) {
    throw new Error(`Cannot scrub backups of external config include ${params.source.path}`);
  }
  const value =
    params.source.prefix.length === 0 ? config : getPath(config, [...params.source.prefix]);
  rejectConfigNonFiniteNumbers(value);
  return `${JSON.stringify(value ?? null, null, 2)}\n`;
}

export function createSecretsConfigBackupTransform(params: ConfigBackupSelection) {
  return (raw: string, configPath: string): string => {
    const matching = params.sources.filter((source) => source.path === configPath);
    if (matching.length === 0) {
      throw new Error(`Cannot identify config backup source ${configPath}`);
    }
    let scrubbed = raw;
    for (const source of matching) {
      scrubbed = scrubSecretsConfigBackupSource({
        ...params,
        source,
        raw: scrubbed,
        backupPath: `${configPath}.bak`,
        write: true,
      });
    }
    return scrubbed;
  };
}

export function scrubSecretsConfigBackups(
  params: ConfigBackupSelection & { write: boolean },
): string[] {
  const changedFiles = new Set<string>();
  for (const source of params.sources) {
    if (
      !params.targetPaths.some((segments) =>
        source.prefix.every((segment, index) => segments[index] === segment),
      )
    ) {
      continue;
    }
    for (const backupBase of source.backupPaths) {
      for (const changedPath of rewriteConfigBackups(
        backupBase,
        (raw, backupPath) => scrubSecretsConfigBackupSource({ ...params, source, raw, backupPath }),
        params.write,
      )) {
        changedFiles.add(changedPath);
      }
    }
  }
  return [...changedFiles];
}
