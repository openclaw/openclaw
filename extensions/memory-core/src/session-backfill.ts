import path from "node:path";
import { listSessionTranscriptCorpusEntriesForAgent } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { findForgottenMemorySessionIds } from "./memory-entry-origins.js";
import { withMemoryMutationAuthority } from "./memory-mutation-authority.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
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
  openSessionBackfillJournal,
  type SessionBackfillCandidate,
  rewindSessionBackfillIngestionState,
} from "./session-backfill-lifecycle.js";
import { normalizeSessionBackfillSelection } from "./session-backfill-selection.js";
import {
  readSessionIngestionState,
  writeSessionIngestionState,
  type SessionIngestionFileState,
} from "./session-backfill-state.js";
import {
  SESSION_INGESTION_MAX_MESSAGES_PER_SWEEP,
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
} from "./session-ingestion.js";
type SessionBackfillScan = {
  stateKey: string;
  revision: string;
  fileState: SessionIngestionFileState;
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
  pluginConfig?: Record<string, unknown>;
  from?: string;
  to?: string;
  limitDays?: number;
  apply?: boolean;
  rollback?: boolean;
  archiveFiles?: string[];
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
  const candidates = corpus.map(sessionIngestionSourceFromCorpus).filter((entry) => entry !== null);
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
  journal: Awaited<ReturnType<typeof openSessionBackfillJournal>>;
  sources: SessionIngestionSource[];
  files: Record<string, SessionIngestionFileState>;
  seenMessages: Record<string, string[]>;
  from?: string;
  to?: string;
  timezone?: string;
  drain?: SessionBackfillDrain;
}) {
  const candidates = new Map<string, SessionBackfillCandidate>();
  const copies: SessionIngestionCandidate[] = [];
  const scans = new Map<string, SessionBackfillScan>();
  const perFileCap = resolveSessionIngestionFileCap(params.sources.length);
  for (const source of params.sources) {
    const sourceKey = JSON.stringify([source.stateKey, source.absolutePath]);
    const revision = JSON.stringify([source.contentRevision, source.buildOptions, source.scope]);
    const file = params.files[source.stateKey];
    const checkpoint = file?.markdown ? file : undefined;
    let pending = params.drain?.scans?.get(sourceKey);
    if (
      !pending ||
      !source.contentRevision ||
      pending.revision !== revision ||
      pending.fileState.contentHash !== checkpoint?.contentHash ||
      pending.fileState.lastContentLine !== checkpoint.lastContentLine
    ) {
      const scan = await scanSessionIngestionSource({
        source,
        previous: checkpoint,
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
      if (scan.status === "unavailable") {
        throw new Error(
          "A session transcript was unreadable or changed during import. Retry the import to resume.",
        );
      }
      if (scan.status !== "scanned" || !scan.fileState) {
        continue;
      }
      const pendingCandidates: SessionBackfillCandidate[] = [];
      let legacyMatch = scan.legacyMatch;
      let endIndex = scan.fileState.lastContentLine;
      for (const candidate of scan.candidates) {
        const prior = await params.journal.inspect(candidate);
        if (prior === "copy") {
          copies.push(candidate);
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
  return { byDay, scans, copies };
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

export async function executeSessionBackfillBatch(
  params: RunSessionBackfillParams,
  drain?: SessionBackfillDrain,
): Promise<SessionBackfillExecution> {
  const workspaceDir = params.workspaceDir.trim();
  if (!workspaceDir) {
    throw new Error("Memory session-backfill requires a resolvable workspace directory.");
  }
  const run = () => executeSessionBackfillBatchCore({ ...params, workspaceDir }, drain);
  const assertCurrent = params.assertCurrent;
  const execute = assertCurrent ? () => withMemoryMutationAuthority(assertCurrent, run) : run;
  return params.apply || params.rollback
    ? withMemoryWorkspaceLock(workspaceDir, execute)
    : execute();
}

async function executeSessionBackfillBatchCore(
  params: RunSessionBackfillParams,
  drain?: SessionBackfillDrain,
): Promise<SessionBackfillExecution> {
  const workspaceDir = params.workspaceDir;
  if (params.rollback) {
    const removedStagedEntries = await rewindSessionBackfillIngestionState({
      workspaceDir,
      agentId: params.agentId,
    });
    return {
      result: {
        agentId: params.agentId,
        workspaceDir,
        applied: false,
        days: [],
        candidateCount: 0,
        stagedEntries: 0,
        rollback: { removedStagedEntries },
      },
      continuation: { advanced: false, hasMore: false },
    };
  }

  const { from, to, limitDays } = normalizeSessionBackfillSelection(params);
  const state = await readSessionIngestionState(workspaceDir);
  const sources = await listSessionBackfillSources({
    agentId: params.agentId,
    archiveFiles: params.archiveFiles ?? [],
    admissionPolicy: resolveAdmissionPolicy(params.pluginConfig),
  });
  const journal = await openSessionBackfillJournal(workspaceDir, params.agentId);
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
    scan.fileState = {
      ...scan.fileState,
      markdown: true,
      lastContentLine: Math.min(scan.endIndex, scan.byLine.values().next().value ?? Infinity),
    };
    nextFiles[scan.stateKey] = scan.fileState;
  }
  const continuation = { advanced: Boolean(params.apply) && candidateCount > 0, hasMore };
  let stagedEntries = 0;
  if (params.apply) {
    await journal.recordCopies(collected.copies);
    for (const { day, candidates } of selectedDays) {
      const hashes = new Set(candidates.map((candidate) => candidate.hash));
      stagedEntries += await journal.publish(
        day,
        candidates,
        positions.filter((position) => hashes.has(position.hash)),
      );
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
      days,
      candidateCount,
      stagedEntries,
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
