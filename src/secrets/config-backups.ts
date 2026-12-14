import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { listLegacyTtsConfigMoves } from "../commands/doctor/shared/legacy-config-migrations.runtime.tts.js";
import { listLegacyWebConfigMoves } from "../commands/doctor/shared/legacy-web-tools-migrate.js";
import { ConfigBackupInspectionError, rewriteConfigBackups } from "../config/backup-rotation.js";
import {
  isInternalIncludeWriteTarget,
  readConfigIncludeFileWithGuards,
  resolveConfigIncludesForTopLevelKey,
  resolveConfigIncludeWritePath,
  type ConfigIncludeResolutionEvent,
} from "../config/includes.js";
import { resolveConfigWidePluginManifestRegistry } from "../config/io.plugin-metadata.js";
import { coerceConfig } from "../config/io.read-helpers.js";
import { projectLegacyAgentRosterEntries } from "../config/legacy.roster.js";
import { resolveIncludeRoots } from "../config/paths.js";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.js";
import type { SecretProviderConfig, SecretRef } from "../config/types.secrets.js";
import { rejectConfigNonFiniteNumbers, visitConfigValueTree } from "../config/value-tree.js";
import { realpathViaExistingPrefixSync } from "../infra/path-containment.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import {
  isManifestOwnerTrustedForInspection,
  passesManifestOwnerBasePolicy,
} from "../plugins/manifest-owner-policy.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import {
  deletePathStrict,
  getPath,
  setPathCreateStrict,
  setPathExistingStrict,
} from "./path-utils.js";
import { isBuiltInDefaultSecretProviderRef } from "./ref-contract.js";
import { hasConfiguredPlaintextSecretValue } from "./secret-value.js";
import { isRecord } from "./shared.js";
import type { DiscoveredConfigSecretTarget } from "./target-registry-types.js";
import { discoverConfigSecretTargets } from "./target-registry.js";

type ConfigBackupSource = {
  path: string;
  backupPaths: Set<string>;
  prefix: readonly string[];
  writable: boolean;
  root: boolean;
};

export function listSecretsConfigBackupSources(
  snapshot: ConfigFileSnapshot,
  options: {
    env: NodeJS.ProcessEnv;
    includeFileTargetsForWrite?: Record<string, string>;
  },
): ConfigBackupSource[] {
  const sources = new Map<string, ConfigBackupSource>();
  function addSource(canonicalPath: string, filePath: string, prefix: readonly string[]) {
    const key = JSON.stringify([canonicalPath, ...prefix]);
    let source = sources.get(key);
    if (!source) {
      source = {
        path: canonicalPath,
        backupPaths: new Set([canonicalPath]),
        prefix,
        root: filePath === snapshot.path,
        writable:
          filePath === snapshot.path ||
          isInternalIncludeWriteTarget({ configPath: snapshot.path, includePath: canonicalPath }),
      };
      sources.set(key, source);
    }
    const directory = path.dirname(path.resolve(filePath));
    source.backupPaths.add(
      path.join(realpathViaExistingPrefixSync(directory) ?? directory, path.basename(filePath)),
    );
  }
  addSource(
    realpathViaExistingPrefixSync(snapshot.path) ?? path.resolve(snapshot.path),
    snapshot.path,
    [],
  );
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
      addSource(canonicalPath, targetPath, ownership.path);
    }
  }
  return [...sources.values()];
}

function wrapSecretsConfigBackupSource(params: {
  value: unknown;
  source: ConfigBackupSource;
  snapshot: ConfigFileSnapshot;
}) {
  let value = params.value;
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
  return value;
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
      `Config backup is not valid JSON/JSON5: ${params.backupPath}. Repair or restore this file, then rerun secrets audit/apply.`,
    );
  }
  value = wrapSecretsConfigBackupSource({ ...params, value });
  if (!isRecord(value)) {
    throw new ConfigBackupInspectionError(
      `Config backup must contain a config object: ${params.backupPath}. Repair or restore this file, then rerun secrets audit/apply.`,
    );
  }
  return value;
}

export function parseSecretsConfigBackup(
  params: Parameters<typeof parseSecretsConfigBackupSource>[0] & { env: NodeJS.ProcessEnv },
) {
  const original = parseSecretsConfigBackupSource(params);
  return discoverSecretsConfigBackup(original, params);
}

function discoverSecretsConfigBackup(
  original: OpenClawConfig,
  params: { snapshot: ConfigFileSnapshot; env: NodeJS.ProcessEnv },
) {
  const targets: (DiscoveredConfigSecretTarget & {
    sourcePath: string[];
    restorePath?: string[];
    dropIfShadowed?: boolean;
  })[] = [];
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
  const discovery = { env: params.env, manifestRegistry };
  for (const target of discoverConfigSecretTargets(original, discovery)) {
    if (target.value !== undefined) {
      targets.push({ ...target, sourcePath: target.pathSegments });
    }
  }
  function alias(
    source: string[],
    target: string[],
    precedence: "current" | "legacy" = "current",
    restorePath?: string[],
  ) {
    const value = getPath(original, source);
    if (value === undefined) {
      return;
    }
    const mapped = {};
    setPathCreateStrict(mapped, target, value);
    for (const found of discoverConfigSecretTargets(mapped, discovery)) {
      if (found.value !== undefined && target.every((part, i) => found.pathSegments[i] === part)) {
        targets.push({
          ...found,
          dropIfShadowed: precedence === "current",
          sourcePath: [...source, ...found.pathSegments.slice(target.length)],
          restorePath,
        });
      }
    }
  }

  const memoryKey = ["remote", "apiKey"];
  for (const prefix of [[], ["agents", "defaults"]]) {
    alias([...prefix, "memorySearch", ...memoryKey], ["memory", "search", ...memoryKey]);
  }
  function agentMemory(source: string[], id: string) {
    alias(
      [...source, "memorySearch", ...memoryKey],
      ["agents", "entries", id, "memory", "search", ...memoryKey],
    );
  }
  for (const id of Object.keys(original.agents?.entries ?? {})) {
    agentMemory(["agents", "entries", id], id);
  }
  const list = getPath(original, ["agents", "list"]);
  if (Array.isArray(list)) {
    const { entries } = projectLegacyAgentRosterEntries(list);
    const projected = Object.fromEntries(entries.map(({ id, config }) => [id, config]));
    const indexes = new Map(entries.map(({ id, sourceIndex }) => [id, String(sourceIndex)]));
    const roster = { agents: { entries: projected } };
    for (const target of discoverConfigSecretTargets(roster, discovery)) {
      const [root, group, id, ...tail] = target.pathSegments;
      const index = id && indexes.get(id);
      if (
        root === "agents" &&
        group === "entries" &&
        index !== undefined &&
        target.value !== undefined
      ) {
        targets.push({ ...target, sourcePath: ["agents", "list", index, ...tail] });
      }
    }
    for (const { id, sourceIndex } of entries) {
      agentMemory(["agents", "list", String(sourceIndex)], id);
    }
  }
  const chat = ["channels", "googlechat"];
  const accounts = getPath(original, [...chat, "accounts"]);
  function serviceAccount(prefix: string[]) {
    alias([...prefix, "serviceAccountRef"], [...prefix, "serviceAccount"], "legacy");
  }
  serviceAccount(chat);
  if (isRecord(accounts)) {
    for (const id of Object.keys(accounts)) {
      serviceAccount([...chat, "accounts", id]);
    }
  }
  for (const field of [["apiKey"], ["env", "GEMINI_API_KEY"]]) {
    alias(
      ["skills", "entries", "nano-banana-pro", ...field],
      ["models", "providers", "google", "apiKey"],
      "current",
      ["skills", "entries", "nano-banana-pro", "apiKey"],
    );
  }
  for (const { source, target } of [
    ...listLegacyTtsConfigMoves(original),
    ...listLegacyWebConfigMoves(original),
  ]) {
    alias(source, target);
  }
  return { config: original, targets };
}

type ConfigBackupSelection = {
  snapshot: ConfigFileSnapshot;
  sources: readonly ConfigBackupSource[];
  backupRefs: ReadonlyMap<string, SecretRef>;
  providerUpserts?: Record<string, SecretProviderConfig>;
  nextConfig: OpenClawConfig;
  changedFiles: Set<string>;
  env: NodeJS.ProcessEnv;
  warnings: string[];
};

function selectSecretsConfigBackupCredentials(
  { config, targets }: ReturnType<typeof discoverSecretsConfigBackup>,
  backupRefs: ConfigBackupSelection["backupRefs"],
) {
  return targets.flatMap((target) => {
    const ref = backupRefs.get(JSON.stringify(target.pathSegments));
    if (!ref) {
      return [];
    }
    const existing = resolveConfigSecretRef({
      config,
      path: target.path,
      value: target.value,
      defaults: config.secrets?.defaults,
    });
    const replace =
      existing === null &&
      hasConfiguredPlaintextSecretValue(target.value, target.entry.expectedResolvedValue);
    if (!replace && !isDeepStrictEqual(existing, ref)) {
      return [];
    }
    const drop =
      target.entry.secretShape === "sibling_ref" ||
      (target.dropIfShadowed === true && getPath(config, target.pathSegments) !== undefined);
    return [{ target, ref, replace, drop }];
  });
}

function matchingRecoverySources(
  params: ConfigBackupSelection,
  ownership: ConfigIncludeResolutionEvent,
) {
  const paths = ownership.targetPaths ?? (ownership.targetPath ? [ownership.targetPath] : []);
  return params.sources.filter(
    (source) =>
      !source.root &&
      isDeepStrictEqual(source.prefix, ownership.path) &&
      paths.some(
        (file) => source.path === (realpathViaExistingPrefixSync(file) ?? path.resolve(file)),
      ),
  );
}

function resolveRecoveryConfigKey(
  config: OpenClawConfig,
  configPath: string,
  key: string,
  env: NodeJS.ProcessEnv,
  options: {
    onIncludeResolved?: (ownership: ConfigIncludeResolutionEvent) => void;
    replacement?: { path: string; raw: string };
  } = {},
): OpenClawConfig {
  return coerceConfig(
    resolveConfigIncludesForTopLevelKey(
      config,
      configPath,
      key,
      {
        readFile: (file) => fs.readFileSync(file, "utf8"),
        readFileWithGuards: (input) => {
          const raw = readConfigIncludeFileWithGuards(input);
          return options.replacement?.path ===
            (realpathViaExistingPrefixSync(input.resolvedPath) ?? path.resolve(input.resolvedPath))
            ? options.replacement.raw
            : raw;
        },
        parseJson: parseJsonWithJson5Fallback,
        onIncludeResolved: options.onIncludeResolved,
      },
      { allowedRoots: resolveIncludeRoots(env) },
    ),
  );
}

function scrubSecretsConfigBackupSource(
  params: ConfigBackupSelection & {
    source: ConfigBackupSource;
    raw: string;
    backupPath: string;
  },
): string {
  const parsed = parseSecretsConfigBackup(params);
  const { config } = parsed;
  let changed = false;
  let restored: OpenClawConfig | undefined;
  const root = params.source.root;
  function preserveProvider(ref: SecretRef) {
    const authored = params.snapshot.authoredConfig;
    restored ??= root
      ? resolveRecoveryConfigKey(config, params.source.path, "secrets", params.env)
      : params.nextConfig;
    const existing = restored.secrets?.providers?.[ref.provider];
    const provider =
      params.providerUpserts?.[ref.provider] ?? authored?.secrets?.providers?.[ref.provider];
    if (root) {
      resolveRecoveryConfigKey(config, params.source.path, "secrets", params.env, {
        onIncludeResolved: (ownership) => {
          for (const source of matchingRecoverySources(params, ownership)) {
            for (const backupBase of source.backupPaths) {
              rewriteConfigBackups(
                backupBase,
                (raw) => {
                  const historical = resolveRecoveryConfigKey(
                    config,
                    params.source.path,
                    "secrets",
                    params.env,
                    {
                      replacement: { path: source.path, raw },
                    },
                  );
                  const historicalProvider = historical.secrets?.providers?.[ref.provider];
                  if (
                    !isBuiltInDefaultSecretProviderRef(historical, ref) &&
                    (historicalProvider === undefined ||
                      !isDeepStrictEqual(historicalProvider, provider))
                  ) {
                    throw new ConfigBackupInspectionError(
                      `Cannot preserve recovery provider "${ref.provider}" in ${params.backupPath}. A managed secrets include has incompatible recovery settings. Reconcile its backup generations before applying this plan.`,
                    );
                  }
                  return raw;
                },
                false,
              );
            }
          }
        },
      });
    }
    if (
      isBuiltInDefaultSecretProviderRef(restored, ref) ||
      (provider && isDeepStrictEqual(existing, provider))
    ) {
      return;
    }
    if (root && provider?.source === ref.source && existing === undefined) {
      if (
        provider.source === "exec" &&
        "env" in provider &&
        Object.values(provider.env ?? {}).some((value) => value.length > 0)
      ) {
        throw new ConfigBackupInspectionError(
          `Cannot copy recovery provider "${ref.provider}" into ${params.backupPath} because it contains literal environment values. Use passEnv or reconcile the backup's provider settings before applying this plan.`,
        );
      }
      setPathCreateStrict(config, ["secrets", "providers", ref.provider], provider);
      changed = true;
      restored = undefined;
      return;
    }
    throw new ConfigBackupInspectionError(
      `Cannot preserve recovery provider "${ref.provider}" in ${params.backupPath}. Choose a distinct provider name or reconcile the backup's provider settings before applying this plan.`,
    );
  }
  for (const { target, ref, replace, drop } of selectSecretsConfigBackupCredentials(
    parsed,
    params.backupRefs,
  )) {
    if (!replace) {
      continue;
    }
    if (drop) {
      changed = deletePathStrict(config, target.sourcePath) || changed;
      continue;
    }
    if (target.restorePath) {
      if (!params.source.prefix.every((part, index) => target.restorePath?.[index] === part)) {
        throw new ConfigBackupInspectionError(
          `Cannot preserve recovery credential ${target.path} in ${params.backupPath}: its reference-capable restore path is outside this include. Reconcile the include and its backup generations at a reference-capable parent before applying this plan.`,
        );
      }
      deletePathStrict(config, target.sourcePath);
      setPathCreateStrict(config, target.restorePath, ref);
      changed = true;
    } else {
      changed = setPathExistingStrict(config, target.sourcePath, ref) || changed;
    }
    preserveProvider(ref);
  }
  if (root && params.sources.some((source) => source !== params.source)) {
    function preserveSelected(historical: ReturnType<typeof discoverSecretsConfigBackup>) {
      for (const { ref, drop } of selectSecretsConfigBackupCredentials(
        historical,
        params.backupRefs,
      )) {
        if (!drop) {
          preserveProvider(ref);
        }
      }
    }
    const inspected = new Set<ConfigBackupSource>();
    const relevantKeys = new Set<string>();
    for (const source of params.sources) {
      if (source === params.source) {
        continue;
      }
      const selectKeys = (historical: ReturnType<typeof discoverSecretsConfigBackup>) => {
        for (const { target } of selectSecretsConfigBackupCredentials(
          historical,
          params.backupRefs,
        )) {
          const key = source.prefix[0] ?? target.sourcePath[0];
          if (key) {
            relevantKeys.add(key);
          }
        }
      };
      selectKeys(
        parseSecretsConfigBackup({
          ...params,
          source,
          raw: readConfigIncludeFileWithGuards({
            includePath: source.path,
            resolvedPath: source.path,
            rootRealDir: fs.realpathSync(path.dirname(source.path)),
          }),
          backupPath: source.path,
        }),
      );
      for (const backupBase of source.backupPaths) {
        rewriteConfigBackups(
          backupBase,
          (raw, backupPath) => {
            selectKeys(parseSecretsConfigBackup({ ...params, source, raw, backupPath }));
            return raw;
          },
          false,
        );
      }
    }
    for (const key of relevantKeys) {
      resolveRecoveryConfigKey(config, params.source.path, key, params.env, {
        onIncludeResolved: (ownership) => {
          for (const source of matchingRecoverySources(params, ownership)) {
            if (inspected.has(source)) {
              continue;
            }
            inspected.add(source);
            preserveSelected(
              discoverSecretsConfigBackup(
                coerceConfig(
                  wrapSecretsConfigBackupSource({ ...params, source, value: ownership.value }),
                ),
                params,
              ),
            );
            for (const backupBase of source.backupPaths) {
              rewriteConfigBackups(
                backupBase,
                (raw, backupPath) => {
                  preserveSelected(
                    parseSecretsConfigBackup({ ...params, source, raw, backupPath }),
                  );
                  return raw;
                },
                false,
              );
            }
          }
        },
      });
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
      `Cannot scrub backups of external config include ${params.source.path}: ${params.backupPath} failed the internal include write-target containment check. Migrate that file with its owner or securely move its backup outside this backup set, then rerun secrets apply.`,
    );
  }
  if (
    params.sources.some((other) => other !== params.source && other.path === params.source.path)
  ) {
    throw new ConfigBackupInspectionError(
      `Cannot rewrite shared include backup ${params.backupPath}. Separate the shared settings before migrating an individual config path.`,
    );
  }
  const value =
    params.source.prefix.length === 0 ? config : getPath(config, [...params.source.prefix]);
  rejectConfigNonFiniteNumbers(value);
  visitConfigValueTree(value, (candidate) => {
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      !Number.isSafeInteger(candidate)
    ) {
      throw new ConfigBackupInspectionError(
        `Config backup ${params.backupPath} cannot be rewritten with lossless numeric precision. Convert large integer identifiers to strings with a lossless editor or securely move this backup outside the cleanup set, then rerun secrets apply.`,
      );
    }
    return true;
  });
  params.changedFiles.add(params.backupPath);
  return `${JSON.stringify(value ?? null, null, 2)}\n`;
}

export function createSecretsAuthoredIncludeTransforms(params: ConfigBackupSelection) {
  const transforms = new Map<string, (raw: string) => unknown>();
  for (const source of params.sources) {
    if (source.root) {
      continue;
    }
    const raw = readConfigIncludeFileWithGuards({
      includePath: source.path,
      resolvedPath: source.path,
      rootRealDir: fs.realpathSync(path.dirname(source.path)),
    });
    const transform = (current: string) =>
      scrubSecretsConfigBackupSource({
        ...params,
        source,
        raw: current,
        backupPath: source.path,
      });
    if (transform(raw) !== raw) {
      transforms.set(source.path, (current) => parseJsonWithJson5Fallback(transform(current)));
    }
  }
  return transforms;
}

export function createSecretsConfigBackupTransform(params: ConfigBackupSelection) {
  return (raw: string, configPath: string): string => {
    const backupPath = `${configPath}.bak`;
    let scrubbed = raw;
    for (const source of params.sources) {
      if (source.path === configPath) {
        scrubbed = scrubSecretsConfigBackupSource({ ...params, source, raw: scrubbed, backupPath });
      }
    }
    return scrubbed;
  };
}

export function scrubSecretsConfigBackups(params: ConfigBackupSelection, write: boolean): void {
  if (!params.backupRefs.size) {
    return;
  }
  for (const source of params.sources) {
    for (const backupBase of source.backupPaths) {
      rewriteConfigBackups(
        backupBase,
        (raw, backupPath) => scrubSecretsConfigBackupSource({ ...params, source, raw, backupPath }),
        write,
        params.warnings,
      );
    }
  }
}
