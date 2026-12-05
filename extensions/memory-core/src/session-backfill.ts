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
  type SessionBackfillJournal,
  type SessionBackfillCandidate,
  rewindSessionBackfillIngestionState,
} from "./session-backfill-lifecycle.js";
import { normalizeSessionBackfillSelection } from "./session-backfill-selection.js";
import {
  readSessionIngestionState,
  writeSessionIngestionState,
  type SessionIngestionFileState,
} from "./session-ingestion-state.js";
import {
  SESSION_INGESTION_MAX_MESSAGES_PER_BATCH,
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
} from "./session-ingestion.js";

type SessionBackfillScan = {
  stateKey: string;
  revision: string;
  fileState: SessionIngestionFileState;
  endIndex: number;
  legacyMatch?: { firstLine: number; count: number };
  // Priority follows timestamps; the durable consumption cursor follows transcript order.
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
  const candidates = corpus
    .map((entry) => sessionIngestionSourceFromCorpus(entry))
    .filter((entry) => entry !== null);
  const excludedReasons = await sessionExclusionReasons(
    candidates,
    params.admissionPolicy,
    forgottenSessionIds,
  );
  const sources = candidates.filter((source) => !excludedReasons.has(source));
  const canonicalPaths = new Set(sources.map((entry) => path.resolve(entry.absolutePath)));
  for (const archiveFile of params.archiveFiles) {
    // Foreign files do not inherit canonical session identity from a matching basename.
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
        previous: params.files[source.stateKey],
        seenMessages: params.seenMessages,
        timezone: params.timezone,
        verifyContent: true,
        includePreviouslySeen: true,
        classifyDay: (day) =>
          (params.from === undefined || day >= params.from) &&
          (params.to === undefined || day <= params.to)
            ? "include"
            : "block",
        // Canonical parsing emits `agent` only inside an authenticated owner
        // turn; replies to non-owner input retain the turn's untrusted taint.
        acceptProvenance: (provenance) =>
          provenance.originClass === "owner" || provenance.originClass === "agent",
      });
      if (scan.status !== "scanned" || !scan.fileState) {
        continue;
      }
      const pendingCandidates: SessionBackfillCandidate[] = [];
      let legacyMatch = scan.legacyMatch;
      let endIndex = scan.fileState.lastContentLine;
      for (const candidate of scan.candidates) {
        const prior = await params.journal.inspect(candidate);
        if (prior === "copy") {
          // The logical hash is already owned. Rollback only needs to reopen this source at its earliest copy.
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
      // Discovery lists the live transcript first. Keep its citation when an archive
      // contributes the same logical line; retain both offsets for rollback.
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
    .slice(0, SESSION_INGESTION_MAX_MESSAGES_PER_BATCH);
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

async function applySessionBackfillDays(params: {
  workspaceDir: string;
  journal: SessionBackfillJournal;
  positions: SessionIngestionCandidate[];
  days: Array<{ day: string; candidates: SessionBackfillCandidate[] }>;
}): Promise<number> {
  for (const day of params.days) {
    // Copies without a timestamp can inherit different days from their physical sources.
    const hashes = new Set(day.candidates.map((candidate) => candidate.hash));
    const confirm = await params.journal.reserve(
      day.day,
      day.candidates,
      params.positions.filter((position) => hashes.has(position.hash)),
    );
    await appendSessionCorpusLines({
      workspaceDir: params.workspaceDir,
      day: day.day,
      lines: day.candidates,
    });
    await confirm();
  }
  return params.days.reduce((count, day) => count + day.candidates.length, 0);
}

export async function executeSessionBackfillBatch(
  params: RunSessionBackfillParams,
  drain?: SessionBackfillDrain,
): Promise<SessionBackfillExecution> {
  const workspaceDir = params.workspaceDir.trim();
  if (!workspaceDir) {
    throw new Error("Memory session-backfill requires a resolvable workspace directory.");
  }
  // Acquire/release the workspace lease outside request authority so accepted cleanup settles.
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
    const removedCorpusRows = await rewindSessionBackfillIngestionState({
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
        writtenDiaryEntries: 0,
        replacedDiaryEntries: 0,
        rollback: { removedDiaryEntries: 0, removedStagedEntries: removedCorpusRows },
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
    scan.fileState = {
      ...scan.fileState,
      lastContentLine: Math.min(scan.endIndex, scan.byLine.values().next().value ?? Infinity),
    };
    nextFiles[scan.stateKey] = scan.fileState;
  }
  const continuation = { advanced: Boolean(params.apply) && candidateCount > 0, hasMore };
  let stagedEntries = 0;
  if (params.apply) {
    await journal.recordCopies(collected.copies);
    if (selectedDays.length > 0) {
      stagedEntries = await applySessionBackfillDays({
        workspaceDir,
        journal,
        positions,
        days: selectedDays,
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
      days,
      candidateCount,
      stagedEntries,
      writtenDiaryEntries: 0,
      replacedDiaryEntries: 0,
    },
    continuation,
  };
}

// Cursor-driven clients execute a single batch. A full CLI apply finishes the
// accepted batch on disconnect, but must not start another one.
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
