import fsSync from "node:fs";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { safeStatSync } from "@openclaw/fs-safe/path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeComparablePath, readRegularFile, statRegularFile } from "./fs-utils.js";
import { createSubsystemLogger } from "./openclaw-runtime-io.js";
import { isCronRunSessionKey } from "./openclaw-runtime-paths.js";
import {
  captureIncognitoMemoryReader,
  isDreamingNarrativeSessionStoreKey,
  extractAgentIdFromSessionPath,
  extractAgentIdFromSessionsDir,
  isCompactionCheckpointTranscriptFileName,
  isSessionArchiveArtifactName,
  isUsageCountedSessionTranscriptFileName,
  readSessionArchiveText,
  parseUsageCountedSessionIdFromFileName,
  readRestoredSessionTranscript,
  readTranscriptStatsAsync,
  readTranscriptStatsSync,
  resolveSessionTranscriptsDirForAgent,
  SessionTranscriptColdError,
  type SessionEntrySnapshot,
  streamSessionEntriesInWorker,
  warnPluginSdkDeprecation,
} from "./openclaw-runtime-session.js";
import { retryTransientMemoryRead } from "./read-retry.js";
import {
  attachSessionEntryResetRecallCutoff,
  isUsageCountedSessionArchiveTranscriptPath,
  readSessionEntryResetRecallCutoff,
  renderSessionEntry,
  renderSessionEntrySnapshot,
  sqliteSessionFileState,
  type SessionEntryRenderSink,
  type SessionEntryRenderedPage,
} from "./session-entry-render.js";
import { resolveBuildSessionSqliteIdentity } from "./session-entry-source.js";
import { assertBoundIncognitoMemorySyncAccess } from "./session-memory-authority.js";
import type { SessionResetRecallCutoff } from "./session-reset-recall.js";
import {
  listSessionTranscriptCorpusEntriesForAgent,
  type SessionTranscriptCorpusEntry,
} from "./session-transcript-corpus.js";
import type {
  MemorySessionSyncTarget,
  MemoryEntryProvenance,
  MemoryOriginClass,
  MemorySessionKind,
} from "./types.js";

export { sessionPathForSessionIdentity } from "./session-entry-render.js";
export {
  listSessionTranscriptCorpusEntriesForAgent,
  type SessionTranscriptCorpusEntry,
  type SessionTranscriptCorpusOptions,
} from "./session-transcript-corpus.js";
export { readTranscriptStatsBatchReadOnlyAsync } from "./openclaw-runtime-session.js";
export { readTranscriptStatsBatchReadOnlySync } from "./session-transcript-stats-read.js";

export type SessionFileEntry = {
  path: string;
  absPath: string;
  mtimeMs: number;
  revisionMs?: number;
  size: number;
  hash: string;
  content: string;
  lineMap: number[];
  messageTimestampsMs: number[];
  lineProvenance: MemoryEntryProvenance[];
  generatedByDreamingNarrative?: boolean;
  generatedByCronRun?: boolean;
  sessionKind: MemorySessionKind;
};

export type SessionFileState = Pick<
  SessionFileEntry,
  "path" | "absPath" | "mtimeMs" | "revisionMs" | "size"
>;

export type SessionEntryPage = {
  startLine: number;
  lines: string[];
  corpusLines?: Record<number, string>;
  lineMap: number[];
  entryIds?: Array<string | null>;
  messageTimestampsMs: number[];
  lineProvenance: MemoryEntryProvenance[];
};

export type SessionEntrySummary = SessionFileState &
  Pick<
    SessionFileEntry,
    "hash" | "generatedByDreamingNarrative" | "generatedByCronRun" | "sessionKind"
  > & {
    lineCount: number;
    lineOriginClasses: MemoryOriginClass[];
    prefixHash?: string;
    resume?: SessionEntryResume;
  };

export type SessionEntryResume = {
  generation: string;
  throughSeq: number;
  eventCount: number;
  sizeBytes: number;
  hash: string;
  lineCount: number;
  lineOriginClasses: MemoryOriginClass[];
  resetRecallCutoff: SessionResetRecallCutoff;
  turnOrigin: MemoryOriginClass;
  insideHeartbeatTurn: boolean;
  insideRecalledMemoryTurn: boolean;
};

export type SessionEntryStream = {
  prefixLineCount?: number;
  resume?: SessionEntryResume;
  onPage?: (page: SessionEntryPage) => void | Promise<void>;
  onReset?: () => void | Promise<void>;
};

export type { SessionEntrySnapshot } from "./openclaw-runtime-session.js";

export type BuildSessionEntryOptions = {
  generatedByDreamingNarrative?: boolean;
  generatedByCronRun?: boolean;
  sessionKind?: MemorySessionKind;
  sessionKey?: string;
  agentId?: string;
  sessionId?: string;
  storePath?: string;
  updatedAtMs?: number;
  forIngestion?: boolean;
  parseYieldEveryLines?: number;
  onTranscriptMessage?: (message: unknown, observedAt: number) => void;
};

type SessionTranscriptClassification = {
  dreamingNarrativeTranscriptPaths: ReadonlySet<string>;
  cronRunTranscriptPaths: ReadonlySet<string>;
};

type SessionTranscriptStoreEntry = {
  sessionFile?: unknown;
  sessionId?: unknown;
};

function shouldSkipTranscriptFileForDreaming(absPath: string): boolean {
  const fileName = path.basename(absPath);
  if (isCompactionCheckpointTranscriptFileName(fileName)) {
    return true;
  }
  if (
    isSessionArchiveArtifactName(fileName) &&
    !isUsageCountedSessionTranscriptFileName(fileName)
  ) {
    return true;
  }
  return false;
}

function resolveSessionStoreTranscriptResolvedPath(
  sessionsDir: string,
  entry: SessionTranscriptStoreEntry | undefined,
): string | null {
  if (typeof entry?.sessionFile === "string" && entry.sessionFile.trim().length > 0) {
    const sessionFile = entry.sessionFile.trim();
    return path.isAbsolute(sessionFile) ? sessionFile : path.resolve(sessionsDir, sessionFile);
  }
  if (typeof entry?.sessionId === "string" && entry.sessionId.trim().length > 0) {
    return path.join(sessionsDir, `${entry.sessionId.trim()}.jsonl`);
  }
  return null;
}

function isCanonicalSessionsDirForAgent(sessionsDir: string, agentId: string): boolean {
  return (
    normalizeComparablePath(sessionsDir) ===
    normalizeComparablePath(resolveSessionTranscriptsDirForAgent(agentId))
  );
}

async function loadSessionTranscriptClassificationForSessionsDir(
  sessionsDir: string,
): Promise<SessionTranscriptClassification> {
  const agentId = extractAgentIdFromSessionsDir(sessionsDir);
  if (agentId && isCanonicalSessionsDirForAgent(sessionsDir, agentId)) {
    return classifySessionTranscriptCorpusEntries(
      await listSessionTranscriptCorpusEntriesForAgent(agentId, { includeContentRevision: false }),
    );
  }
  const storePath = path.join(sessionsDir, "sessions.json");
  const store = readSessionTranscriptClassificationStore(storePath);
  const dreamingTranscriptPaths = new Set<string>();
  const cronRunTranscriptPaths = new Set<string>();
  for (const [sessionKey, entry] of Object.entries(store)) {
    const resolved = resolveSessionStoreTranscriptResolvedPath(sessionsDir, entry);
    if (!resolved) {
      continue;
    }
    const transcriptPath = normalizeComparablePath(resolved);
    if (isDreamingNarrativeSessionStoreKey(sessionKey)) {
      dreamingTranscriptPaths.add(transcriptPath);
    }
    if (isCronRunSessionKey(sessionKey)) {
      cronRunTranscriptPaths.add(transcriptPath);
    }
  }
  return {
    dreamingNarrativeTranscriptPaths: dreamingTranscriptPaths,
    cronRunTranscriptPaths,
  };
}

function readSessionTranscriptClassificationStore(
  storePath: string,
): Record<string, SessionTranscriptStoreEntry> {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(storePath, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, SessionTranscriptStoreEntry>;
  } catch {
    return {};
  }
}

function classifySessionTranscriptCorpusEntries(
  corpusEntries: readonly SessionTranscriptCorpusEntry[],
): SessionTranscriptClassification {
  const dreamingTranscriptPaths = new Set<string>();
  const cronRunTranscriptPaths = new Set<string>();
  for (const entry of corpusEntries) {
    if (entry.transcriptSource === "sqlite") {
      continue;
    }
    const normalizedPath = normalizeComparablePath(entry.sessionFile);
    if (entry.generatedByDreamingNarrative) {
      dreamingTranscriptPaths.add(normalizedPath);
    }
    if (entry.generatedByCronRun) {
      cronRunTranscriptPaths.add(normalizedPath);
    }
  }
  return {
    dreamingNarrativeTranscriptPaths: dreamingTranscriptPaths,
    cronRunTranscriptPaths,
  };
}

async function classifySessionTranscriptFromSessionStore(absPath: string): Promise<{
  generatedByDreamingNarrative: boolean;
  generatedByCronRun: boolean;
}> {
  const sessionsDir = path.dirname(absPath);
  const normalizedAbsPath = normalizeComparablePath(absPath);
  const primarySessionId = parseUsageCountedSessionIdFromFileName(path.basename(absPath));
  const normalizedPrimaryPath =
    primarySessionId && isSessionArchiveArtifactName(path.basename(absPath))
      ? normalizeComparablePath(path.join(sessionsDir, `${primarySessionId}.jsonl`))
      : null;
  const classification = await loadSessionTranscriptClassificationForSessionsDir(sessionsDir);
  const hasClassifiedPath = (paths: ReadonlySet<string>) =>
    paths.has(normalizedAbsPath) ||
    (normalizedPrimaryPath !== null && paths.has(normalizedPrimaryPath));
  return {
    generatedByDreamingNarrative: hasClassifiedPath(
      classification.dreamingNarrativeTranscriptPaths,
    ),
    generatedByCronRun: hasClassifiedPath(classification.cronRunTranscriptPaths),
  };
}

export function sessionPathForFile(absPath: string): string {
  const agentId = extractAgentIdFromSessionPath(absPath);
  return path
    .join("sessions", ...(agentId ? [agentId] : []), path.basename(absPath))
    .replace(/\\/g, "/");
}

export function parseCanonicalSessionSyncTargetFromPath(
  sessionFile: string,
): MemorySessionSyncTarget | null {
  const trimmed = sessionFile.trim();
  if (!trimmed) {
    return null;
  }
  const resolved = path.resolve(trimmed);
  const fileName = path.basename(resolved);
  const sessionId = parseUsageCountedSessionIdFromFileName(fileName);
  if (!sessionId || !isUsageCountedSessionTranscriptFileName(fileName)) {
    return null;
  }
  const agentId = extractAgentIdFromSessionPath(resolved);
  if (!agentId) {
    return null;
  }
  const canonicalSessionsDir = normalizeComparablePath(
    resolveSessionTranscriptsDirForAgent(agentId),
  );
  if (normalizeComparablePath(path.dirname(resolved)) !== canonicalSessionsDir) {
    return null;
  }
  return { agentId, sessionId };
}

/** @deprecated Await statSessionEntry. Final compatibility day: 2026-12-31; prepared statistics do not read SQLite. Removal in the first January 2027 stable release. */
export function statSessionEntrySync(
  absPath: string,
  opts: BuildSessionEntryOptions = {},
  transcriptStats?: ReturnType<typeof readTranscriptStatsSync>,
): SessionFileState | null {
  const sqliteIdentity = resolveBuildSessionSqliteIdentity(absPath, opts);
  if (sqliteIdentity) {
    if (!transcriptStats) {
      if (isMainThread) {
        warnPluginSdkDeprecation({
          family: "session-store",
          method: "statSessionEntrySync",
          replacement: "statSessionEntry",
        });
      }
      assertBoundIncognitoMemorySyncAccess(
        sqliteIdentity,
        "statSessionEntrySync",
        "statSessionEntry",
      );
    }
    const stats = transcriptStats ?? readTranscriptStatsSync(sqliteIdentity);
    return sqliteSessionFileState(absPath, sqliteIdentity, stats, opts.updatedAtMs);
  }
  const stat = safeStatSync(absPath);
  return stat?.isFile()
    ? {
        absPath,
        path: sessionPathForFile(absPath),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      }
    : null;
}

export async function statSessionEntry(
  absPath: string,
  opts: BuildSessionEntryOptions = {},
  transcriptStats?: ReturnType<typeof readTranscriptStatsSync>,
): Promise<SessionFileState | null> {
  const identity = resolveBuildSessionSqliteIdentity(absPath, opts);
  if (!identity) {
    return statSessionEntrySync(absPath, opts);
  }
  const stats = transcriptStats ?? (await readTranscriptStatsAsync(identity));
  return sqliteSessionFileState(absPath, identity, stats, opts.updatedAtMs);
}

type SessionEntryStreamInput = {
  absPath: string;
  options?: BuildSessionEntryOptions;
  stream?: SessionEntryStream;
};

function renderSink(
  stream: SessionEntryStream | undefined,
  signal?: AbortSignal,
): SessionEntryRenderSink {
  return {
    prefixLineCount: stream?.prefixLineCount,
    page:
      stream?.onPage || signal
        ? (page) => {
            signal?.throwIfAborted();
            return stream?.onPage?.(page);
          }
        : undefined,
    reset:
      stream?.onReset || signal
        ? () => {
            signal?.throwIfAborted();
            return stream?.onReset?.();
          }
        : undefined,
  };
}

export async function streamSessionEntry(
  absPath: string,
  opts: BuildSessionEntryOptions = {},
  stream?: SessionEntryStream,
  signal?: AbortSignal,
): Promise<SessionEntrySummary | null> {
  const [summary] = await streamSessionEntries([{ absPath, options: opts, stream }], signal);
  return summary ?? null;
}

export async function streamSessionEntries(
  inputs: readonly SessionEntryStreamInput[],
  signal?: AbortSignal,
): Promise<(SessionEntrySummary | null)[]> {
  signal?.throwIfAborted();
  const results: (SessionEntrySummary | null)[] = inputs.map(() => null);
  const workerIndexes: number[] = [];
  const otherEntries: Promise<void>[] = [];
  for (const [index, input] of inputs.entries()) {
    const options = input.options ?? {};
    const identity = resolveBuildSessionSqliteIdentity(input.absPath, options);
    const incognito = identity && captureIncognitoMemoryReader(identity);
    if (identity && !incognito) {
      workerIndexes.push(index);
      continue;
    }
    otherEntries.push(
      (incognito
        ? incognito.memoryEntry(input.absPath, options, renderSink(input.stream, signal))
        : buildSessionEntryFromSource(input.absPath, options, renderSink(input.stream, signal))
      ).then((summary) => {
        results[index] = summary;
      }),
    );
  }
  const streamWorkerEntries = async (indexes: readonly number[]) => {
    const workerInputs = indexes.map((index) => inputs[index]!);
    const pendingMessages = workerInputs.map(
      (): NonNullable<SessionEntryRenderedPage["messages"]> => [],
    );
    return await streamSessionEntriesInWorker(
      workerInputs.map(({ absPath, options = {}, stream }) => {
        const { onTranscriptMessage, ...rest } = options;
        return {
          absPath,
          options: { ...rest, ...resolveBuildSessionSqliteIdentity(absPath, options)! },
          pages: Boolean(stream?.onPage),
          messages: Boolean(onTranscriptMessage),
          ...(stream?.prefixLineCount !== undefined
            ? { prefixLineCount: stream.prefixLineCount }
            : { resume: options.forIngestion ? undefined : stream?.resume }),
        };
      }),
      async (offset, update) => {
        const { options, stream } = workerInputs[offset]!;
        if ("value" in update) {
          if ("summary" in update.value && update.value.summary) {
            for (const { message, observedAt } of pendingMessages[offset]!) {
              options?.onTranscriptMessage?.(message, observedAt);
            }
          }
          pendingMessages[offset] = [];
          return;
        }
        if ("reset" in update) {
          if (update.resetMessages) {
            pendingMessages[offset] = [];
          }
          await stream?.onReset?.();
          return;
        }
        const { messages, ...page } = update.page;
        for (const message of messages ?? []) {
          pendingMessages[offset]!.push(message);
        }
        if (page.lines.length > 0) {
          await stream?.onPage?.(page);
        }
      },
      signal,
    );
  };
  const prepareWorkerEntries = async () => {
    if (workerIndexes.length === 0) {
      return;
    }
    const prepared = await streamWorkerEntries(workerIndexes);
    for (const [offset, result] of prepared.entries()) {
      signal?.throwIfAborted();
      const index = workerIndexes[offset]!;
      if (!("cold" in result)) {
        results[index] =
          result.summary &&
          attachSessionEntryResetRecallCutoff(result.summary, result.resetRecallCutoff);
        continue;
      }
      const input = inputs[index]!;
      const identity = resolveBuildSessionSqliteIdentity(input.absPath, input.options ?? {})!;
      results[index] = await readRestoredSessionTranscript(
        identity,
        async () => {
          const [restored] = await streamWorkerEntries([index]);
          if (!restored || "cold" in restored) {
            throw new SessionTranscriptColdError(identity.sessionId);
          }
          return (
            restored.summary &&
            attachSessionEntryResetRecallCutoff(restored.summary, restored.resetRecallCutoff)
          );
        },
        undefined,
        signal,
      );
    }
  };
  const pending = [...otherEntries, prepareWorkerEntries()];
  try {
    await Promise.all(pending);
  } catch (error) {
    await Promise.allSettled(pending);
    throw error;
  }
  signal?.throwIfAborted();
  return results;
}

function collectSessionEntry() {
  let content: string[] = [];
  let lineMap: number[] = [];
  let messageTimestampsMs: number[] = [];
  let lineProvenance: MemoryEntryProvenance[] = [];
  return {
    stream: {
      onPage(page: SessionEntryPage) {
        content.push(page.lines.join("\n"));
        for (let index = 0; index < page.lines.length; index++) {
          lineMap.push(page.lineMap[index]!);
          messageTimestampsMs.push(page.messageTimestampsMs[index]!);
          lineProvenance.push(page.lineProvenance[index]!);
        }
      },
      onReset() {
        content = [];
        lineMap = [];
        messageTimestampsMs = [];
        lineProvenance = [];
      },
    } satisfies SessionEntryStream,
    finish(summary: SessionEntrySummary | null): SessionFileEntry | null {
      if (!summary) {
        return null;
      }
      const {
        lineCount: _lineCount,
        lineOriginClasses: _lineOriginClasses,
        prefixHash: _prefixHash,
        resume: _resume,
        ...state
      } = summary;
      return attachSessionEntryResetRecallCutoff(
        {
          ...state,
          content: content.join("\n"),
          lineMap,
          messageTimestampsMs,
          lineProvenance,
        },
        readSessionEntryResetRecallCutoff(summary),
      );
    },
  };
}

export async function buildSessionEntry(
  absPath: string,
  opts: BuildSessionEntryOptions = {},
): Promise<SessionFileEntry | null> {
  const [entry] = await buildSessionEntries([{ absPath, options: opts }]);
  return entry ?? null;
}

export async function buildSessionEntries(
  inputs: readonly { absPath: string; options?: BuildSessionEntryOptions }[],
): Promise<(SessionFileEntry | null)[]> {
  const collectors = inputs.map(() => collectSessionEntry());
  const summaries = await streamSessionEntries(
    inputs.map((input, index) => ({ ...input, stream: collectors[index]!.stream })),
  );
  return summaries.map((summary, index) => collectors[index]!.finish(summary));
}

export async function buildSessionEntryFromSnapshot(
  absPath: string,
  opts: BuildSessionEntryOptions & {
    agentId: string;
    sessionId: string;
    storePath: string;
  },
  snapshot: SessionEntrySnapshot,
  assertCurrent: () => void,
  sink: SessionEntryRenderSink = {},
): Promise<SessionEntrySummary | null> {
  const { onTranscriptMessage, ...options } = opts;
  const result = await renderSessionEntrySnapshot(
    absPath,
    {
      ...options,
      ...(onTranscriptMessage
        ? {
            onTranscriptMessage(message, observedAt) {
              assertCurrent();
              onTranscriptMessage(message, observedAt);
            },
          }
        : {}),
    },
    snapshot,
    {
      ...sink,
      page: sink.page
        ? (page) => {
            assertCurrent();
            return sink.page!(page);
          }
        : undefined,
      reset: sink.reset
        ? () => {
            assertCurrent();
            return sink.reset!();
          }
        : undefined,
    },
  );
  assertCurrent();
  return result;
}

async function buildSessionEntryFromSource(
  absPath: string,
  opts: BuildSessionEntryOptions,
  sink: SessionEntryRenderSink,
): Promise<SessionEntrySummary | null> {
  let source: Parameters<typeof renderSessionEntry>[2];
  try {
    const regularFile = await statRegularFile(absPath);
    if (regularFile.missing) {
      return null;
    }
    const stat = regularFile.stat;
    if (shouldSkipTranscriptFileForDreaming(absPath)) {
      return {
        path: sessionPathForFile(absPath),
        absPath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        hash: sha256Hex("\n\n"),
        lineCount: 0,
        lineOriginClasses: [],
        sessionKind: opts.sessionKind ?? "unknown",
      };
    }
    const raw = await retryTransientMemoryRead(
      async () =>
        isUsageCountedSessionArchiveTranscriptPath(absPath) && absPath.endsWith(".zst")
          ? readSessionArchiveText(absPath)
          : (await readRegularFile({ filePath: absPath })).buffer.toString("utf-8"),
      `read session transcript ${absPath}`,
    );
    const classification =
      opts.generatedByDreamingNarrative === undefined || opts.generatedByCronRun === undefined
        ? await classifySessionTranscriptFromSessionStore(absPath)
        : null;
    source = {
      kind: "file",
      raw,
      classification,
      absPath,
      path: sessionPathForFile(absPath),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    };
  } catch (err) {
    createSubsystemLogger("memory").debug(`Failed reading session file ${absPath}: ${String(err)}`);
    return null;
  }
  return await renderSessionEntry(absPath, opts, source, sink);
}
