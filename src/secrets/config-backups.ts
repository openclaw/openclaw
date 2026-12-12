import path from "node:path";
import { resolveDiscoveredChannelSetupPromotionSurface } from "../channels/plugins/setup-promotion-discovery.js";
import {
  normalizeLegacyNanoBananaSkill,
  seedMissingDefaultAccountsFromSingleAccountBase,
} from "../commands/doctor/shared/legacy-config-core-normalizers.js";
import { migrateLegacyMemorySearch } from "../commands/doctor/shared/legacy-config-migrations.runtime.agents.js";
import { migrateLegacyOpenAICodexProvider } from "../commands/doctor/shared/legacy-config-migrations.runtime.models.codex.js";
import { listLegacyChannelCredentialMoves } from "../commands/doctor/shared/legacy-config-migrations.runtime.tier-eval.js";
import { listLegacyTtsConfigMoves } from "../commands/doctor/shared/legacy-config-migrations.runtime.tts.js";
import { listLegacyWebConfigMoves } from "../commands/doctor/shared/legacy-web-tools-migrate.js";
import {
  planProviderRenames,
  type ProviderRename,
} from "../commands/doctor/shared/provider-rename.js";
import { ConfigBackupInspectionError, rewriteConfigBackups } from "../config/backup-rotation.js";
import { isInternalIncludeWriteTarget, resolveConfigIncludeWritePath } from "../config/includes.js";
import { resolveConfigWidePluginManifestRegistry } from "../config/io.plugin-metadata.js";
import { projectLegacyAgentRosterEntries } from "../config/legacy.roster.js";
import { resolveIncludeRoots } from "../config/paths.js";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.js";
import { rejectConfigNonFiniteNumbers, visitConfigValueTree } from "../config/value-tree.js";
import { realpathViaExistingPrefixSync } from "../infra/path-containment.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import {
  isManifestOwnerTrustedForInspection,
  passesManifestOwnerBasePolicy,
} from "../plugins/manifest-owner-policy.js";
import { loadBundledPluginPublicArtifactModuleFromCandidatesSync } from "../plugins/public-surface-loader.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import { deletePathStrict, getPath, setPathCreateStrict } from "./path-utils.js";
import { hasConfiguredPlaintextSecretValue } from "./secret-value.js";
import { isRecord } from "./shared.js";
import type { DiscoveredConfigSecretTarget } from "./target-registry-types.js";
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

function parseSecretsConfigBackupSource(params: {
  raw: string;
  backupPath: string;
  source: ConfigBackupSource;
  snapshot: ConfigFileSnapshot;
}): OpenClawConfig {
  let value: unknown;
  try {
    value = parseJsonWithJson5Fallback(params.raw);
  } catch {
    throw new ConfigBackupInspectionError(
      "parse",
      `Config backup is not valid JSON/JSON5: ${params.backupPath}. Repair or restore this file, then rerun secrets audit/apply.`,
    );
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
    throw new ConfigBackupInspectionError(
      "parse",
      `Config backup must contain a config object: ${params.backupPath}. Repair or restore this file, then rerun secrets audit/apply.`,
    );
  }
  return value;
}

export function parseSecretsConfigBackup(
  params: Parameters<typeof parseSecretsConfigBackupSource>[0] & { env: NodeJS.ProcessEnv },
) {
  const original = parseSecretsConfigBackupSource(params);
  const targets: (DiscoveredConfigSecretTarget & { sourcePath: string[] })[] = [];
  const liveConfig = params.snapshot.config;
  const normalizedConfig = normalizePluginsConfig(liveConfig.plugins);
  const registry = resolveConfigWidePluginManifestRegistry({ config: liveConfig, env: params.env });
  const manifestRegistry = {
    plugins: registry.plugins.filter(
      (plugin) =>
        plugin.origin === "bundled" ||
        (passesManifestOwnerBasePolicy({ plugin, normalizedConfig }) &&
          isManifestOwnerTrustedForInspection({
            plugin,
            normalizedConfig,
            rootConfig: liveConfig,
          })),
    ),
  };
  const rawAgents = getPath(original, ["agents"]);
  const agents = isRecord(rawAgents) ? rawAgents : undefined;
  const roster = Array.isArray(agents?.list)
    ? projectLegacyAgentRosterEntries(agents.list)
    : undefined;
  const configs: { config: Record<string, unknown>; roster?: typeof roster }[] = [
    { config: original },
  ];
  if (roster) {
    configs.push({
      config: {
        agents: {
          entries: Object.fromEntries(roster.entries.map(({ id, config }) => [id, config])),
        },
      },
      roster,
    });
  }
  for (const { config, roster: projection } of configs) {
    const sourceIndexes = new Map(
      projection?.entries.map(({ id, sourceIndex }) => [id, sourceIndex]),
    );
    const sourcePath = (segments: string[]) => {
      const index = sourceIndexes.get(segments[2] ?? "");
      return segments[0] === "agents" && segments[1] === "entries" && index !== undefined
        ? ["agents", "list", String(index), ...segments.slice(3)]
        : segments;
    };
    const moves = [
      ...listLegacyTtsConfigMoves(config),
      ...listLegacyWebConfigMoves(config),
      ...listLegacyChannelCredentialMoves(config),
    ];
    const onMove = (source: string[], target: string[]) => {
      moves.push({ source, target });
    };
    const migrated = structuredClone(config);
    migrateLegacyMemorySearch(migrated, [], onMove);
    normalizeLegacyNanoBananaSkill(migrated, [], onMove);
    migrateLegacyOpenAICodexProvider(migrated, [], onMove);
    seedMissingDefaultAccountsFromSingleAccountBase(migrated, [], {
      onMove,
      resolveSurface: (key) =>
        resolveDiscoveredChannelSetupPromotionSurface(key, liveConfig, manifestRegistry),
    });
    if (isRecord(config.talk)) {
      const owner = loadBundledPluginPublicArtifactModuleFromCandidatesSync<{
        migrateElevenLabsLegacyTalkConfig(raw: typeof config, move: typeof onMove): void;
      }>({ dirName: "elevenlabs", artifactCandidates: ["doctor-contract-api.js"] });
      owner?.migrateElevenLabsLegacyTalkConfig(config, onMove);
    }
    const voiceCallPath = ["plugins", "entries", "voice-call", "config"];
    const voiceCall = getPath(config, voiceCallPath);
    if (isRecord(voiceCall)) {
      const owner = loadBundledPluginPublicArtifactModuleFromCandidatesSync<{
        migrateVoiceCallLegacyConfigInput(params: { value: unknown; onMove: typeof onMove }): void;
      }>({ dirName: "voice-call", artifactCandidates: ["doctor-contract-api.js"] });
      owner?.migrateVoiceCallLegacyConfigInput({
        value: voiceCall,
        onMove: (source, target) =>
          onMove([...voiceCallPath, ...source], [...voiceCallPath, ...target]),
      });
    }
    if (getPath(config, ["models", "providers", "ollama"])) {
      const owner = loadBundledPluginPublicArtifactModuleFromCandidatesSync<{
        providerRenames: readonly ProviderRename[];
      }>({ dirName: "ollama", artifactCandidates: ["doctor-contract-api.js"] });
      for (const { from, to } of planProviderRenames(config, owner?.providerRenames ?? [])) {
        onMove(["models", "providers", from], ["models", "providers", to]);
      }
    }
    for (const target of discoverConfigSecretTargets(config, {
      env: params.env,
      manifestRegistry,
    })) {
      const originalPath = sourcePath(target.pathSegments);
      const value = getPath(original, originalPath);
      if (value !== undefined) {
        targets.push({ ...target, value, sourcePath: originalPath });
      }
    }
    for (const move of moves) {
      const originalPath = sourcePath(move.source);
      const value = getPath(original, originalPath);
      if (value === undefined) {
        continue;
      }
      const mapped = {};
      setPathCreateStrict(mapped, move.target, value);
      for (const target of discoverConfigSecretTargets(mapped, {
        env: params.env,
        manifestRegistry,
      })) {
        targets.push({
          ...target,
          sourcePath: [...originalPath, ...target.pathSegments.slice(move.target.length)],
        });
      }
    }
  }
  const config = original;
  return { original, config, targets };
}

type ConfigBackupSelection = {
  snapshot: ConfigFileSnapshot;
  sources: readonly ConfigBackupSource[];
  targetPaths: readonly string[][];
  env: NodeJS.ProcessEnv;
  warnings?: string[];
};

function scrubSecretsConfigBackupSource(
  params: ConfigBackupSelection & {
    source: ConfigBackupSource;
    raw: string;
    backupPath: string;
  },
): string {
  const selectedPaths = new Set(params.targetPaths.map((segments) => JSON.stringify(segments)));
  const { original, config, targets } = parseSecretsConfigBackup(params);
  let changed = false;
  for (const target of targets) {
    if (
      selectedPaths.has(JSON.stringify(target.pathSegments)) &&
      resolveConfigSecretRef({
        config,
        path: target.path,
        value: target.value,
        defaults: config.secrets?.defaults,
      }) === null &&
      hasConfiguredPlaintextSecretValue(target.value, target.entry.expectedResolvedValue)
    ) {
      changed = deletePathStrict(original, target.sourcePath) || changed;
    }
  }
  if (!changed) {
    return params.raw;
  }
  if (
    !params.source.writable ||
    !isInternalIncludeWriteTarget({
      configPath: params.snapshot.path,
      includePath: params.backupPath,
    })
  ) {
    throw new ConfigBackupInspectionError(
      "containment",
      `Cannot scrub backups of external config include ${params.source.path}: ${params.backupPath} failed the internal include write-target containment check. Migrate that file with its owner or securely move its backup outside this backup set, then rerun secrets apply.`,
    );
  }
  const value =
    params.source.prefix.length === 0 ? original : getPath(original, [...params.source.prefix]);
  rejectConfigNonFiniteNumbers(value);
  visitConfigValueTree(value, (candidate) => {
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      !Number.isSafeInteger(candidate)
    ) {
      throw new ConfigBackupInspectionError(
        "precision",
        `Config backup ${params.backupPath} cannot be rewritten with lossless numeric precision. Convert large integer identifiers to strings with a lossless editor or securely move this backup outside the cleanup set, then rerun secrets apply.`,
      );
    }
    return true;
  });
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
    if (params.targetPaths.length === 0) {
      continue;
    }
    for (const backupBase of source.backupPaths) {
      for (const changedPath of rewriteConfigBackups(
        backupBase,
        (raw, backupPath) => scrubSecretsConfigBackupSource({ ...params, source, raw, backupPath }),
        params.write,
        (message) => {
          if (!params.warnings?.includes(message)) {
            params.warnings?.push(message);
          }
        },
      )) {
        changedFiles.add(changedPath);
      }
    }
  }
  return [...changedFiles];
}
