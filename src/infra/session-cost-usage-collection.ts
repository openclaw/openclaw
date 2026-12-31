import fs from "node:fs";
import path from "node:path";
import {
  resolveSessionArchiveReadPathPrefix,
  sessionArchiveCachePrefix,
  SESSION_ARCHIVE_ZSTD_SUFFIX,
} from "../config/sessions/archive-compression.js";
import {
  isPrimarySessionTranscriptFileName,
  isUsageCountedSessionTranscriptFileName,
  parseSessionArchiveTimestamp,
  parseUsageCountedSessionIdFromFileName,
  resolveUsageCountedPrimaryFileName,
} from "../config/sessions/artifacts.js";
import {
  createSqliteSessionFileMarkerFormatter,
  formatSqliteSessionFileMarker,
  parseSqliteSessionFileMarker,
  type SqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import { resolveSessionArtifactDirectory } from "../config/sessions/paths.js";
import type { SessionTranscriptStats } from "../config/sessions/session-accessor.sqlite-contract.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import { resolveRealpathOrAbsolute } from "./boundary-path.js";
import { ignoreMissingPath } from "./errno.js";
import type { UsageCostJsonlCheckpoint } from "./session-cost-usage-rollup-codec.js";
import type { UsageCostTranscriptFile } from "./session-cost-usage.types.js";

const USAGE_COST_TRANSCRIPT_STAT_CONCURRENCY = 32;
const MAX_EXACT_ARCHIVE_KEYS = 256;
const MAX_EXACT_ARCHIVE_KEY_LENGTH = 4096;

type UsageArchiveScope = {
  agentId: string;
  storePath: string;
  includePrimaryAliases: boolean;
};

export type UsageCostSqliteStats = (
  | SessionTranscriptStats
  | { maxSeq: number; lastMutationAtMs: number; eventCount: undefined; sizeBytes: undefined }
) &
  Pick<UsageCostTranscriptFile, "generation" | "cold" | "rewriteUpdatedAtMs">;

export type UsageCostCollectionAccess = {
  archiveScope?: UsageArchiveScope;
  deferredArchives?: ReadonlyMap<string, string>;
  missingArchivePaths?: Map<string, string | undefined>;
  env?: NodeJS.ProcessEnv;
  listSqliteMetadataStores: (storePath: string) => readonly string[];
  resolveSqliteStorePath: (agentId: string, storePath: string) => string;
  readSqliteArchives: (
    agentId: string,
    storePath: string,
    archiveNames: string[],
  ) => Promise<Array<{ archiveName: string; agentId: string; sessionId: string }>>;
  listSqliteInstances: (
    agentId: string,
    storePath: string,
  ) => Promise<
    Array<{ agentId: string; sessionId: string; updatedAtMs: number; generation?: string | null }>
  >;
  readSqliteStats: (
    markers: readonly SqliteSessionFileMarker[],
  ) => Promise<Array<UsageCostSqliteStats | undefined>>;
};

type UsageCostJsonlSource = {
  kind: "jsonl";
  recordedArchive?: true;
  aliases?: string[];
  sourcePath: string;
  sessionId?: string;
  mtimeMs: number;
  stats: fs.Stats;
};

export function matchesUsageArchiveSource(
  checkpoint: UsageCostJsonlCheckpoint,
  file: UsageCostTranscriptFile,
): boolean {
  return checkpoint.archivePrefix !== undefined
    ? checkpoint.archivePrefix === resolveSessionArchiveReadPathPrefix(file.sourcePath, ".")
    : checkpoint.device === file.device && checkpoint.inode === file.inode;
}

export function createUsageArchiveIndex(
  sources: Iterable<
    readonly [string, Pick<UsageCostTranscriptFile, "kind" | "sourcePath"> & { aliases?: string[] }]
  >,
) {
  const currentKeys = new Map<string, { primary: string; preferred: boolean }>();
  let exactPaths = true;
  for (const [primary, file] of sources) {
    if (file.kind !== "jsonl") {
      continue;
    }
    for (const sourcePath of [file.sourcePath, ...(file.aliases ?? [])]) {
      const compressed = sourcePath.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX);
      if (sourcePath === primary && !compressed) {
        continue;
      }
      const id = compressed ? resolveSessionArchiveReadPathPrefix(sourcePath, ".") : sourcePath;
      if (exactPaths) {
        const prior = currentKeys.get(id);
        exactPaths =
          !compressed &&
          sourcePath.length <= MAX_EXACT_ARCHIVE_KEY_LENGTH &&
          path.isAbsolute(sourcePath) &&
          !sessionArchiveCachePrefix(sourcePath) &&
          (!prior || prior.primary === primary);
      }
      currentKeys.set(id, { primary, preferred: sourcePath === file.sourcePath });
    }
  }
  if (!currentKeys.size) {
    return undefined;
  }
  const resolve = (key: string) => currentKeys.get(sessionArchiveCachePrefix(key) ?? key);
  const previous = new Map<string, { key: string; updatedAt: number; preferred: boolean }[]>();
  return {
    get exactKeys() {
      return exactPaths && currentKeys.size <= MAX_EXACT_ARCHIVE_KEYS
        ? [...currentKeys.keys()]
        : undefined;
    },
    currentKey: (key: string) => resolve(key)?.primary,
    hasPrior: (primary: string) => previous.has(primary),
    remember(key: string, updatedAt: number) {
      const owner = resolve(key);
      if (!owner || owner.primary === key) {
        return;
      }
      const entries = previous.get(owner.primary) ?? [];
      entries.push({ key, updatedAt, preferred: owner.preferred });
      previous.set(owner.primary, entries);
    },
    recoveryKeys(primary: string, selectedUpdatedAt?: number) {
      const entries = previous.get(primary) ?? [];
      // Rank the primary with this archive only when it came from the selected file.
      return [
        { key: primary, preferred: true, updatedAt: selectedUpdatedAt ?? -Infinity },
        ...entries,
      ]
        .toSorted((a, b) => Number(b.preferred) - Number(a.preferred) || b.updatedAt - a.updatedAt)
        .map((entry) => entry.key);
    },
    get size() {
      return previous.size;
    },
  };
}

type UsageCostSqliteFile = UsageCostTranscriptFile & { kind: "sqlite" };
type UsageCostTranscriptSource = UsageCostJsonlSource | UsageCostSqliteFile;

export function usageCostTranscriptSourceFile(
  source: UsageCostTranscriptSource,
): UsageCostTranscriptFile {
  if (source.kind === "sqlite") {
    return source;
  }
  const { sourcePath, stats } = source;
  return {
    filePath: resolveUsageCostTranscriptSourcePath(source),
    ...(source.aliases ? { aliases: source.aliases } : {}),
    sourcePath,
    kind: "jsonl",
    sessionId: source.sessionId,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    device: stats.dev,
    inode: stats.ino,
  };
}

async function listUsageCountedTranscriptFileSources(
  agentId: string,
  params: {
    minMtimeMs?: number;
    sessionIds?: ReadonlySet<string>;
    sessionsDir: string;
    storePath: string;
  } & UsageCostCollectionAccess,
): Promise<UsageCostJsonlSource[]> {
  const { sessionsDir, storePath } = params;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(sessionsDir, { withFileTypes: true });
  } catch (error) {
    return ignoreMissingPath(error) ?? [];
  }
  const transcripts = entries.filter(
    (entry) =>
      entry.isFile() &&
      isUsageCountedSessionTranscriptFileName(entry.name) &&
      (!params.sessionIds ||
        params.sessionIds.has(parseUsageCountedSessionIdFromFileName(entry.name) ?? "")) &&
      !sessionArchiveCachePrefix(path.join(sessionsDir, entry.name)),
  );
  const archiveNames = transcripts.map((entry) => entry.name);
  const stores = new Map(
    transcripts.length > 0
      ? params
          .listSqliteMetadataStores(storePath)
          .map((databasePath) => [resolveRealpathOrAbsolute(databasePath), databasePath])
      : [],
  );
  const archivesByStore = [];
  for (const databasePath of stores.values()) {
    archivesByStore.push(await params.readSqliteArchives(agentId, databasePath, archiveNames));
  }
  const archives = new Map(archivesByStore.flat().map((archive) => [archive.archiveName, archive]));
  const tasks = transcripts
    .filter((entry) => (archives.get(entry.name)?.agentId ?? agentId) === agentId)
    .map((entry) => async (): Promise<UsageCostJsonlSource | undefined> => {
      const filePath = path.join(sessionsDir, entry.name);
      try {
        const stats = await fs.promises.stat(filePath);
        return {
          kind: "jsonl",
          ...(archives.has(entry.name) ? { recordedArchive: true as const } : {}),
          sourcePath: filePath,
          sessionId:
            archives.get(entry.name)?.sessionId ??
            parseUsageCountedSessionIdFromFileName(entry.name) ??
            undefined,
          mtimeMs: stats.mtimeMs,
          stats,
        };
      } catch (error) {
        return ignoreMissingPath(error);
      }
    });
  const { firstError, hasError, results } = await runTasksWithConcurrency({
    tasks,
    limit: USAGE_COST_TRANSCRIPT_STAT_CONCURRENCY,
  });
  if (hasError) {
    throw firstError;
  }
  const selected = selectUsageCostSources(results, (file) => file.sessionId ?? file.sourcePath);
  for (const file of results) {
    const owner = file?.sessionId && selected.get(file.sessionId);
    if (file && owner && file !== owner) {
      (owner.aliases ??= []).push(file.sourcePath);
    }
  }
  const { minMtimeMs } = params;
  const sources = [...selected.values()];
  return minMtimeMs === undefined ? sources : sources.filter((file) => file.mtimeMs >= minMtimeMs);
}

export function compareUsageArchiveNames(left: string, right: string): number {
  const leftTimestamp =
    parseSessionArchiveTimestamp(left, "deleted") ??
    parseSessionArchiveTimestamp(left, "reset") ??
    0;
  const rightTimestamp =
    parseSessionArchiveTimestamp(right, "deleted") ??
    parseSessionArchiveTimestamp(right, "reset") ??
    0;
  return rightTimestamp - leftTimestamp || right.localeCompare(left);
}

export function selectUsageCostSources<
  T extends Pick<UsageCostTranscriptFile, "sourcePath" | "mtimeMs">,
>(results: readonly (T | undefined)[], keyOf: (file: T) => string) {
  const selected = new Map<string, T>();
  for (const file of results) {
    if (!file) {
      continue;
    }
    const key = keyOf(file);
    const prior = selected.get(key);
    if (
      !prior ||
      isPrimarySessionTranscriptFileName(path.basename(file.sourcePath)) ||
      (!isPrimarySessionTranscriptFileName(path.basename(prior.sourcePath)) &&
        (file.mtimeMs > prior.mtimeMs ||
          (file.mtimeMs === prior.mtimeMs &&
            compareUsageArchiveNames(
              path.basename(file.sourcePath),
              path.basename(prior.sourcePath),
            ) <= 0)))
    ) {
      selected.set(key, file);
    }
  }
  return selected;
}

async function readUsageCostSqliteFiles(
  markers: SqliteSessionFileMarker[],
  access: UsageCostCollectionAccess,
): Promise<Array<UsageCostSqliteFile | undefined>> {
  if (markers.length === 0) {
    return [];
  }
  const statsByIndex = await access.readSqliteStats(markers);
  return markers.map((marker, index): UsageCostSqliteFile | undefined => {
    const stats = statsByIndex[index];
    if (!stats) {
      return undefined;
    }
    const storePath = access.resolveSqliteStorePath(marker.agentId, marker.storePath);
    const filePath = formatSqliteSessionFileMarker({ ...marker, storePath });
    return {
      filePath,
      sourcePath: filePath,
      kind: "sqlite",
      mtimeMs: stats.lastMutationAtMs ?? 0,
      sessionId: marker.sessionId,
      size: stats.sizeBytes,
      eventCount: stats.eventCount,
      maxSeq: stats.maxSeq,
      generation: stats.generation,
      rewriteUpdatedAtMs: stats.rewriteUpdatedAtMs,
      cold: stats.cold,
    };
  });
}

type UsageCostSqliteEntry = Pick<
  UsageCostSqliteFile,
  "kind" | "sourcePath" | "sessionId" | "mtimeMs" | "generation"
>;

export function resolveUsageCostTranscriptSourcePath(
  source: Pick<UsageCostTranscriptFile, "kind" | "sourcePath" | "sessionId">,
): string {
  const { sourcePath } = source;
  if (source.kind === "sqlite") {
    return sourcePath;
  }
  if (sourcePath.endsWith(".jsonl")) {
    return path.normalize(sourcePath);
  }
  const primary = resolveUsageCountedPrimaryFileName(path.basename(sourcePath), source.sessionId);
  return primary ? path.join(path.dirname(sourcePath), primary) : sourcePath;
}

export async function listUsageCountedTranscriptFiles(
  agentId: string,
  params: { minMtimeMs: number; storePath: string } & UsageCostCollectionAccess,
): Promise<
  Array<{
    rollupKey: string;
    sessionFile: string;
    sessionId?: string;
    mtimeMs: number;
    observed: UsageCostTranscriptFile;
    recordedArchive?: true;
  }>
> {
  const files = await listUsageCountedTranscriptFileSources(normalizeAgentId(agentId), {
    ...params,
    minMtimeMs: undefined,
    sessionsDir: resolveSessionArtifactDirectory(params.storePath),
  });
  // An older restored primary can displace an in-range archive. Keep its identity
  // for SQL exclusions even though it does not belong on the requested page.
  return files.map((file) => {
    const observed = usageCostTranscriptSourceFile(file);
    return {
      recordedArchive: file.recordedArchive,
      rollupKey: observed.filePath,
      sessionFile: observed.sourcePath,
      sessionId: observed.sessionId,
      mtimeMs: observed.mtimeMs,
      observed,
    };
  });
}

export async function listUsageCountedTranscriptSources(
  agentId: string,
  params: {
    minMtimeMs?: number;
    sessionsDir?: string;
    storePath: string;
  } & UsageCostCollectionAccess,
): Promise<Array<UsageCostJsonlSource | UsageCostSqliteEntry>> {
  const logicalAgentId = normalizeAgentId(agentId);
  const { storePath } = params;
  const sessionsDir = params.sessionsDir ?? resolveSessionArtifactDirectory(storePath);
  const fileBacked = await listUsageCountedTranscriptFileSources(logicalAgentId, {
    ...params,
    sessionsDir,
    storePath,
  });
  const instances = (await params.listSqliteInstances(agentId, storePath)).filter(
    (instance) =>
      instance.agentId === logicalAgentId &&
      (params.minMtimeMs === undefined || instance.updatedAtMs >= params.minMtimeMs),
  );
  if (instances.length === 0) {
    return fileBacked;
  }
  const marker = createSqliteSessionFileMarkerFormatter(
    logicalAgentId,
    params.resolveSqliteStorePath(logicalAgentId, storePath),
  );
  const sqliteBacked = instances.map(
    ({ sessionId, updatedAtMs, generation }): UsageCostSqliteEntry => ({
      kind: "sqlite",
      sourcePath: marker(sessionId),
      sessionId,
      mtimeMs: updatedAtMs,
      generation,
    }),
  );
  if (fileBacked.length === 0) {
    return sqliteBacked;
  }
  const sqliteSessionIds = new Set(sqliteBacked.map((file) => file.sessionId).filter(Boolean));
  const canonicalFileBacked = fileBacked.filter(
    (file) => !file.sessionId || !sqliteSessionIds.has(file.sessionId),
  );
  return [...canonicalFileBacked, ...sqliteBacked];
}

export async function readUsageCostTranscriptSourceStats(
  sources: readonly (UsageCostJsonlSource | UsageCostSqliteEntry)[],
  access: UsageCostCollectionAccess,
): Promise<UsageCostTranscriptFile[]> {
  const files = sources
    .filter((source) => source.kind === "jsonl")
    .map(usageCostTranscriptSourceFile);
  const sqliteFiles = await readUsageCostSqliteFiles(
    sources
      .filter((source) => source.kind === "sqlite")
      .map((source) => parseSqliteSessionFileMarker(source.sourcePath)!),
    access,
  );
  return [...files, ...sqliteFiles.filter((file) => file !== undefined)];
}

async function readUsageJsonlSource(sourcePath: string): Promise<UsageCostJsonlSource | undefined> {
  if (sessionArchiveCachePrefix(sourcePath)) {
    return undefined;
  }
  try {
    const stats = await fs.promises.stat(sourcePath);
    return {
      kind: "jsonl",
      sourcePath,
      sessionId: parseUsageCountedSessionIdFromFileName(path.basename(sourcePath)) ?? undefined,
      mtimeMs: stats.mtimeMs,
      stats,
    };
  } catch (error) {
    return ignoreMissingPath(error);
  }
}

async function resolveUsageCostTranscriptSources(
  sessionFiles: readonly string[],
  access: UsageCostCollectionAccess,
): Promise<Array<UsageCostTranscriptSource | undefined>> {
  const markers = sessionFiles.map(parseSqliteSessionFileMarker);
  const sqliteFiles = await readUsageCostSqliteFiles(
    markers.filter((marker) => marker !== undefined),
    access,
  );
  const requestedSource = (file: UsageCostSqliteFile | undefined, index: number) =>
    file ? { ...file, sourcePath: sessionFiles[index]! } : undefined;
  if (sqliteFiles.length === sessionFiles.length) {
    return sqliteFiles.map(requestedSource);
  }
  let sqliteIndex = 0;
  const tasks = sessionFiles.map((sessionFile, index) => {
    if (markers[index]) {
      const file = requestedSource(sqliteFiles[sqliteIndex++], index);
      return async () => file;
    }
    return () => readUsageJsonlSource(sessionFile);
  });
  const { results, hasError, firstError } = await runTasksWithConcurrency<
    UsageCostTranscriptSource | undefined
  >({
    tasks,
    limit: USAGE_COST_TRANSCRIPT_STAT_CONCURRENCY,
  });
  if (hasError) {
    throw firstError;
  }
  return results;
}

// Reports must match the same file checkpoint as the refresh that wrote
// the shared key. A primary-only read already has the winning file.
async function selectTargetedSources(
  candidates: readonly string[],
  access: UsageCostCollectionAccess,
) {
  const sources = await resolveUsageCostTranscriptSources(candidates, access);
  const scope = access.archiveScope;
  if (!scope) {
    return sources;
  }
  const needsSelection = (file: UsageCostJsonlSource) =>
    scope.includePrimaryAliases ||
    !isPrimarySessionTranscriptFileName(path.basename(file.sourcePath));
  const directories = new Map<string, Set<string>>();
  for (const source of sources) {
    if (source?.kind !== "jsonl" || !source.sessionId || !needsSelection(source)) {
      continue;
    }
    const directory = path.dirname(source.sourcePath);
    const ids = directories.get(directory) ?? new Set<string>();
    ids.add(source.sessionId);
    directories.set(directory, ids);
  }
  if (directories.size === 0) {
    return sources;
  }
  const byPath = new Map<string, UsageCostJsonlSource>();
  for (const [sessionsDir, sessionIds] of directories) {
    const selected = await listUsageCountedTranscriptFileSources(normalizeAgentId(scope.agentId), {
      ...access,
      sessionsDir,
      sessionIds,
      storePath: scope.storePath,
    });
    for (const file of selected) {
      byPath.set(file.sourcePath, file);
      for (const alias of file.aliases ?? []) {
        byPath.set(alias, file);
      }
    }
  }
  return sources.map((source, index) => {
    if (!source && access.deferredArchives?.size) {
      const file = candidates[index]!;
      return parseSqliteSessionFileMarker(file) ? undefined : byPath.get(path.normalize(file));
    }
    return source?.kind === "jsonl" && source.sessionId && needsSelection(source)
      ? byPath.get(path.normalize(source.sourcePath))
      : source;
  });
}

export async function resolveUsageCostTranscriptFiles(
  sessionFiles: readonly string[],
  access: UsageCostCollectionAccess,
): Promise<Array<UsageCostTranscriptFile | undefined>> {
  const deferred = access.deferredArchives;
  const candidates = deferred?.size
    ? [...new Set([...sessionFiles, ...deferred.values()])]
    : sessionFiles;
  const selected = await selectTargetedSources(candidates, access);
  const files = selected.map((source) => source && usageCostTranscriptSourceFile(source));
  if (!deferred?.size) {
    return files;
  }
  const resolved = new Map(candidates.map((file, index) => [file, files[index]]));
  return sessionFiles.map((file) => {
    const previous = deferred.get(file);
    if (previous) {
      for (const candidate of [file, previous]) {
        if (!resolved.get(candidate)) {
          access.missingArchivePaths?.set(candidate, undefined);
        }
      }
    }
    return resolved.get(file) ?? (previous ? resolved.get(previous) : undefined);
  });
}

export async function resolveUsageCostTranscriptPaths(
  sessionFiles: readonly string[],
  access: UsageCostCollectionAccess,
): Promise<Array<string | undefined>> {
  const jsonl: number[] = [];
  const paths = sessionFiles.map((sessionFile, index) => {
    const marker = parseSqliteSessionFileMarker(sessionFile);
    if (!marker) {
      jsonl.push(index);
      return undefined;
    }
    const storePath = access.resolveSqliteStorePath(marker.agentId, marker.storePath);
    return formatSqliteSessionFileMarker({ ...marker, storePath });
  });
  if (jsonl.length) {
    const files = await resolveUsageCostTranscriptFiles(
      jsonl.map((index) => sessionFiles[index]!),
      access,
    );
    for (const [position, index] of jsonl.entries()) {
      paths[index] = files[position]?.filePath;
    }
  }
  return paths;
}
