import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { iterateSqliteQuerySync, prepareSqliteQuerySync } from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import type { SessionBranchSummary } from "./session-accessor.types.js";
import type { SessionBranchPosition, SessionBranchScan } from "./session-history-read.types.js";
import {
  extractSessionBranchHeadline,
  projectSessionBranchEntry,
  type SessionBranchTranscriptEntry,
} from "./session-message-cut-content.js";
import { transcriptEventJsonSql, transcriptEventNavigationSql } from "./transcript-payload.js";
import {
  isCanonicalSessionTranscriptEntry,
  scanSessionTranscriptTree,
  selectSessionTranscriptTreeTipNodes,
  type SessionTranscriptTree,
} from "./transcript-tree.js";

type BranchTree = SessionTranscriptTree<BranchEntry>;
type HeadlineCandidate = { seq: number; previous: HeadlineCandidate | undefined };
type BranchPathSummary = { messageCount: number; candidate: HeadlineCandidate | undefined };
type SessionBranchSummaries = { branches: SessionBranchSummary[]; appendSafe: boolean };
type ScanProgress = Pick<SessionBranchPosition, "maxSeq"> &
  Partial<Pick<SessionBranchScan, "parts">>;
type ScanPart = Pick<SessionBranchPosition, "maxSeq"> & { part?: string; resumed: boolean };
type ScanStop = Int32Array<SharedArrayBuffer>;
type BranchEntry = SessionBranchTranscriptEntry | undefined;

function assertScanWanted(stop: ScanStop | undefined): void {
  if (stop && Atomics.load(stop, 0) !== 0) {
    throw new Error("branch list request ended");
  }
}

function packScanPart(entries: readonly BranchEntry[]): string {
  return zstdCompressSync(JSON.stringify(entries)).toString("base64");
}

function unpackScanPart(part: string): Array<SessionBranchTranscriptEntry | null> {
  return JSON.parse(zstdDecompressSync(Buffer.from(part, "base64")).toString("utf8"));
}

export function scanSessionTranscriptNavigationTree(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  pending: readonly TranscriptEvent[] = [],
  scanned?: ScanProgress,
  stop?: ScanStop,
): { tree: BranchTree; appendSafe: boolean } {
  const db = getSessionKysely(database.db);
  let navigationCount = 0;
  let identityCount: number | null = 0;
  let appendSafe = true;
  const readEntries = function* (): Generator<BranchEntry> {
    for (const part of scanned?.parts ?? []) {
      for (const entry of unpackScanPart(part)) {
        yield entry ?? undefined;
      }
    }
    const query = db
      .selectFrom("transcript_events")
      .select(["seq", transcriptEventNavigationSql(database.db).as("event_json")])
      .where("session_id", "=", sessionId)
      .where("seq", ">", scanned?.maxSeq ?? -1)
      .orderBy("seq", "asc")
      .select((eb) =>
        eb
          .selectFrom("transcript_event_identities")
          .select((identity) => identity.fn.countAll<number>().as("count"))
          .where("session_id", "=", sessionId)
          .as("identity_count"),
      );
    for (const row of iterateSqliteQuerySync(database.db, query)) {
      identityCount = row.identity_count;
      yield projectSessionBranchEntry(JSON.parse(row.event_json), row.seq);
    }
  };
  const tree = scanSessionTranscriptTree(
    (function* () {
      for (const entry of readEntries()) {
        assertScanWanted(stop);
        navigationCount++;
        appendSafe &&=
          typeof entry?.id === "string" && entry.id.length > 0 && entry.id.trim() === entry.id;
        yield entry;
      }
      for (const [index, event] of pending.entries()) {
        yield projectSessionBranchEntry(event, navigationCount + index);
      }
    })(),
  );
  navigationCount += pending.length;
  identityCount = (identityCount ?? 0) + pending.length;
  appendSafe &&=
    identityCount === navigationCount &&
    !tree.hasInvalidLeafControl &&
    tree.nodes.length === tree.byId.size &&
    tree.nodes.every(
      (node) =>
        node.parentId === null || (tree.byId.get(node.parentId)?.index ?? Infinity) < node.index,
    );
  return { tree, appendSafe };
}

export function readSessionBranchSummaries(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  previous?: { branches: SessionBranchSummary[]; appendSafe?: boolean; maxSeq: number | null },
  scan?: {
    position?: ScanProgress;
    maxRows?: number;
    lastSeq: number | null;
    stop?: ScanStop;
  },
): SessionBranchSummaries | ScanPart {
  const db = getSessionKysely(database.db);
  const navigationQuery = db
    .selectFrom("transcript_events")
    .select(["seq", transcriptEventNavigationSql(database.db).as("event_json")])
    .where("session_id", "=", sessionId)
    .orderBy("seq", "asc");
  const readCandidate = prepareSqliteQuerySync<number, { event_json: string }>(
    database.db,
    (parameter) =>
      db
        .selectFrom("transcript_events")
        .select(transcriptEventJsonSql(database.db).as("event_json"))
        .where("session_id", "=", sessionId)
        .where(
          "seq",
          "=",
          parameter((seq) => seq),
        )
        .limit(1),
  );
  const readHeadline = (seq: number) => {
    assertScanWanted(scan?.stop);
    const row = readCandidate(seq).rows[0];
    if (!row) {
      throw new Error("Branch headline row is missing from the transcript snapshot");
    }
    return extractSessionBranchHeadline(JSON.parse(row.event_json));
  };
  const active = previous?.branches.find((branch) => branch.active);
  if (previous?.appendSafe && previous.maxSeq !== null && active) {
    let tail = { ...active };
    let candidate: HeadlineCandidate | undefined;
    let appendSafe = true;
    for (const row of iterateSqliteQuerySync(
      database.db,
      navigationQuery
        .where("seq", ">", previous.maxSeq)
        .select((eb) =>
          eb
            .selectFrom("transcript_event_identities")
            .select("event_id")
            .where("session_id", "=", sessionId)
            .whereRef("seq", "=", "transcript_events.seq")
            .limit(1)
            .as("identity_id"),
        ),
    )) {
      assertScanWanted(scan?.stop);
      const entry = projectSessionBranchEntry(JSON.parse(row.event_json), row.seq);
      if (
        !isCanonicalSessionTranscriptEntry(entry) ||
        entry.appendMode === "side" ||
        entry.id !== row.identity_id ||
        typeof entry.id !== "string" ||
        entry.id.trim() !== entry.id ||
        entry.parentId !== tail.leafEntryId
      ) {
        appendSafe = false;
        break;
      }
      if (entry.headlineCandidate) {
        candidate = { seq: row.seq, previous: candidate };
      }
      tail = {
        leafEntryId: entry.id,
        headline: tail.headline,
        messageCount: tail.messageCount + Number(entry.type === "message"),
        ...(typeof entry.timestamp === "string" ? { updatedAt: entry.timestamp } : {}),
        active: true,
      };
    }
    if (appendSafe) {
      tail.headline = resolveBranchHeadline(candidate, new Map(), readHeadline) || tail.headline;
      return {
        branches: [tail, ...previous.branches.filter((branch) => !branch.active)],
        appendSafe,
      };
    }
  }
  const position = scan?.position;
  const scannedSeq = position?.maxSeq ?? -1;
  const partEnd = scannedSeq + (scan?.maxRows ?? Infinity);
  if (partEnd < (scan?.lastSeq ?? -1)) {
    const entries = Array.from(
      iterateSqliteQuerySync(
        database.db,
        navigationQuery.where("seq", ">", scannedSeq).where("seq", "<=", partEnd),
      ),
      (row) => projectSessionBranchEntry(JSON.parse(row.event_json), row.seq),
    );
    return { maxSeq: partEnd, part: packScanPart(entries), resumed: position !== undefined };
  }
  if (position && !position.parts) {
    return { maxSeq: scannedSeq, resumed: true };
  }
  const { tree, appendSafe } = scanSessionTranscriptNavigationTree(
    database,
    sessionId,
    [],
    position,
    scan?.stop,
  );
  const paths = new Map<string, BranchPathSummary>();
  const headlines = new Map<HeadlineCandidate, string | undefined>();
  const branches: SessionBranchSummary[] = [];
  for (const node of selectSessionTranscriptTreeTipNodes(tree).toSorted(
    (left, right) =>
      Number(right.id === tree.leafId) - Number(left.id === tree.leafId) ||
      right.index - left.index,
  )) {
    // SAFETY: The scanner inserts every returned node into its final byId map.
    const leaf = tree.byId.get(node.id)!;
    const summary = summarizeBranchPath(tree, leaf, paths, scan?.stop);
    const timestamp = leaf.entry?.timestamp;
    branches.push({
      leafEntryId: leaf.id,
      headline: resolveBranchHeadline(summary?.candidate, headlines, readHeadline),
      messageCount: summary?.messageCount ?? 0,
      ...(typeof timestamp === "string" && timestamp.trim() ? { updatedAt: timestamp } : {}),
      active: tree.leafId === leaf.id,
    });
  }
  return { branches, appendSafe };
}

function summarizeBranchPath(
  tree: BranchTree,
  leaf: BranchTree["nodes"][number],
  summaries: Map<string, BranchPathSummary>,
  stop: ScanStop | undefined,
): BranchPathSummary | undefined {
  const uncachedPath: typeof tree.nodes = [];
  const seen = new Set<string>();
  let current = leaf;
  while (!summaries.has(current.id)) {
    assertScanWanted(stop);
    if (seen.has(current.id)) {
      uncachedPath.length = 0;
      break;
    }
    seen.add(current.id);
    uncachedPath.push(current);
    const parent = current.parentId === null ? undefined : tree.byId.get(current.parentId);
    if (!parent) {
      break;
    }
    current = parent;
  }

  let summary = summaries.get(current.id);
  for (const node of uncachedPath.toReversed()) {
    const entry = node.entry;
    summary = {
      messageCount: (summary?.messageCount ?? 0) + (entry?.type === "message" ? 1 : 0),
      candidate: entry?.headlineCandidate
        ? { seq: entry.seq, previous: summary?.candidate }
        : summary?.candidate,
    };
    summaries.set(node.id, summary);
  }
  return summary;
}

function resolveBranchHeadline(
  candidate: HeadlineCandidate | undefined,
  headlines: Map<HeadlineCandidate, string | undefined>,
  read: (seq: number) => string | undefined,
): string {
  const unresolved: HeadlineCandidate[] = [];
  let headline: string | undefined;
  let current = candidate;
  while (current) {
    if (headlines.has(current)) {
      headline = headlines.get(current);
      break;
    }
    unresolved.push(current);
    headline = read(current.seq);
    if (headline !== undefined) {
      break;
    }
    current = current.previous;
  }
  for (const entry of unresolved) {
    headlines.set(entry, headline);
  }
  return headline ?? "";
}
