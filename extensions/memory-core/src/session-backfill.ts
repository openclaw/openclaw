import path from "node:path";
import { listSessionTranscriptCorpusEntriesForAgent } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import type { MemorySearchResult } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import { removeBackfillDiaryEntries, writeBackfillDiaryEntries } from "./dreaming-dreams-file.js";
import {
  readSessionIngestionState,
  writeSessionIngestionState,
  type SessionIngestionFileState,
} from "./dreaming-ingestion-state.js";
import {
  findForgottenMemorySessionIds,
  recordMemoryEntryOrigins,
  type MemoryEntryOrigin,
} from "./memory-entry-origins.js";
import { withMemoryMutationAuthority } from "./memory-mutation-authority.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import { previewGroundedRemForFile } from "./rem-evidence.js";
import type {
  SessionBackfillDay,
  SessionBackfillExecution,
  SessionBackfillResult,
} from "./session-backfill-contract.js";
import {
  drainSessionBackfill,
  SESSION_BACKFILL_TOP_CANDIDATE_LIMIT,
} from "./session-backfill-drain.js";
import {
  markSessionBackfillRewindBaseline,
  openSessionBackfillJournal,
  type SessionBackfillJournal,
  type SessionBackfillCandidate,
  resetSessionBackfillIngestionState,
  rewindSessionBackfillIngestionState,
} from "./session-backfill-lifecycle.js";
import { normalizeSessionBackfillSelection } from "./session-backfill-selection.js";
import {
  SESSION_INGESTION_MAX_MESSAGES_PER_SWEEP,
  SESSION_INGESTION_SCORE,
  appendSessionCorpusLines,
  foreignSessionIngestionSource,
  mergeTrackedMessageHashes,
  resolveAdmissionPolicy,
  resolveSessionIngestionFileCap,
  scanSessionIngestionSource,
  sessionExclusionReasons,
  sessionIngestionSourceFromCorpus,
  trimTrackedSessionScopes,
  type SessionIngestionCandidate,
  type SessionIngestionSource,
  type SessionAdmissionPolicy,
  type SessionEntryOrigin,
} from "./session-ingestion.js";
import { buildPromotionMarker, hashMemoryContent } from "./short-term-promotion-memory-write.js";
import {
  readShortTermRecallEntries,
  recordShortTermRecalls,
  removeGroundedShortTermCandidates,
} from "./short-term-promotion.js";

const SESSION_BACKFILL_QUERY_PREFIX = "__dreaming_session_backfill__";

type SessionBackfillScan = {
  stateKey: string;
  revision: string;
  fileState: SessionIngestionFileState;
  snapshotMatched: boolean;
  endIndex: number;
  legacyMatch?: { firstLine: number; count: number };
  byTime: Map<string, SessionBackfillCandidate>;
  byLine: Map<string, number>;
};

type SessionBackfillDrain = { scans?: Map<string, SessionBackfillScan> };

type RunSessionBackfillParams = {
  assertCurrent?: () => void;
  agentId: string;
  workspaceDir: string;
  workspaceFileMode?: import("./workspace-file-mode.js").WorkspaceFileMode;
  pluginConfig?: Record<string, unknown>;
  from?: string;
  to?: string;
  limitDays?: number;
  rem?: boolean;
  apply?: boolean;
  rollback?: boolean;
  archiveFiles?: string[];
  nowMs?: number;
  timezone?: string;
};

async function listSessionBackfillSources(params: {
  agentId: string;
  archiveFiles: string[];
  admissionPolicy?: SessionAdmissionPolicy;
}): Promise<SessionIngestionSource[]> {
  const corpus = await listSessionTranscriptCorpusEntriesForAgent(params.agentId, {
    includeRetainedSqlite: true,
  });
  const forgottenSessionIds = await findForgottenMemorySessionIds({
    agentId: params.agentId,
    sessionIds: corpus.map((entry) => entry.sessionId),
  });
  const candidates = corpus
    .map((entry) => sessionIngestionSourceFromCorpus(entry, "backfill"))
    .filter((entry) => entry !== null);
  const excludedReasons = await sessionExclusionReasons(
    candidates,
    params.admissionPolicy,
    forgottenSessionIds,
  );
  const sources = candidates.filter((source) => !excludedReasons.has(source));
  const canonicalPaths = new Set(sources.map((entry) => path.resolve(entry.absolutePath)));
  for (const archiveFile of params.archiveFiles) {
    const source = foreignSessionIngestionSource(params.agentId, archiveFile);
    if (!canonicalPaths.has(source.absolutePath)) {
      sources.push(source);
      canonicalPaths.add(source.absolutePath);
    }
  }
  return sources.toSorted((a, b) =>
    a.sessionPath === b.sessionPath
      ? a.absolutePath.localeCompare(b.absolutePath)
      : a.sessionPath.localeCompare(b.sessionPath),
  );
}

function compareSessionBackfillCandidates(
  a: SessionIngestionCandidate,
  b: SessionIngestionCandidate,
): number {
  if (a.day !== b.day) {
    return a.day.localeCompare(b.day);
  }
  if (a.provenance.observedAt !== b.provenance.observedAt) {
    return a.provenance.observedAt - b.provenance.observedAt;
  }
  if (a.scope !== b.scope) {
    return a.scope.localeCompare(b.scope);
  }
  return a.lineNumber - b.lineNumber;
}

async function collectSessionBackfillCandidates(params: {
  journal: SessionBackfillJournal;
  sources: SessionIngestionSource[];
  files: Record<string, SessionIngestionFileState>;
  seenMessages: Record<string, string[]>;
  from?: string;
  to?: string;
  timezone?: string;
  drain?: SessionBackfillDrain;
}) {
  const candidates = new Map<string, SessionBackfillCandidate>();
  const copies = new Map<string, SessionIngestionCandidate>();
  const scans = new Map<string, SessionBackfillScan>();
  const perFileCap = resolveSessionIngestionFileCap(params.sources.length);
  for (const source of params.sources) {
    const sourceKey = JSON.stringify([source.stateKey, source.absolutePath]);
    const revision = JSON.stringify([source.contentRevision, source.buildOptions, source.scope]);
    const checkpoint = params.files[source.stateKey];
    const backfillCursor = checkpoint?.backfillContentLine ?? 0;
    let pending = params.drain?.scans?.get(sourceKey);
    if (
      !pending ||
      !source.contentRevision ||
      pending.revision !== revision ||
      pending.fileState.contentHash !== checkpoint?.contentHash ||
      (pending.fileState.backfillContentLine ?? pending.fileState.lastContentLine) !==
        backfillCursor
    ) {
      const scan = await scanSessionIngestionSource({
        source,
        previous: checkpoint ? { ...checkpoint, lastContentLine: backfillCursor } : undefined,
        seenMessages: params.seenMessages,
        timezone: params.timezone,
        verifyContent: true,
        includePreviouslySeen: true,
        classifyDay: (day) =>
          (params.from === undefined || day >= params.from) &&
          (params.to === undefined || day <= params.to)
            ? "include"
            : "block",
        acceptProvenance: (provenance) =>
          provenance.originClass === "owner" || provenance.originClass === "agent",
      });
      if (scan.status !== "scanned" || !scan.fileState) {
        continue;
      }
      const pendingCandidates: SessionBackfillCandidate[] = [];
      let legacyMatch = scan.legacyMatch;
      let endIndex = scan.fileState.lastContentLine;
      const consumedBeforeLine = scan.snapshotMatched
        ? (checkpoint?.lastContentLine ?? 0)
        : undefined;
      const entryIdsVerified = Boolean(scan.snapshotMatched && checkpoint?.entryIdsHash);
      const renderedCounts = new Map<string, number>();
      if (consumedBeforeLine !== undefined) {
        for (const candidate of scan.candidates) {
          if (candidate.contentIndex < consumedBeforeLine) {
            renderedCounts.set(
              candidate.rendered,
              (renderedCounts.get(candidate.rendered) ?? 0) + 1,
            );
          }
        }
      }
      for (const candidate of scan.candidates) {
        const prior = await params.journal.inspect(
          candidate,
          consumedBeforeLine !== undefined
            ? {
                consumedBeforeLine,
                entryIdsVerified,
                sameRenderedCount: renderedCounts.get(candidate.rendered),
              }
            : undefined,
        );
        if (prior === "copy") {
          if (!copies.has(candidate.stateKey)) {
            copies.set(candidate.stateKey, candidate);
          }
        } else if (prior === "unresolved") {
          endIndex = Math.min(endIndex, candidate.contentIndex);
          legacyMatch = {
            firstLine: Math.min(legacyMatch?.firstLine ?? Infinity, candidate.lineNumber),
            count: (legacyMatch?.count ?? 0) + 1,
          };
        } else if (prior !== "applied") {
          pendingCandidates.push(prior ? { ...candidate, existingCorpusLine: prior } : candidate);
        }
      }
      const byLine = new Map(
        pendingCandidates.map((candidate) => [candidate.hash, candidate.contentIndex] as const),
      );
      pending = {
        stateKey: source.stateKey,
        revision,
        fileState: scan.fileState,
        snapshotMatched: scan.snapshotMatched === true,
        endIndex,
        legacyMatch,
        byLine,
        byTime: new Map(
          pendingCandidates
            .toSorted(compareSessionBackfillCandidates)
            .map((candidate) => [candidate.hash, candidate]),
        ),
      };
    }
    scans.set(sourceKey, pending);
    let count = 0;
    for (const candidate of pending.byTime.values()) {
      if (!candidates.has(candidate.hash)) {
        candidates.set(candidate.hash, candidate);
      }
      if (++count === perFileCap) {
        break;
      }
    }
  }
  const selected = [...candidates.values()]
    .toSorted(compareSessionBackfillCandidates)
    .slice(0, SESSION_INGESTION_MAX_MESSAGES_PER_SWEEP);
  const byDay = new Map<string, SessionBackfillCandidate[]>();
  for (const candidate of selected) {
    const bucket = byDay.get(candidate.day) ?? [];
    bucket.push(candidate);
    byDay.set(candidate.day, bucket);
  }
  if (params.drain) {
    params.drain.scans = scans;
  }
  return { byDay, scans, copies: [...copies.values()] };
}

function summarizeDay(day: string, candidates: SessionIngestionCandidate[]): SessionBackfillDay {
  return {
    day,
    candidateCount: candidates.length,
    topCandidates: candidates
      .slice(0, SESSION_BACKFILL_TOP_CANDIDATE_LIMIT)
      .map((entry) => entry.snippet),
  };
}

async function buildSessionBackfillDiaryEntries(params: {
  agentId: string;
  days: Array<{ day: string; candidates: SessionIngestionCandidate[] }>;
  rem?: boolean;
}) {
  const origins: MemoryEntryOrigin[] = [];
  const markLine = (day: string, line: string, sources: SessionIngestionCandidate[]) => {
    const entryKey = `memory:session-backfill:${hashMemoryContent(JSON.stringify([day, line]))}`;
    for (const source of sources) {
      const origin = source.sessionOrigin;
      if (origin) {
        origins.push({
          entryKey,
          ...origin,
          sessionKey: origin.sessionKey ?? null,
          originClass: source.provenance.originClass,
          observedAt: source.provenance.observedAt,
        });
      }
    }
    return `${buildPromotionMarker(entryKey)}\n${line}`;
  };
  const entries = params.days.map(({ day, candidates }) => {
    let bodyLines: string[] | undefined;
    if (params.rem) {
      const relPath = `memory/${day}.md`;
      const file = previewGroundedRemForFile({
        relPath,
        content: `## Session transcript\n\n${candidates.map((candidate) => candidate.rendered).join("\n")}\n`,
        formatItem: (line, refs) =>
          markLine(
            day,
            line,
            candidates.filter((_, index) =>
              refs.some((ref) => {
                const [start, end = start] = ref
                  .slice(relPath.length + 1)
                  .split("-")
                  .map(Number);
                return index + 3 >= start! && index + 3 <= end!;
              }),
            ),
          ),
      });
      if (
        file.facts.length ||
        file.reflections.length ||
        file.memoryImplications.length ||
        file.candidates.length
      ) {
        bodyLines = file.renderedMarkdown.replace(/^##\s+/gm, "").split("\n");
      }
    }
    bodyLines ??= [
      `Session backfill found ${candidates.length} trusted candidate${candidates.length === 1 ? "" : "s"}.`,
      ...candidates
        .slice(0, SESSION_BACKFILL_TOP_CANDIDATE_LIMIT)
        .map((candidate) => markLine(day, `- ${candidate.snippet}`, [candidate])),
    ];
    return { isoDay: day, sourcePath: `memory/.dreams/session-corpus/${day}.txt`, bodyLines };
  });
  await recordMemoryEntryOrigins({ agentId: params.agentId, origins });
  return entries;
}

function coalesceBackfillClaims(
  results: Array<MemorySearchResult & { sessionOrigin?: SessionEntryOrigin }>,
) {
  const claims = new Map<
    string,
    Pick<MemorySearchResult, "path" | "startLine" | "endLine" | "snippet">
  >();
  return results.flatMap((result) => {
    const snippet = result.snippet.replace(/^(?:Assistant|User):\s*/i, "").trim();
    const key = snippet.replace(/\s+/g, " ").toLowerCase();
    if (!key) {
      return [];
    }
    const claim = claims.get(key) ?? {
      path: result.path,
      startLine: result.startLine,
      endLine: result.endLine,
      snippet,
    };
    claims.set(key, claim);
    return [{ ...result, ...claim }];
  });
}

async function applySessionBackfillDays(params: {
  workspaceDir: string;
  journal: SessionBackfillJournal;
  positions: SessionIngestionCandidate[];
  days: Array<{ day: string; candidates: SessionBackfillCandidate[] }>;
  nowMs: number;
  timezone?: string;
}): Promise<number> {
  const before = await readShortTermRecallEntries({
    workspaceDir: params.workspaceDir,
    nowMs: params.nowMs,
  });
  for (const day of params.days) {
    const hashes = new Set(day.candidates.map((candidate) => candidate.hash));
    const confirm = await params.journal.reserve(
      day.day,
      day.candidates,
      params.positions.filter((position) => hashes.has(position.hash)),
    );
    const results = await appendSessionCorpusLines({
      workspaceDir: params.workspaceDir,
      day: day.day,
      lines: day.candidates,
    });
    const grounded = coalesceBackfillClaims(results);
    await recordShortTermRecalls({
      workspaceDir: params.workspaceDir,
      query: `${SESSION_BACKFILL_QUERY_PREFIX}:${day.day}`,
      signalType: "grounded",
      results: grounded.map((result) => ({
        source: "memory",
        path: result.path,
        startLine: result.startLine,
        endLine: result.endLine,
        snippet: result.snippet,
        score: SESSION_INGESTION_SCORE,
        dayBucket: day.day,
        provenance: result.provenance,
        sessionOrigin: result.sessionOrigin,
      })),
      dedupeByQueryPerDay: true,
      nowMs: params.nowMs,
      ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
    });
    await confirm();
  }
  const after = await readShortTermRecallEntries({
    workspaceDir: params.workspaceDir,
    nowMs: params.nowMs,
  });
  return Math.max(0, after.length - before.length);
}

export async function executeSessionBackfillBatch(
  params: RunSessionBackfillParams,
  drain?: SessionBackfillDrain,
): Promise<SessionBackfillExecution> {
  const workspaceDir = params.workspaceDir.trim();
  if (!workspaceDir) {
    throw new Error("Memory session-backfill requires a resolvable workspace directory.");
  }
  if (params.rem && params.apply) {
    throw new Error("Memory session-backfill --rem cannot be combined with --apply.");
  }
  const run = () => executeSessionBackfillBatchCore({ ...params, workspaceDir }, drain);
  const assertCurrent = params.assertCurrent;
  const execute = assertCurrent ? () => withMemoryMutationAuthority(assertCurrent, run) : run;
  return params.apply || params.rem || params.rollback
    ? withMemoryWorkspaceLock(workspaceDir, execute)
    : execute();
}

async function executeSessionBackfillBatchCore(
  params: RunSessionBackfillParams,
  drain?: SessionBackfillDrain,
): Promise<SessionBackfillExecution> {
  const workspaceDir = params.workspaceDir;
  const nowMs = Number.isFinite(params.nowMs) ? (params.nowMs as number) : Date.now();
  if (params.rollback) {
    const removals = [
      removeBackfillDiaryEntries({ workspaceDir }),
      removeGroundedShortTermCandidates({ workspaceDir }),
    ] as const;
    try {
      const [diary, staged] = await Promise.all(removals);
      const rewind = await rewindSessionBackfillIngestionState({
        workspaceDir,
        agentId: params.agentId,
      });
      if (!rewind.completeCoverage && (diary.removed > 0 || staged.removed > 0)) {
        await resetSessionBackfillIngestionState({ workspaceDir, agentId: params.agentId });
      }
      await markSessionBackfillRewindBaseline({ workspaceDir, agentId: params.agentId });
      return {
        result: {
          agentId: params.agentId,
          workspaceDir,
          applied: false,
          rem: false,
          days: [],
          candidateCount: 0,
          stagedEntries: 0,
          writtenDiaryEntries: 0,
          replacedDiaryEntries: 0,
          rollback: {
            removedDiaryEntries: diary.removed,
            removedStagedEntries: staged.removed,
          },
        },
        continuation: { advanced: false, hasMore: false },
      };
    } finally {
      await Promise.allSettled(removals);
    }
  }

  const { from, to, limitDays } = normalizeSessionBackfillSelection(params);
  const state = await readSessionIngestionState(workspaceDir);
  const sources = await listSessionBackfillSources({
    agentId: params.agentId,
    archiveFiles: params.archiveFiles ?? [],
    admissionPolicy: resolveAdmissionPolicy(params.pluginConfig),
  });
  const journal = openSessionBackfillJournal(workspaceDir, state.seenMessages);
  const collected = await collectSessionBackfillCandidates({
    journal,
    sources,
    files: state.files,
    seenMessages: state.seenMessages,
    drain,
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
  });
  const selectedDays = [...collected.byDay.keys()]
    .toSorted()
    .slice(0, limitDays)
    .map((day) => ({ day, candidates: collected.byDay.get(day) ?? [] }));
  const days = selectedDays.map((entry) => summarizeDay(entry.day, entry.candidates));
  const candidateCount = days.reduce((sum, day) => sum + day.candidateCount, 0);
  const selectedHashes = selectedDays.flatMap((day) =>
    day.candidates.map((candidate) => candidate.hash),
  );
  const legacyProgress = [...collected.scans.values()].flatMap((scan) =>
    scan.legacyMatch ? [{ source: scan.stateKey, ...scan.legacyMatch }] : [],
  );
  const positions: SessionIngestionCandidate[] = [];
  const nextFiles = { ...state.files };
  let hasMore = false;
  for (const scan of collected.scans.values()) {
    for (const hash of selectedHashes) {
      const candidate = scan.byTime.get(hash);
      if (candidate) {
        positions.push(candidate);
      }
      scan.byTime.delete(hash);
      scan.byLine.delete(hash);
    }
    hasMore ||= scan.byTime.size > 0;
    const nextBackfillLine = Math.min(scan.endIndex, scan.byLine.values().next().value ?? Infinity);
    const previousDreamingLine = scan.snapshotMatched
      ? (state.files[scan.stateKey]?.lastContentLine ?? 0)
      : 0;
    scan.fileState = {
      ...scan.fileState,
      lastContentLine: nextBackfillLine,
      backfillContentLine: nextBackfillLine,
    };
    nextFiles[scan.stateKey] = {
      ...scan.fileState,
      lastContentLine: Math.min(scan.fileState.lineCount, previousDreamingLine),
      backfillContentLine: nextBackfillLine,
    };
  }
  const continuation = { advanced: Boolean(params.apply) && candidateCount > 0, hasMore };
  let writtenDiaryEntries = 0;
  let replacedDiaryEntries = 0;
  let stagedEntries = 0;

  if (selectedDays.length > 0 && (params.rem || params.apply)) {
    const diaryEntries = await buildSessionBackfillDiaryEntries({
      agentId: params.agentId,
      days: selectedDays,
      rem: params.rem,
    });
    const diary = await writeBackfillDiaryEntries({
      workspaceDir,
      workspaceFileMode: params.workspaceFileMode,
      entries: diaryEntries,
      preserveExisting: true,
      ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
    });
    writtenDiaryEntries = diary.written;
    replacedDiaryEntries = diary.replaced;
  }

  if (params.apply) {
    await journal.recordCopies(collected.copies);
    if (selectedDays.length > 0) {
      stagedEntries = await applySessionBackfillDays({
        workspaceDir,
        journal,
        positions,
        days: selectedDays,
        nowMs,
        ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
      });
    }
    const nextSeenMessages = { ...state.seenMessages };
    const hashesByScope = new Map<string, string[]>();
    for (const { scope, hash } of [...positions, ...collected.copies]) {
      const hashes = hashesByScope.get(scope) ?? [];
      hashes.push(hash);
      hashesByScope.set(scope, hashes);
    }
    for (const [scope, hashes] of hashesByScope) {
      nextSeenMessages[scope] = mergeTrackedMessageHashes(nextSeenMessages[scope] ?? [], hashes);
    }
    await writeSessionIngestionState(workspaceDir, {
      ...state,
      files: nextFiles,
      seenMessages: trimTrackedSessionScopes(nextSeenMessages),
    });
  }

  return {
    result: {
      agentId: params.agentId,
      workspaceDir,
      applied: Boolean(params.apply),
      ...(legacyProgress.length ? { legacyProgress } : {}),
      rem: Boolean(params.rem),
      days,
      candidateCount,
      stagedEntries,
      writtenDiaryEntries,
      replacedDiaryEntries,
    },
    continuation,
  };
}

export async function runSessionBackfill(
  params: RunSessionBackfillParams,
  connectionSignal?: AbortSignal,
): Promise<SessionBackfillResult> {
  if (!params.apply || params.rollback) {
    return (await executeSessionBackfillBatch(params)).result;
  }

  const drain: SessionBackfillDrain = {};
  return await drainSessionBackfill({
    executeBatch: () => {
      connectionSignal?.throwIfAborted();
      return executeSessionBackfillBatch(params, drain);
    },
  });
}
