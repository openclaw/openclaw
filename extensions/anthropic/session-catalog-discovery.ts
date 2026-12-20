import fs from "node:fs/promises";
import path from "node:path";
import { runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { parseDateFirstTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import {
  isRecord,
  normalizeBoundedOptionalString as readBoundedString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  type DesktopOverlay,
  emptyDesktopOverlay,
  MAX_STRING_LENGTH,
  readDesktopOverlay,
} from "./session-catalog-desktop.js";
import { resolveClaudeCatalogHomeDir } from "./session-catalog-home.js";
import {
  CLAUDE_CATALOG_IO_CONCURRENCY,
  CLAUDE_PARTIAL_SCAN_TTL_MS,
  CLAUDE_SESSION_SCAN_HARD_TTL_MS,
  type ClaudeProjectsTreeSnapshot,
  type ClaudeSessionScanContext,
  projectsDir,
  readClaudeCatalogMetadata,
  readJsonFile,
  readProjectsTreeSnapshot,
  safeSessionFileForScan,
  setBoundedCache,
} from "./session-catalog-scan.js";
import { collectTranscriptText } from "./session-catalog-transcript.js";
import type { ClaudeSessionCatalogSession } from "./session-catalog-types.js";

const MAX_CATALOG_DISCOVERY_FILES = 10_000;
const MAX_CATALOG_DISCOVERY_CACHE_ENTRIES = 20_000;
const MAX_CLAUDE_SESSION_SCAN_CACHE_ENTRIES = 8;
const MAX_CATALOG_METADATA_SCAN_BYTES = 64 * 1024 * 1024;
const CLI_ENTRYPOINTS = new Set(["cli", "sdk-cli", "sdk-ts"]);

type CatalogDiscoveryCacheEntry = {
  root: string;
  mtimeMs: number;
  size: number;
  sessionId: string;
  record: CatalogRecord | null;
  metadata: Pick<ClaudeSessionCatalogSession, "name" | "color">;
  sidechain: boolean;
};

type ClaudeSessionScanCacheEntry = {
  treeStamp: string;
  hardExpiresAt: number;
  records: Promise<ClaudeCliScan>;
};

const catalogDiscoveryCache = new Map<string, CatalogDiscoveryCacheEntry>();
const claudeSessionScanCache = new Map<string, ClaudeSessionScanCacheEntry>();

type ClaudeCliScan = Awaited<ReturnType<typeof scanClaudeSessions>>;
const mergedScans = new WeakMap<
  ClaudeCliScan,
  WeakMap<DesktopOverlay, Promise<ClaudeCatalogScan>>
>();

function applyCatalogDiscovery(
  records: Map<string, CatalogRecord>,
  sessionId: string,
  discovery: Pick<CatalogDiscoveryCacheEntry, "record" | "metadata">,
): void {
  const record = records.get(sessionId) ?? discovery.record;
  if (record) {
    records.set(sessionId, {
      ...record,
      ...discovery.metadata,
      name: discovery.metadata.name ?? record.name ?? discovery.record?.name ?? null,
    });
  }
}

type ClaudeCatalogScan = { records: CatalogRecord[]; truncated: boolean };

type CatalogRecord = ClaudeSessionCatalogSession & {
  filePath: string;
};

function isCliEntrypoint(value: unknown): value is string {
  return typeof value === "string" && CLI_ENTRYPOINTS.has(value);
}

async function readIndexRecords(context: ClaudeSessionScanContext, requestedId?: string) {
  const records = new Map<string, CatalogRecord>();
  const sidechainIds = new Set<string>();
  if (!context.resolvedRoot) {
    return { records, sidechainIds };
  }
  const { results: indexes } = await runTasksWithConcurrency({
    tasks: context.projectDirectories.map(({ directory, childNames, files }) => async () => ({
      directory,
      raw: childNames.includes("sessions-index.json")
        ? await readJsonFile(path.join(directory, "sessions-index.json"), {
            signature: files.get("sessions-index.json"),
            onIoFailure: () => {
              context.complete = false;
            },
          })
        : undefined,
    })),
    limit: CLAUDE_CATALOG_IO_CONCURRENCY,
    throwOnError: true,
  });
  for (const { directory, raw } of indexes) {
    if (!isRecord(raw) || !Array.isArray(raw.entries)) {
      continue;
    }
    for (const entry of raw.entries) {
      if (!isRecord(entry)) {
        continue;
      }
      const sessionId = readBoundedString(entry.sessionId, 256);
      if (!sessionId || (requestedId && sessionId.toLocaleLowerCase() !== requestedId)) {
        continue;
      }
      if (entry.isSidechain === true) {
        sidechainIds.add(sessionId);
        records.delete(sessionId);
        continue;
      }
      const indexedPath = readBoundedString(entry.fullPath, MAX_STRING_LENGTH);
      const safeFile = await safeSessionFileForScan(
        context,
        indexedPath ?? path.join(directory, `${sessionId}.jsonl`),
        sessionId,
      );
      if (!safeFile) {
        continue;
      }
      const createdAt = parseDateFirstTimestampMs(entry.created);
      const updatedAt =
        parseDateFirstTimestampMs(entry.modified) ?? parseDateFirstTimestampMs(entry.fileMtime);
      const summary = readBoundedString(entry.summary, 500);
      const firstPrompt = readBoundedString(entry.firstPrompt, 500);
      const gitBranch = readBoundedString(entry.gitBranch, 500);
      records.set(sessionId, {
        threadId: sessionId,
        name: summary ?? firstPrompt ?? null,
        cwd: readBoundedString(entry.projectPath, MAX_STRING_LENGTH),
        status: "stored",
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(updatedAt !== undefined ? { updatedAt, recencyAt: updatedAt } : {}),
        source: "claude-cli",
        modelProvider: "anthropic",
        ...(gitBranch ? { gitBranch } : {}),
        archived: false,
        filePath: safeFile.filePath,
      });
    }
  }
  return { records, sidechainIds };
}

async function locateSessionFile(
  context: ClaudeSessionScanContext,
  sessionId: string,
): Promise<string | undefined> {
  const fileName = `${sessionId}.jsonl`;
  for (const { directory, childNames } of context.projectDirectories) {
    if (!childNames.includes(fileName)) {
      continue;
    }
    const candidate = path.join(directory, fileName);
    const safeFile = await safeSessionFileForScan(context, candidate, sessionId);
    if (safeFile) {
      return safeFile.filePath;
    }
  }
  return undefined;
}

async function discoverCliRecords(
  context: ClaudeSessionScanContext,
  records: Map<string, CatalogRecord>,
  sidechainIds: Set<string>,
  requestedId?: string,
): Promise<boolean> {
  const { root } = context;
  if (!context.resolvedRoot) {
    for (const [cachedPath, entry] of catalogDiscoveryCache) {
      if (entry.root === root) {
        catalogDiscoveryCache.delete(cachedPath);
      }
    }
    return false;
  }
  let discoveredFiles = 0;
  let scannedBytes = 0;
  let truncated = false;
  const seenFilePaths = new Set<string>();
  const pendingIndexedFiles = new Set([...records.values()].map((record) => record.filePath));
  const candidates: Array<{ directory: string; name: string; sessionId: string }> = [];
  collect: for (const { directory, childNames } of context.projectDirectories) {
    for (const name of childNames) {
      if (
        !name.endsWith(".jsonl") ||
        (requestedId && name.toLocaleLowerCase() !== `${requestedId}.jsonl`)
      ) {
        continue;
      }
      if (discoveredFiles >= MAX_CATALOG_DISCOVERY_FILES) {
        truncated = true;
        break collect;
      }
      discoveredFiles += 1;
      const sessionId = name.slice(0, -".jsonl".length);
      if (sessionId) {
        candidates.push({ directory, name, sessionId });
      }
    }
  }
  for (const { directory, name, sessionId } of candidates) {
    if (sidechainIds.has(sessionId)) {
      continue;
    }
    const fileStat = await safeSessionFileForScan(context, path.join(directory, name), sessionId);
    if (!fileStat) {
      continue;
    }
    const { filePath } = fileStat;
    if (records.has(sessionId) && !pendingIndexedFiles.delete(filePath)) {
      continue;
    }
    seenFilePaths.add(filePath);
    const cached = catalogDiscoveryCache.get(filePath);
    if (
      cached &&
      cached.root === root &&
      cached.mtimeMs === fileStat.mtimeMs &&
      cached.size === fileStat.size &&
      cached.sessionId === sessionId
    ) {
      if (cached.sidechain) {
        sidechainIds.add(sessionId);
      }
      applyCatalogDiscovery(records, sessionId, cached);
      continue;
    }
    const handle = await fs.open(filePath, "r").catch(() => {
      context.complete = false;
      return undefined;
    });
    if (!handle) {
      continue;
    }
    let cacheable = false;
    let record: CatalogRecord | null = null;
    let metadata: CatalogDiscoveryCacheEntry["metadata"] = {};
    try {
      const stat = await handle.stat();
      let aiTitle: string | undefined;
      let customTitle: string | undefined;
      let color: string | undefined;
      const inspectLine = (line: Buffer, metadataOnly: boolean): boolean => {
        let raw: unknown;
        try {
          raw = JSON.parse(line.toString("utf8")) as unknown;
        } catch {
          return false;
        }
        if (!isRecord(raw) || raw.sessionId !== sessionId) {
          return false;
        }
        if (raw.type === "ai-title") {
          aiTitle = readBoundedString(raw.aiTitle, 500);
          return false;
        }
        if (raw.type === "custom-title") {
          customTitle = readBoundedString(raw.customTitle, 500);
          return false;
        }
        if (raw.type === "agent-color") {
          color = readBoundedString(raw.agentColor, MAX_STRING_LENGTH);
          return false;
        }
        if (metadataOnly) {
          return false;
        }
        if (typeof raw.entrypoint === "string" && !isCliEntrypoint(raw.entrypoint)) {
          return true;
        }
        if (isCliEntrypoint(raw.entrypoint) && raw.isSidechain === true) {
          sidechainIds.add(sessionId);
          return true;
        }
        if (
          !isCliEntrypoint(raw.entrypoint) ||
          raw.type !== "user" ||
          raw.isMeta === true ||
          !isRecord(raw.message) ||
          raw.message.role !== "user"
        ) {
          return false;
        }
        const fragments: string[] = [];
        collectTranscriptText(raw.message.content, fragments);
        const firstPrompt = readBoundedString(fragments[0], 500);
        const createdAt = parseDateFirstTimestampMs(raw.timestamp);
        const cliVersion = readBoundedString(raw.version, 256);
        const gitBranch = readBoundedString(raw.gitBranch, 500);
        record = {
          threadId: sessionId,
          name: firstPrompt ?? null,
          cwd: readBoundedString(raw.cwd, MAX_STRING_LENGTH),
          status: "stored",
          ...(createdAt !== undefined ? { createdAt } : {}),
          updatedAt: stat.mtimeMs,
          recencyAt: stat.mtimeMs,
          source: "claude-cli",
          modelProvider: "anthropic",
          ...(cliVersion ? { cliVersion } : {}),
          ...(gitBranch ? { gitBranch } : {}),
          archived: false,
          filePath,
        };
        return true;
      };
      const scan = await readClaudeCatalogMetadata(
        handle,
        stat.size,
        MAX_CATALOG_METADATA_SCAN_BYTES - scannedBytes,
        inspectLine,
      );
      scannedBytes += scan.scannedBytes;
      metadata = { name: customTitle ?? aiTitle, color };
      applyCatalogDiscovery(records, sessionId, { record, metadata });
      cacheable = scan.complete;
    } finally {
      await handle.close();
    }
    if (cacheable) {
      setBoundedCache(
        catalogDiscoveryCache,
        filePath,
        {
          root,
          mtimeMs: fileStat.mtimeMs,
          size: fileStat.size,
          sessionId,
          record,
          metadata,
          sidechain: sidechainIds.has(sessionId),
        },
        MAX_CATALOG_DISCOVERY_CACHE_ENTRIES,
      );
    }
    if (scannedBytes >= MAX_CATALOG_METADATA_SCAN_BYTES) {
      truncated = true;
      break;
    }
  }
  if (!truncated && !requestedId) {
    for (const [cachedPath, entry] of catalogDiscoveryCache) {
      if (entry.root === root && !seenFilePaths.has(cachedPath)) {
        catalogDiscoveryCache.delete(cachedPath);
      }
    }
  }
  return truncated;
}

async function scanClaudeSessions(snapshot: ClaudeProjectsTreeSnapshot, requestedId?: string) {
  const context: ClaudeSessionScanContext = {
    ...snapshot,
    complete: snapshot.complete ?? false,
    safeFiles: new Map(),
    directoriesByPath: new Map(snapshot.projectDirectories.map((dir) => [dir.directory, dir])),
  };
  const indexed = await readIndexRecords(context, requestedId);
  const truncated = await discoverCliRecords(
    context,
    indexed.records,
    indexed.sidechainIds,
    requestedId,
  );
  return { ...indexed, context, truncated, requestedId };
}

async function mergeClaudeSessions(
  cli: ClaudeCliScan,
  desktop: DesktopOverlay,
): Promise<ClaudeCatalogScan> {
  const { context, sidechainIds } = cli;
  const records = new Map(cli.records);
  for (const sessionId of desktop.archived) {
    records.delete(sessionId);
  }
  for (const [sessionId, metadata] of desktop.active) {
    if (
      sidechainIds.has(sessionId) ||
      (cli.requestedId && sessionId.toLocaleLowerCase() !== cli.requestedId)
    ) {
      continue;
    }
    const existing = records.get(sessionId);
    const filePath = existing?.filePath ?? (await locateSessionFile(context, sessionId));
    if (!filePath) {
      continue;
    }
    const createdAt = metadata.createdAt ?? existing?.createdAt;
    const updatedAt = metadata.lastActivityAt ?? existing?.updatedAt;
    const { customGroup, pullRequest } = metadata;
    records.set(sessionId, {
      ...(existing ?? {
        threadId: sessionId,
        status: "stored" as const,
        modelProvider: "anthropic" as const,
        archived: false as const,
      }),
      name: metadata.title ?? existing?.name ?? null,
      cwd: metadata.cwd ?? existing?.cwd,
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt, recencyAt: updatedAt } : {}),
      ...(customGroup ? { customGroup } : {}),
      ...(pullRequest ? { pullRequest } : {}),
      source: "claude-desktop",
      color: undefined,
      filePath,
    });
  }
  const occurrences = new Map<string, number>();
  for (const directory of context.projectDirectories) {
    for (const name of directory.childNames) {
      if (name.endsWith(".jsonl")) {
        occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
      }
    }
  }
  for (const [id, record] of records) {
    if (context.complete && !cli.truncated && occurrences.get(`${id}.jsonl`) === 1) {
      records.set(id, { ...record, sourceHomeId: sha256Hex(record.filePath) });
    }
  }
  return {
    truncated: cli.truncated,
    records: [...records.values()].toSorted((left, right) => {
      const recency =
        (right.recencyAt ?? right.updatedAt ?? 0) - (left.recencyAt ?? left.updatedAt ?? 0);
      return recency || left.threadId.localeCompare(right.threadId);
    }),
  };
}

async function readCliScan(
  treeSnapshot: ClaudeProjectsTreeSnapshot,
  forceRefresh?: boolean,
  requestedId?: string,
): Promise<ClaudeCliScan> {
  const cacheKey = `${treeSnapshot.root}\0cli\0${requestedId ?? ""}`;
  const now = performance.now();
  const cached = claudeSessionScanCache.get(cacheKey);
  if (!forceRefresh && cached?.treeStamp === treeSnapshot.treeStamp && cached.hardExpiresAt > now) {
    setBoundedCache(
      claudeSessionScanCache,
      cacheKey,
      cached,
      MAX_CLAUDE_SESSION_SCAN_CACHE_ENTRIES,
    );
    return cached.records;
  }
  const entry = {
    treeStamp: treeSnapshot.treeStamp,
    hardExpiresAt: now + CLAUDE_SESSION_SCAN_HARD_TTL_MS,
    records: scanClaudeSessions(treeSnapshot, requestedId),
  };
  setBoundedCache(claudeSessionScanCache, cacheKey, entry, MAX_CLAUDE_SESSION_SCAN_CACHE_ENTRIES);
  try {
    const result = await entry.records;
    if (!result.context.complete) {
      entry.hardExpiresAt = performance.now() + CLAUDE_PARTIAL_SCAN_TTL_MS;
    }
    return result;
  } catch (error) {
    if (claudeSessionScanCache.get(cacheKey) === entry) {
      claudeSessionScanCache.delete(cacheKey);
    }
    throw error;
  }
}

export async function listClaudeSessions(
  homeDir = resolveClaudeCatalogHomeDir(),
  options: {
    forceRefresh?: boolean;
    configDir?: string;
    includeDesktop?: boolean;
    sessionId?: string;
  } = {},
): Promise<ClaudeCatalogScan> {
  const [cli, desktop] = await Promise.all([
    readProjectsTreeSnapshot(projectsDir(homeDir, options.configDir), options).then((snapshot) =>
      readCliScan(snapshot, options.forceRefresh, options.sessionId?.toLocaleLowerCase()),
    ),
    options.includeDesktop !== false
      ? readDesktopOverlay(homeDir, options.forceRefresh)
      : emptyDesktopOverlay,
  ]);
  let overlays = mergedScans.get(cli);
  if (!overlays) {
    overlays = new WeakMap();
    mergedScans.set(cli, overlays);
  }
  let merged = overlays.get(desktop);
  if (!merged) {
    merged = mergeClaudeSessions(cli, desktop);
    overlays.set(desktop, merged);
  }
  return merged;
}
