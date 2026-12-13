import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  loadMemorySessionMetadataBatchAsync,
  sessionPathForFile,
  statSessionEntry,
  streamSessionEntry,
  type SessionEntryPage,
  type SessionTranscriptCorpusEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import type { MemorySearchResult } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import {
  formatMemoryDreamingDay,
  resolveMemoryDreamingWorkspaces,
} from "openclaw/plugin-sdk/memory-core-host-status";
import {
  appendRegularFile,
  assertNoSymlinkParentsSync,
  root,
} from "openclaw/plugin-sdk/security-runtime";
import {
  asNullableRecord,
  normalizeTrimmedStringList,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  SESSION_INGESTION_MAX_TRACKED_MESSAGES_PER_SESSION,
  type SessionIngestionFileState,
} from "./dreaming-ingestion-state.js";
import { normalizeMemoryCoreWorkspaceKey } from "./dreaming-state.js";
import { captureMemoryMutationAuthority } from "./memory-mutation-authority.js";
import { getMemoryWorkspaceMaintenance } from "./memory-workspace-files.js";

export const SESSION_CORPUS_RELATIVE_DIR = "memory/.dreams/session-corpus";
export const SESSION_INGESTION_SCORE = 0.58;
export const SESSION_INGESTION_MAX_MESSAGES_PER_SWEEP = 240;
const SESSION_INGESTION_MAX_MESSAGES_PER_FILE = 80;
const SESSION_INGESTION_MIN_MESSAGES_PER_FILE = 12;
const SESSION_INGESTION_MIN_SNIPPET_CHARS = 12;
const SESSION_INGESTION_MAX_SNIPPET_CHARS = 280;
const SESSION_INGESTION_MAX_TRACKED_SCOPES = 2048;
type BuildSessionEntryOptions = NonNullable<Parameters<typeof streamSessionEntry>[1]>;

export type SessionEntryOrigin = {
  agentId: string;
  sessionId: string;
  sessionKey?: string;
};

export type SessionAdmissionPolicy = {
  hookExternalContentSources: string[];
  channels: string[];
  chatTypes: string[];
};

export type SessionIngestionMessage = {
  day: string;
  snippet: string;
  rendered: string;
  provenance: NonNullable<MemorySearchResult["provenance"]>;
  sessionOrigin?: SessionEntryOrigin;
};

export type SessionIngestionSource = {
  agentId: string;
  absolutePath: string;
  foreign: boolean;
  contentRevision?: string;
  sessionPath: string;
  stateKey: string;
  scope: string;
  legacyScope?: string;
  buildOptions: BuildSessionEntryOptions;
  sessionOrigin?: SessionEntryOrigin;
};

export type SessionIngestionCandidate = SessionIngestionMessage & {
  contentIndex: number;
  /** Released hashes for this physical source and its canonical counterpart, physical first. */
  released: { hashes: readonly [string, string?]; timestampMs: number; sqliteScope?: string };
  alreadySeen?: true;
  hash: string;
  lineNumber: number;
  scope: string;
  stateKey: string;
};

type SessionIngestionScan = {
  status: "absent" | "excluded" | "unavailable" | "unchanged" | "scanned";
  candidates: SessionIngestionCandidate[];
  fileState?: SessionIngestionFileState;
  legacyMatch?: { firstLine: number; count: number };
  scannedEndIndex: number;
  preservedDreamingLine?: number;
  canAdvanceDreaming?: boolean;
  firstProvenanceSkipIndex?: number;
};

type DayDisposition = "include" | "skip" | "block";

export function resolveSessionAgentsForWorkspace(params: {
  cfg: OpenClawConfig;
  workspaceDir: string;
}): string[] {
  const { cfg, workspaceDir } = params;
  const target = normalizeMemoryCoreWorkspaceKey(workspaceDir);
  const workspaces = resolveMemoryDreamingWorkspaces(cfg);
  const match = workspaces.find(
    (entry) => normalizeMemoryCoreWorkspaceKey(entry.workspaceDir) === target,
  );
  if (!match) {
    return [];
  }
  return uniqueStrings(match.agentIds.filter((agentId) => agentId.trim().length > 0)).toSorted();
}

export function resolveSessionIngestionFileCap(sourceCount: number): number {
  return Math.min(
    SESSION_INGESTION_MAX_MESSAGES_PER_FILE,
    Math.max(
      SESSION_INGESTION_MIN_MESSAGES_PER_FILE,
      Math.ceil(SESSION_INGESTION_MAX_MESSAGES_PER_SWEEP / Math.max(1, sourceCount)),
    ),
  );
}

function buildSessionScope(agentId: string, sessionId: string): string {
  return `${agentId}:${sessionId}`;
}

function sessionPathFromCorpus(entry: SessionTranscriptCorpusEntry): string {
  return entry.transcriptSource === "sqlite"
    ? path.join("sessions", entry.agentId, entry.sessionId).replace(/\\/g, "/")
    : sessionPathForFile(entry.sessionFile);
}

export function sessionIngestionSourceFromCorpus(
  entry: SessionTranscriptCorpusEntry,
  purpose: "dreaming" | "backfill",
): SessionIngestionSource | null {
  const sessionPath = sessionPathFromCorpus(entry);
  if (
    entry.sessionKind !== "interactive" ||
    (purpose === "dreaming"
      ? entry.artifactKind !== "active-session" ||
        /\.checkpoint\..+\.jsonl$/i.test(path.basename(entry.sessionFile))
      : entry.generatedByDreamingNarrative || entry.generatedByCronRun)
  ) {
    return null;
  }
  const scope = buildSessionScope(entry.agentId, entry.sessionId);
  return {
    agentId: entry.agentId,
    absolutePath: entry.sessionFile,
    foreign: false,
    contentRevision: entry.contentRevision,
    sessionPath,
    stateKey: `${entry.agentId}:${sessionPath}`,
    scope,
    sessionOrigin: {
      agentId: entry.agentId,
      sessionId: entry.sessionId,
      ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
    },
    legacyScope: `${entry.agentId}:sessions/${entry.agentId}/${entry.sessionId}`,
    buildOptions: {
      sessionKind: "interactive",
      ...(entry.transcriptSource === "sqlite"
        ? { agentId: entry.agentId, sessionId: entry.sessionId }
        : {}),
      ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
      ...(entry.storePath ? { storePath: entry.storePath } : {}),
      ...(entry.updatedAtMs !== undefined ? { updatedAtMs: entry.updatedAtMs } : {}),
      ...(entry.generatedByDreamingNarrative ? { generatedByDreamingNarrative: true } : {}),
      ...(entry.generatedByCronRun ? { generatedByCronRun: true } : {}),
    },
  };
}

export function resolveAdmissionPolicy(
  pluginConfig?: Record<string, unknown>,
): SessionAdmissionPolicy | undefined {
  const exclusions = asNullableRecord(
    asNullableRecord(pluginConfig?.memoryPolicy)?.excludeSessions,
  );
  if (!exclusions) {
    return undefined;
  }
  const policy = {
    hookExternalContentSources: normalizeTrimmedStringList(exclusions.hookExternalContentSources),
    channels: normalizeTrimmedStringList(exclusions.channels),
    chatTypes: normalizeTrimmedStringList(exclusions.chatTypes),
  };
  return Object.values(policy).some((entries) => entries.length > 0) ? policy : undefined;
}

export async function sessionExclusionReasons(
  sources: readonly SessionIngestionSource[],
  policy: SessionAdmissionPolicy | undefined,
  forgottenSessionIds: ReadonlySet<string>,
): Promise<ReadonlyMap<SessionIngestionSource, string>> {
  const reasons = new Map<SessionIngestionSource, string>();
  const scopes = new Map<
    string,
    {
      agentId: string;
      storePath?: string;
      sessions: Array<{ source: SessionIngestionSource; sessionId: string; sessionKey?: string }>;
    }
  >();
  for (const source of sources) {
    if (!source.sessionOrigin) {
      continue;
    }
    const { agentId, sessionId, sessionKey } = source.sessionOrigin;
    if (forgottenSessionIds.has(sessionId)) {
      reasons.set(source, "forgotten");
      continue;
    }
    if (!policy) {
      continue;
    }
    const storePath = source.buildOptions.storePath;
    const key = JSON.stringify([agentId, storePath]);
    const scope = scopes.get(key);
    const session = { source, sessionId, sessionKey };
    if (scope) {
      scope.sessions.push(session);
    } else {
      scopes.set(key, { agentId, storePath, sessions: [session] });
    }
  }
  if (!policy) {
    return reasons;
  }
  // Resolve each store as one batch before applying its exclusion policy.
  for (const scope of scopes.values()) {
    const metadata = new Map(
      (
        await loadMemorySessionMetadataBatchAsync({
          agentId: scope.agentId,
          storePath: scope.storePath,
          sessions: scope.sessions.map(({ sessionId, sessionKey }) => ({ sessionId, sessionKey })),
        })
      ).map((entry) => [entry.sessionId, entry]),
    );
    for (const { source, sessionId, sessionKey } of scope.sessions) {
      const entry = metadata.get(sessionId);
      if (!entry || (sessionKey !== undefined && entry.sessionKey !== sessionKey)) {
        continue;
      }
      const reason =
        entry.hookExternalContentSource &&
        policy.hookExternalContentSources.includes(entry.hookExternalContentSource)
          ? `hookExternalContentSource:${entry.hookExternalContentSource}`
          : entry.channel && policy.channels.includes(entry.channel)
            ? `channel:${entry.channel}`
            : entry.chatType && policy.chatTypes.includes(entry.chatType)
              ? `chatType:${entry.chatType}`
              : undefined;
      if (reason) {
        reasons.set(source, reason);
      }
    }
  }
  return reasons;
}

export function sessionIngestionStateKeyFromCorpus(entry: SessionTranscriptCorpusEntry): string {
  return `${entry.agentId}:${sessionPathFromCorpus(entry)}`;
}

export function foreignSessionIngestionSource(
  agentId: string,
  archiveFile: string,
): SessionIngestionSource {
  const absolutePath = path.resolve(archiveFile);
  const normalizedPath = absolutePath.replaceAll("\\", "/");
  return {
    agentId,
    absolutePath,
    foreign: true,
    sessionPath: sessionPathForFile(absolutePath),
    stateKey: `session-backfill:${normalizedPath}`,
    scope: `archive:${agentId}:${normalizedPath}`,
    buildOptions: { sessionKind: "interactive" },
  };
}

function normalizeSessionCorpusSnippet(value: string): string {
  return truncateUtf16Safe(value.replace(/\s+/g, " ").trim(), SESSION_INGESTION_MAX_SNIPPET_CHARS);
}

function hashSessionMessageId(value: string): string {
  return createHash("sha1").update(value).digest("hex");
}

export function releasedSessionMessageHash(
  scope: string,
  timestampMs: number,
  line: number,
  snippet: string,
) {
  const basis = timestampMs > 0 ? `ts:${Math.floor(timestampMs)}` : `line:${line}`;
  return hashSessionMessageId(`${scope}\n${basis}\n${snippet}`);
}

async function statSessionSource(source: SessionIngestionSource) {
  if (source.buildOptions.agentId && source.buildOptions.storePath) {
    try {
      const stat = await statSessionEntry(source.absolutePath, source.buildOptions);
      return stat
        ? {
            mtimeMs: Math.floor(Math.max(0, stat.revisionMs ?? stat.mtimeMs)),
            size: Math.floor(stat.size),
          }
        : null;
    } catch {
      return undefined;
    }
  }
  const stat = await fs.stat(source.absolutePath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  });
  return stat
    ? { mtimeMs: Math.floor(Math.max(0, stat.mtimeMs)), size: Math.floor(stat.size) }
    : null;
}

export async function scanSessionIngestionSource(params: {
  source: SessionIngestionSource;
  previous?: SessionIngestionFileState;
  cursor?: "dreaming" | "backfill";
  seenMessages: Record<string, string[]>;
  retainedBackfill?: {
    isRetained: (hash: string) => Promise<boolean>;
    getAppliedHashes: () => Promise<ReadonlySet<string>>;
  };
  timezone?: string;
  maxCandidates?: number;
  verifyContent?: boolean;
  includePreviouslySeen?: boolean;
  acceptProvenance?: (provenance: SessionIngestionMessage["provenance"]) => boolean;
  classifyDay: (day: string) => DayDisposition;
}): Promise<SessionIngestionScan> {
  const isBackfill = params.cursor === "backfill";
  const cursorLine = (fileState?: SessionIngestionFileState) =>
    isBackfill ? (fileState?.backfillContentLine ?? 0) : (fileState?.lastContentLine ?? 0);
  const emptyScan = (
    status: SessionIngestionScan["status"],
    fileState?: SessionIngestionFileState,
  ): SessionIngestionScan => ({
    status,
    candidates: [],
    ...(fileState ? { fileState } : {}),
    scannedEndIndex: cursorLine(fileState),
  });
  const fingerprint = await statSessionSource(params.source);
  if (fingerprint === null) {
    return emptyScan("absent");
  }
  if (
    !params.verifyContent &&
    fingerprint &&
    params.previous?.mtimeMs === fingerprint.mtimeMs &&
    params.previous.size === fingerprint.size &&
    params.previous.contentHash.length > 0 &&
    cursorLine(params.previous) >= params.previous.lineCount
  ) {
    return emptyScan("unchanged", params.previous);
  }
  // Appends usually keep the checkpoint's prefix: scan from its end while streaming, and only
  // rescan from the start when the completed export shows the prefix changed.
  const previous =
    params.previous && params.previous.contentHash.length > 0 ? params.previous : undefined;
  const previousCursor = cursorLine(previous);
  const startIndex =
    previous &&
    !previous.entryIdsHash &&
    fingerprint &&
    (previous.size !== fingerprint.size || previous.mtimeMs !== fingerprint.mtimeMs)
      ? 0
      : Math.max(0, previousCursor);
  const first = await scanSessionEntryLines(params, startIndex, previous);
  if (!first) {
    // Tolerant readers collapse transient failures to null. The stat boundary
    // above owns absence, so retain any prior checkpoint here.
    return emptyScan("unavailable", params.previous);
  }
  const { summary } = first;
  const fileFingerprint = {
    mtimeMs: Math.floor(Math.max(0, summary.revisionMs ?? summary.mtimeMs)),
    size: Math.floor(Math.max(0, summary.size)),
  };
  const terminalState = {
    ...fileFingerprint,
    contentHash: summary.hash.trim(),
    entryIdsHash: first.entryIdsHash,
    lineCount: summary.lineCount,
    lastContentLine: summary.lineCount,
  };
  if (summary.generatedByDreamingNarrative || summary.generatedByCronRun) {
    return emptyScan("excluded", terminalState);
  }
  if (
    params.previous?.mtimeMs === fileFingerprint.mtimeMs &&
    params.previous.size === fileFingerprint.size &&
    params.previous.contentHash === terminalState.contentHash &&
    params.previous.entryIdsHash === first.entryIdsHash &&
    params.previous.lineCount === summary.lineCount &&
    previousCursor >= summary.lineCount
  ) {
    return emptyScan("unchanged", params.previous);
  }
  // Reuse the full hash for unchanged capped scans; only appends need a prefix hash.
  const previousSnapshotMatches =
    previous !== undefined &&
    (!previous.entryIdsHash || previous.entryIdsHash === first.previousEntryIdsHash) &&
    ((previous.lineCount === summary.lineCount &&
      previous.contentHash === terminalState.contentHash) ||
      (previous.lineCount < summary.lineCount && summary.prefixHash === previous.contentHash));
  let scan = first;
  let actualStartIndex = startIndex;
  if (!previousSnapshotMatches && previous && startIndex > 0 && summary.lineCount > 0) {
    const rescan = await scanSessionEntryLines(params, 0, undefined);
    // A transcript that changed between both reads retries from its checkpoint next sweep.
    if (
      !rescan ||
      rescan.summary.hash !== summary.hash ||
      rescan.entryIdsHash !== first.entryIdsHash
    ) {
      return emptyScan("unavailable", params.previous);
    }
    scan = rescan;
    actualStartIndex = 0;
  }
  const mayOverlapBackfill =
    !previous ||
    !previousSnapshotMatches ||
    previous.backfillContentLine !== undefined ||
    previous.lastContentLine < previous.lineCount;
  if (params.retainedBackfill && mayOverlapBackfill && scan.candidates.length > 0) {
    const filterRetained = async (items: SessionIngestionCandidate[]) => {
      const kept: SessionIngestionCandidate[] = [];
      const dropped: string[] = [];
      for (const candidate of items) {
        if (await params.retainedBackfill!.isRetained(candidate.hash)) {
          dropped.push(candidate.hash);
        } else {
          kept.push(candidate);
        }
      }
      return { kept, dropped };
    };
    let filtered = await filterRetained(scan.candidates);
    if (
      params.maxCandidates !== undefined &&
      scan.candidates.length >= params.maxCandidates &&
      filtered.dropped.length > 0 &&
      scan.scannedEndIndex < summary.lineCount
    ) {
      const skip = new Set<string>([
        ...(await params.retainedBackfill.getAppliedHashes()),
        ...filtered.dropped,
      ]);
      const continued = await scanSessionEntryLines(
        params,
        actualStartIndex,
        actualStartIndex === startIndex ? previous : undefined,
        skip,
      );
      if (
        !continued ||
        continued.summary.hash !== summary.hash ||
        continued.entryIdsHash !== first.entryIdsHash
      ) {
        return emptyScan("unavailable", params.previous);
      }
      scan = continued;
      filtered = await filterRetained(scan.candidates);
    }
    scan = { ...scan, candidates: filtered.kept };
  }
  const nextCursor = Math.min(scan.scannedEndIndex, scan.progressBlockIndex ?? Infinity);
  const preservedBackfill =
    previousSnapshotMatches && previous.backfillContentLine !== undefined
      ? Math.min(summary.lineCount, previous.backfillContentLine)
      : undefined;
  const preservedDreaming =
    previousSnapshotMatches &&
    (previous.entryIdsHash !== undefined ||
      (previous.size === fileFingerprint.size && previous.mtimeMs === fileFingerprint.mtimeMs))
      ? Math.min(summary.lineCount, previous.lastContentLine)
      : 0;
  const canAdvanceDreaming = actualStartIndex <= preservedDreaming;
  const advancedDreaming =
    isBackfill && canAdvanceDreaming
      ? Math.min(nextCursor, scan.firstProvenanceSkipIndex ?? Infinity)
      : 0;
  const backfillContentLine = isBackfill ? nextCursor : preservedBackfill;
  return {
    status: "scanned",
    candidates: scan.candidates,
    fileState: {
      ...terminalState,
      lastContentLine: isBackfill ? Math.max(preservedDreaming, advancedDreaming) : nextCursor,
      ...(backfillContentLine !== undefined ? { backfillContentLine } : {}),
    },
    ...(scan.legacyMatch ? { legacyMatch: scan.legacyMatch } : {}),
    scannedEndIndex: scan.scannedEndIndex,
    preservedDreamingLine: preservedDreaming,
    ...(isBackfill ? { canAdvanceDreaming } : {}),
    ...(scan.firstProvenanceSkipIndex !== undefined
      ? { firstProvenanceSkipIndex: scan.firstProvenanceSkipIndex }
      : {}),
  };
}

/** Streams one export, collecting candidates from `startIndex`, with no transcript text retained. */
async function scanSessionEntryLines(
  params: Parameters<typeof scanSessionIngestionSource>[0],
  startIndex: number,
  previous?: SessionIngestionFileState,
  extraSeenHashes?: ReadonlySet<string>,
) {
  const recent = new Set(params.seenMessages[params.source.scope] ?? []);
  const legacySeen = params.source.legacyScope
    ? new Set(params.seenMessages[params.source.legacyScope] ?? [])
    : undefined;
  const start = (): {
    seen: Set<string>;
    sourceLine: number;
    segment: number;
    legacyMatch?: { firstLine: number; count: number };
    candidates: SessionIngestionCandidate[];
    progressBlockIndex?: number;
    firstProvenanceSkipIndex?: number;
    scannedEndIndex: number;
  } => ({
    seen: new Set<string>(),
    sourceLine: -1,
    segment: 0,
    candidates: [],
    scannedEndIndex: startIndex,
  });
  let state = start();
  let ids = createHash("sha256");
  let previousEntryIdsHash: string | undefined;
  const scanLine = (index: number, page: SessionEntryPage, offset: number) => {
    ids.update(JSON.stringify(page.entryIds?.[offset] ?? null) + "\n");
    if (index + 1 === previous?.lineCount) {
      previousEntryIdsHash = ids.copy().digest("hex");
    }
    const lineNumber = page.lineMap[offset] ?? index + 1;
    state.segment = lineNumber === state.sourceLine ? state.segment + 1 : 0;
    state.sourceLine = lineNumber;
    if (index < startIndex) {
      return;
    }
    if (params.maxCandidates !== undefined && state.candidates.length >= params.maxCandidates) {
      return;
    }
    // Lines arrive in order; candidates stop at the first line after the cap.
    state.scannedEndIndex = index + 1;
    const receiptSnippet = normalizeSessionCorpusSnippet(page.lines[offset] ?? "");
    const projected = page.corpusLines?.[offset];
    const snippet =
      projected === undefined ? receiptSnippet : normalizeSessionCorpusSnippet(projected);
    if (snippet.length < SESSION_INGESTION_MIN_SNIPPET_CHARS) {
      return;
    }
    const timestampMs = page.messageTimestampsMs[offset] ?? 0;
    const parsedProvenance = page.lineProvenance[offset]!;
    // Foreign JSONL is caller-controlled; only canonical stores authenticate provenance.
    const provenance = params.source.foreign
      ? { ...parsedProvenance, originClass: "untrusted" as const }
      : parsedProvenance;
    if (params.acceptProvenance && !params.acceptProvenance(provenance)) {
      state.firstProvenanceSkipIndex ??= index;
      return;
    }
    // Rendered provenance already falls back to the export's activity time.
    const day = formatMemoryDreamingDay(timestampMs || provenance.observedAt, params.timezone);
    const disposition = params.classifyDay(day);
    if (disposition !== "include") {
      if (disposition === "block") {
        state.progressBlockIndex ??= index;
      }
      return;
    }
    const entryId = page.entryIds?.[offset];
    const physicalHash = releasedSessionMessageHash(
      params.source.scope,
      timestampMs,
      lineNumber,
      receiptSnippet,
    );
    const identity =
      entryId && params.source.sessionOrigin
        ? [params.source.agentId, params.source.sessionOrigin.sessionId, entryId]
        : [params.source.stateKey, lineNumber];
    const hash = createHash("sha256")
      .update(JSON.stringify([...identity, state.segment, timestampMs, page.lines[offset]]))
      .digest("base64url");
    const legacyHash = params.source.legacyScope
      ? releasedSessionMessageHash(
          params.source.legacyScope,
          timestampMs,
          lineNumber,
          receiptSnippet,
        )
      : undefined;
    const alreadySeen =
      recent.has(hash) || legacySeen?.has(hash) || Boolean(extraSeenHashes?.has(hash));
    if (state.seen.has(hash) || (alreadySeen && !params.includePreviouslySeen)) {
      return;
    }
    if (!alreadySeen && (recent.has(physicalHash) || (legacyHash && legacySeen?.has(legacyHash)))) {
      // A released receipt identifies matching content. Recording the current ID as
      // a successful write would also suppress its copies after a restore.
      state.progressBlockIndex ??= index;
      state.legacyMatch ??= { firstLine: lineNumber, count: 0 };
      state.legacyMatch.count++;
      return;
    }
    state.candidates.push({
      contentIndex: index,
      ...(alreadySeen ? { alreadySeen: true } : {}),
      released: {
        hashes: legacyHash
          ? params.source.buildOptions.agentId
            ? [legacyHash, physicalHash]
            : [physicalHash, legacyHash]
          : [physicalHash],
        sqliteScope: params.source.legacyScope,
        timestampMs,
      },
      day,
      hash,
      lineNumber,
      provenance,
      rendered: renderSessionCorpusLine(
        `${params.source.agentId}/${params.source.sessionPath}`,
        lineNumber,
        snippet,
      ),
      scope: params.source.scope,
      stateKey: params.source.stateKey,
      snippet,
      ...(params.source.sessionOrigin ? { sessionOrigin: params.source.sessionOrigin } : {}),
    });
    state.seen.add(hash);
  };
  const summary = await streamSessionEntry(
    params.source.absolutePath,
    { ...params.source.buildOptions, forIngestion: true },
    {
      ...(previous ? { prefixLineCount: previous.lineCount } : {}),
      onPage(page) {
        for (let offset = 0; offset < page.lines.length; offset++) {
          scanLine(page.startLine + offset, page, offset);
        }
      },
      onReset() {
        state = start();
        ids = createHash("sha256");
        previousEntryIdsHash = undefined;
      },
    },
  );
  if (!summary) {
    return null;
  }
  // A checkpoint beyond the export's end scanned nothing and clamps to its line count.
  state.scannedEndIndex = Math.min(state.scannedEndIndex, summary.lineCount);
  return { summary, entryIdsHash: ids.digest("hex"), previousEntryIdsHash, ...state };
}

export function renderSessionCorpusLine(source: string, line: number, snippet: string): string {
  return truncateUtf16Safe(
    `[${source}#L${line}] ${snippet}`,
    SESSION_INGESTION_MAX_SNIPPET_CHARS + 64,
  );
}

export function mergeTrackedMessageHashes(existing: string[], additions: string[]): string[] {
  const merged = [...new Set([...existing, ...additions])];
  return merged.slice(-SESSION_INGESTION_MAX_TRACKED_MESSAGES_PER_SESSION);
}

export function trimTrackedSessionScopes(seenMessages: Record<string, string[]>) {
  const keep = new Set(
    Object.keys(seenMessages).toSorted().slice(-SESSION_INGESTION_MAX_TRACKED_SCOPES),
  );
  return Object.fromEntries(Object.entries(seenMessages).filter(([scope]) => keep.has(scope)));
}

export async function appendSessionCorpusLines(params: {
  workspaceDir: string;
  day: string;
  lines: Array<SessionIngestionMessage & { existingCorpusLine?: { day: string; line: number } }>;
}): Promise<Array<MemorySearchResult & { sessionOrigin?: SessionEntryOrigin }>> {
  const appends = params.lines.flatMap((entry) =>
    entry.existingCorpusLine ? [] : [entry.rendered],
  );
  let nextLine = 0;
  if (appends.length) {
    const absolutePath = path.join(
      params.workspaceDir,
      SESSION_CORPUS_RELATIVE_DIR,
      `${params.day}.txt`,
    );
    const content = appends.join("\n") + "\n";
    const files = getMemoryWorkspaceMaintenance(params.workspaceDir);
    const assertCurrent = captureMemoryMutationAuthority();
    assertCurrent?.();
    nextLine = files
      ? await files.appendCorpus(absolutePath, content, assertCurrent)
      : await appendSessionCorpusText(absolutePath, content);
  }
  return params.lines.map((entry) => {
    const { day, line } = entry.existingCorpusLine ?? { day: params.day, line: ++nextLine };
    return {
      path: `${SESSION_CORPUS_RELATIVE_DIR}/${day}.txt`,
      startLine: line,
      endLine: line,
      score: SESSION_INGESTION_SCORE,
      snippet: entry.snippet,
      source: "memory",
      provenance: entry.provenance,
      ...(entry.sessionOrigin ? { sessionOrigin: entry.sessionOrigin } : {}),
    };
  });
}

/** Native file append; session admission and checkpoints stay with the caller. */
export async function appendSessionCorpusText(filePath: string, content: string): Promise<number> {
  const assertCurrent = captureMemoryMutationAuthority();
  assertCurrent?.();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const existing = await fs.readFile(filePath, "utf-8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw error;
  });
  const normalized = existing.replace(/\r\n/g, "\n");
  const existingLines = normalized
    ? (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split("\n").length
    : 0;
  if (assertCurrent) {
    const assertAppendCurrent = () => {
      assertCurrent();
      assertNoSymlinkParentsSync({
        rootDir: path.parse(path.resolve(filePath)).root,
        targetPath: path.dirname(filePath),
        allowMissing: false,
        allowRootChildSymlink: true,
        requireDirectories: true,
        messagePrefix: "Refusing to append under",
      });
    };
    assertAppendCurrent();
    const directory = await root(path.dirname(filePath), {
      hardlinks: "reject",
      symlinks: "reject",
      mode: 0o600,
      assertBeforeMutation: assertAppendCurrent,
    });
    await directory.append(path.basename(filePath), content, {
      assertBeforeMutation: assertAppendCurrent,
      durable: false,
    });
  } else {
    await appendRegularFile({ filePath, content, rejectSymlinkParents: true });
  }
  return existingLines;
}
