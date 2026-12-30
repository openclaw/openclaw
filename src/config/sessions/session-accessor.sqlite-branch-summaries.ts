import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { iterateSqliteQuerySync, prepareSqliteQuerySync } from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import type { SessionBranchSummary } from "./session-accessor.types.js";
import type { SessionBranchSummarySnapshot } from "./session-history-read.types.js";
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

type BranchTree = SessionTranscriptTree<SessionBranchTranscriptEntry | undefined>;
type HeadlineCandidate = { seq: number; previous: HeadlineCandidate | undefined };
type BranchPathSummary = { messageCount: number; candidate: HeadlineCandidate | undefined };
type SessionBranchSummaries = {
  branches: SessionBranchSummary[];
  appendSafe: boolean;
  progress?: Pick<SessionBranchSummarySnapshot, "scan" | "headlineSearch"> & { maxSeq: number };
};
type NavigationRow = {
  entry: SessionBranchTranscriptEntry | undefined;
  identityCount?: number | null;
};

const MIN_BRANCH_SCAN_ROWS = 5_000;
const BRANCH_SCAN_GROWTH = 1 / 8;

function* readNavigationRows(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  after = -1,
  lastSeq = -1,
  limit?: number,
): Generator<NavigationRow & { seq: number }> {
  const db = getSessionKysely(database.db);
  const query = db
    .selectFrom("transcript_events")
    .select(["seq", transcriptEventNavigationSql(database.db).as("event_json")])
    .where("session_id", "=", sessionId)
    .where("seq", ">", after)
    .orderBy("seq", "asc")
    .select((eb) =>
      eb
        .case()
        .when("seq", ">=", lastSeq)
        .then(
          eb
            .selectFrom("transcript_event_identities")
            .select((identity) => identity.fn.countAll<number>().as("count"))
            .where("session_id", "=", sessionId),
        )
        .end()
        .as("identity_count"),
    )
    .$if(limit !== undefined, (bounded) => bounded.limit(limit ?? 0));
  for (const row of iterateSqliteQuerySync(database.db, query)) {
    yield {
      seq: row.seq,
      entry: projectSessionBranchEntry(JSON.parse(row.event_json), row.seq),
      identityCount: row.identity_count,
    };
  }
}

function* readScannedRows(scan: readonly Uint8Array[]): Generator<NavigationRow> {
  for (const chunk of scan) {
    const entries: Array<SessionBranchTranscriptEntry | null> = JSON.parse(
      zstdDecompressSync(chunk).toString("utf8"),
    );
    for (const entry of entries) {
      yield { entry: entry ?? undefined };
    }
  }
}

export function scanSessionTranscriptNavigationTree(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  pending: readonly TranscriptEvent[] = [],
  rows: Iterable<NavigationRow> = readNavigationRows(database, sessionId),
): { tree: BranchTree; appendSafe: boolean } {
  let navigationCount = 0;
  let identityCount: number | null = 0;
  let appendSafe = true;
  const tree = scanSessionTranscriptTree(
    (function* () {
      for (const { entry, identityCount: rowIdentityCount } of rows) {
        navigationCount++;
        identityCount = rowIdentityCount ?? identityCount;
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
  previous?: SessionBranchSummarySnapshot,
  lastSeq?: number | null,
): SessionBranchSummaries {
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
    const row = readCandidate(seq).rows[0];
    if (!row) {
      throw new Error("Branch headline row is missing from the transcript snapshot");
    }
    return extractSessionBranchHeadline(JSON.parse(row.event_json));
  };
  const active = previous?.branches.find((branch) => branch.active);
  if (previous?.appendSafe && previous.maxSeq !== null && active) {
    let tail = { ...active };
    const { after, through = previous.maxSeq } = previous.headlineSearch ?? {
      after: previous.maxSeq,
    };
    let appendSafe = true;
    let maxSeq = previous.maxSeq;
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
        )
        .$if(typeof lastSeq === "number", (bounded) => bounded.limit(MIN_BRANCH_SCAN_ROWS)),
    )) {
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
      maxSeq = row.seq;
      tail = {
        leafEntryId: entry.id,
        headline: tail.headline,
        messageCount: tail.messageCount + Number(entry.type === "message"),
        ...(typeof entry.timestamp === "string" ? { updatedAt: entry.timestamp } : {}),
        active: true,
      };
    }
    if (appendSafe) {
      let headlineSearch: SessionBranchSummarySnapshot["headlineSearch"] = { after };
      if (maxSeq >= (lastSeq ?? -1)) {
        const limit = typeof lastSeq === "number" ? MIN_BRANCH_SCAN_ROWS : Infinity;
        headlineSearch = undefined;
        let searched = 0;
        // Newest first; an earlier part already found no headline in (through, previous.maxSeq].
        for (const row of iterateSqliteQuerySync(
          database.db,
          navigationQuery
            .clearOrderBy()
            .orderBy("seq", "desc")
            .where("seq", ">", after)
            .where((eb) => eb.or([eb("seq", "<=", through), eb("seq", ">", previous.maxSeq)])),
        )) {
          if (searched++ === limit) {
            headlineSearch = { after, through: Math.min(through, row.seq) };
            break;
          }
          const headline = projectSessionBranchEntry(JSON.parse(row.event_json), row.seq)
            ?.headlineCandidate
            ? readHeadline(row.seq)
            : undefined;
          if (headline !== undefined) {
            tail.headline = headline;
            break;
          }
        }
      }
      return {
        branches: [tail, ...previous.branches.filter((branch) => !branch.active)],
        appendSafe,
        ...(headlineSearch ? { progress: { maxSeq, headlineSearch } } : {}),
      };
    }
  }
  const after = previous?.scan ? (previous.maxSeq ?? -1) : -1;
  const scan = previous?.scan ?? [];
  const limit =
    typeof lastSeq === "number"
      ? Math.max(MIN_BRANCH_SCAN_ROWS, Math.floor(after * BRANCH_SCAN_GROWTH))
      : undefined;
  const rows = [...readNavigationRows(database, sessionId, after, lastSeq ?? -1, limit)];
  const last = rows.at(-1);
  if (last && last.seq < (lastSeq ?? -1)) {
    const chunk = zstdCompressSync(JSON.stringify(rows.map(({ entry }) => entry ?? null)));
    return {
      branches: [],
      appendSafe: false,
      progress: { scan: [...scan, new Uint8Array(chunk)], maxSeq: last.seq },
    };
  }
  const { tree, appendSafe } = scanSessionTranscriptNavigationTree(
    database,
    sessionId,
    [],
    (function* () {
      yield* readScannedRows(scan);
      yield* rows;
    })(),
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
    const summary = summarizeBranchPath(tree, leaf, paths);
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
): BranchPathSummary | undefined {
  const uncachedPath: typeof tree.nodes = [];
  const seen = new Set<string>();
  let current = leaf;
  while (!summaries.has(current.id)) {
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
