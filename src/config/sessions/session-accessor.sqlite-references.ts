import { toUSVString } from "node:util";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { sql } from "kysely";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { isCronRunSessionKey, isCronSessionKey } from "../../sessions/session-key-utils.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { readLegacyCompactionHistory } from "./legacy-compaction-history.js";
import {
  sessionReferenceAtomPath,
  sessionReferenceAtoms,
  sessionReferenceProjection,
  usableSessionReferenceProjection,
} from "./session-accessor.sqlite-reference-projection.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import { parseSessionEntryJson } from "./session-accessor.sqlite-status.js";
import { isSessionEntryDiskBudgetEvictable } from "./store-maintenance.js";
import type { SessionEntry } from "./types.js";

export function collectSessionStateIdsForEntry(entry: SessionEntry): string[] {
  const sessionIds: string[] = [];
  const add = (sessionId: string | undefined) => {
    const normalized = sessionId?.trim();
    if (normalized) {
      sessionIds.push(normalized);
    }
  };
  add(entry.sessionId);
  add(entry.previousSessionId);
  for (const sessionId of entry.usageFamilySessionIds ?? []) {
    add(sessionId);
  }
  for (const checkpoint of readLegacyCompactionHistory(entry)) {
    add(checkpoint.sessionId);
    add(checkpoint.preCompaction.sessionId);
    add(checkpoint.postCompaction.sessionId);
  }
  return uniqueStrings(sessionIds);
}

function addRetainedWindowSessionReferences(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionIds: Set<string>,
  excludedSessionKeys: ReadonlySet<string>,
  candidateSessionIds?: readonly string[],
  diskBudget?: { preserveRecentMs?: number | null },
  assertCurrent?: () => void,
): void {
  const db = getSessionKysely(database.db);
  let query = db
    .selectFrom("session_windows")
    .innerJoin("session_nodes", "session_nodes.session_key", "session_windows.session_key")
    .select([
      "session_windows.session_id",
      "session_nodes.session_key",
      "session_nodes.current_session_id",
      "session_nodes.updated_at",
      "session_nodes.pinned_at",
    ])
    .$if(diskBudget !== undefined, (projection) => projection.select("session_nodes.entry_json"))
    .where((eb) =>
      eb.or([
        eb("session_nodes.archived_at", "is not", null),
        eb("session_nodes.pinned_at", "is not", null),
      ]),
    );
  if (candidateSessionIds) {
    query = query.where("session_windows.session_id", "in", sqliteStringSet(candidateSessionIds));
  }
  for (const row of iterateSqliteQuerySync(database.db, query)) {
    assertCurrent?.();
    if (excludedSessionKeys.has(row.session_key)) {
      continue;
    }
    if (
      diskBudget &&
      row.pinned_at === null &&
      row.entry_json !== undefined &&
      isSessionEntryDiskBudgetEvictable({
        key: row.session_key,
        entry: parseSessionEntryJson({ ...row, entry_json: row.entry_json }) ?? undefined,
        preserveRecentMs: diskBudget.preserveRecentMs,
      })
    ) {
      continue;
    }
    sessionIds.add(row.session_id);
  }
}

type SessionNodesRowidDatabase = {
  session_nodes: OpenClawAgentKyselyDatabase["session_nodes"] & { rowid: number };
  session_windows: OpenClawAgentKyselyDatabase["session_windows"];
};

function* readSessionNodeReferences(
  database: Pick<OpenClawAgentDatabase, "db">,
  excludedSessionKeys: ReadonlySet<string>,
  candidateSessionIds?: readonly string[],
  mode: "ordered" | "nodes" | "with-retained-windows" = "nodes",
  assertCurrent?: () => void,
  budgetWindowOwners?: ReadonlyMap<string, string>,
): Generator<{ sessionKey: string; sessionId: string }> {
  const db = getNodeSqliteKysely<SessionNodesRowidDatabase>(database.db);
  const postgres = isPostgresSqlConnection(database.db);
  const ordered = mode === "ordered";
  const includeWindows = mode === "with-retained-windows";
  const excludedKeys = [...excludedSessionKeys].filter(
    (key) => toUSVString(key) === key && !key.includes("\0") && !/[\uFFFE\uFFFF]/u.test(key),
  );
  let query = db
    .selectFrom("session_nodes")
    .select(["current_session_id", "session_key"])
    .$if(ordered, (builder) => builder.select("updated_at"))
    .$if(ordered && postgres, (builder) => builder.orderBy("session_key", "asc"))
    .$if(excludedKeys.length > 0, (builder) =>
      builder.where("session_key", "not in", sqliteStringSet(excludedKeys)),
    );
  if (
    candidateSessionIds?.length &&
    candidateSessionIds.length <= 16 &&
    candidateSessionIds.every(
      (candidate) => toUSVString(candidate) === candidate && !/[\0\uFFFD-\uFFFF]/u.test(candidate),
    )
  ) {
    if (postgres) {
      query = query.where((eb) =>
        eb.or([
          eb.or(
            candidateSessionIds.map(
              (candidate) =>
                /* kysely-allow-raw: PostgreSQL substring narrowing retains trimmed current IDs. */ sql<boolean>`strpos(current_session_id, ${candidate}) > 0`,
            ),
          ),
          eb("has_optional_references", "=", 1),
        ]),
      );
    } else {
      // Split into covering-index rowid subqueries so SQLite scans only the compact
      // current_session_id and partial has_optional_references indexes instead of
      // reading full entry_json table pages for every session_nodes row.
      const matchingRowids = db
        .selectFrom("session_nodes")
        .select("rowid")
        .where((eb) =>
          eb.or(
            candidateSessionIds.map(
              (candidate) =>
                /* kysely-allow-raw: substring narrowing retains trimmed current IDs. */ sql<boolean>`instr(current_session_id, ${candidate}) > 0`,
            ),
          ),
        )
        .unionAll(
          db
            .selectFrom("session_nodes")
            .select("rowid")
            .where((eb) => eb("has_optional_references", "=", eb.lit(1))),
        );
      query = query.where("rowid", "in", matchingRowids);
    }
  }
  const candidate = candidateSessionIds?.length === 1 ? candidateSessionIds[0] : undefined;
  const referenceQuery = db
    .with(
      (cte) => cte("projected_nodes").materialized(),
      () =>
        query
          .$if(includeWindows, (builder) =>
            builder.select((eb) =>
              eb
                .or([eb("archived_at", "is not", null), eb("pinned_at", "is not", null)])
                .as("retain_windows"),
            ),
          )
          .select((eb) => sessionReferenceProjection(ordered ? eb.ref("updated_at") : undefined)),
    )
    .with(
      (cte) => cte("reference_nodes").materialized(),
      (builder) =>
        builder.selectFrom("projected_nodes").selectAll().select(usableSessionReferenceProjection),
    )
    .selectFrom("reference_nodes")
    // A plain ID survives JSON encoding verbatim. Keep exceptional rows for the entry
    // parser and check the current ID independently of the optional projection.
    .$if(candidate !== undefined && /^[A-Za-z0-9._:@-]+$/u.test(candidate), (builder) =>
      builder.where((eb) =>
        eb.or([
          eb("references", "is", null),
          eb(eb.fn<number>("instr", ["current_session_id", eb.val(candidate)]), ">", 0),
          eb(eb.fn<number>("instr", ["references", eb.val(candidate)]), ">", 0),
        ]),
      ),
    )
    .leftJoin(sessionReferenceAtoms, (join) => join.on(sessionReferenceAtomPath))
    .select(["current_session_id", "session_key", "reference.atom", "reference.fullkey"])
    .$if(ordered, (builder) => builder.select("updated_at"))
    .select(
      /* kysely-allow-raw: only exceptional rows cross into JS as entry JSON. */ sql<
        string | null
      >`CASE WHEN "references" IS NULL THEN (SELECT entry_json FROM session_nodes WHERE session_nodes.session_key = reference_nodes.session_key) END`.as(
        "entry_json",
      ),
    )
    // Drive the window lookup from the compact projection. A second scan of
    // session_nodes would read the wide entry pages again during a full inventory.
    .$if(includeWindows, (builder) =>
      builder.unionAll((eb) =>
        eb
          .selectFrom("projected_nodes")
          .crossJoin("session_windows")
          .where("projected_nodes.retain_windows", "=", 1)
          .whereRef("session_windows.session_key", "=", "projected_nodes.session_key")
          .select([
            "session_windows.session_id as current_session_id",
            "projected_nodes.session_key",
          ])
          .select((row) => [
            row.val(null).as("atom"),
            row.val(null).as("fullkey"),
            row.val(null).as("entry_json"),
          ]),
      ),
    )
    .$if(ordered, (builder) => builder.orderBy("session_key", "asc"));
  const rows = iterateSqliteQuerySync(
    database.db,
    postgres || assertCurrent
      ? query.select((eb) => ["entry_json", eb.val(null).as("atom"), eb.val(null).as("fullkey")])
      : referenceQuery,
  );
  for (const row of rows) {
    assertCurrent?.();
    if (excludedSessionKeys.has(row.session_key)) {
      continue;
    }
    yield { sessionKey: row.session_key, sessionId: row.current_session_id };
    if (row.entry_json !== null) {
      const entry = parseSessionEntryJson({ ...row, entry_json: row.entry_json });
      if (entry) {
        if (budgetWindowOwners) {
          entry.usageFamilySessionIds = entry.usageFamilySessionIds?.filter(
            (id) => budgetWindowOwners.get(id?.trim() ?? "") !== row.session_key,
          );
        }
        for (const sessionId of collectSessionStateIdsForEntry(entry)) {
          yield { sessionKey: row.session_key, sessionId };
        }
      }
    } else if (
      row.atom !== null &&
      row.fullkey !== null &&
      /^\$\.(sessionId|previousSessionId|usageFamilySessionIds\[\d+\]|compactionCheckpoints\[\d+\]\.(sessionId|(?:preCompaction|postCompaction)\.sessionId))$/u.test(
        row.fullkey,
      )
    ) {
      const sessionId = row.atom.trim();
      if (
        sessionId &&
        !(
          row.fullkey.startsWith("$.usageFamilySessionIds[") &&
          budgetWindowOwners?.get(sessionId) === row.session_key
        )
      ) {
        yield { sessionKey: row.session_key, sessionId };
      }
    }
  }
}

export function readSessionReferenceOwners(
  database: Pick<OpenClawAgentDatabase, "db">,
  excludedSessionKeys: ReadonlySet<string>,
  candidateSessionIds: readonly string[],
): Map<string, string> {
  const pending = new Set(candidateSessionIds);
  const owners = new Map<string, string>();
  if (pending.size === 0) {
    return owners;
  }
  for (const { sessionKey, sessionId } of readSessionNodeReferences(
    database,
    excludedSessionKeys,
    candidateSessionIds,
    "ordered",
  )) {
    if (pending.delete(sessionId)) {
      owners.set(sessionId, sessionKey);
      if (pending.size === 0) {
        break;
      }
    }
  }
  return owners;
}

export function readReferencedSessionIds(
  database: Pick<OpenClawAgentDatabase, "db">,
  excludedSessionKeys: ReadonlySet<string> = new Set(),
  candidateSessionIds?: readonly string[],
  diskBudget?: { preserveRecentMs?: number | null },
  assertCurrent?: () => void,
): Set<string> {
  if (candidateSessionIds?.length === 0) {
    return new Set();
  }
  const sessionIds = new Set<string>();
  const candidates = candidateSessionIds ? new Set(candidateSessionIds) : undefined;
  const budgetWindowOwners = diskBudget ? new Map<string, string>() : undefined;
  if (budgetWindowOwners) {
    const db = getSessionKysely(database.db);
    let query = db
      .selectFrom("session_windows")
      .select(["session_id", "session_key"])
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("session_transcript_cold_archives")
              .select("session_id")
              .whereRef(
                "session_transcript_cold_archives.session_id",
                "=",
                "session_windows.session_id",
              ),
          ),
        ),
      );
    if (candidateSessionIds) {
      query = query.where("session_id", "in", sqliteStringSet(candidateSessionIds));
    }
    for (const row of iterateSqliteQuerySync(database.db, query)) {
      assertCurrent?.();
      if (
        row.session_key &&
        isCronSessionKey(row.session_key) &&
        !isCronRunSessionKey(row.session_key)
      ) {
        budgetWindowOwners.set(row.session_id, row.session_key);
      }
    }
  }
  const includeWindows =
    !candidates && !diskBudget && !assertCurrent && !isPostgresSqlConnection(database.db);
  for (const { sessionId } of readSessionNodeReferences(
    database,
    excludedSessionKeys,
    candidateSessionIds,
    includeWindows ? "with-retained-windows" : "nodes",
    assertCurrent,
    budgetWindowOwners,
  )) {
    if (!candidates || candidates.has(sessionId)) {
      sessionIds.add(sessionId);
    }
  }
  if (includeWindows) {
    return sessionIds;
  }
  addRetainedWindowSessionReferences(
    database,
    sessionIds,
    excludedSessionKeys,
    candidateSessionIds,
    diskBudget,
    assertCurrent,
  );
  return candidateSessionIds
    ? new Set(candidateSessionIds.filter((sessionId) => sessionIds.has(sessionId)))
    : sessionIds;
}

export function readReferencedSessionIdsAfterTargetMutation(
  database: OpenClawAgentDatabase,
  target: { canonicalKey: string; storeKeys: string[] },
  candidateSessionIds: readonly string[],
): Set<string> {
  const removedKeys = new Set(
    uniqueStrings([target.canonicalKey, ...target.storeKeys].map((key) => key.trim())),
  );
  return readReferencedSessionIds(database, removedKeys, candidateSessionIds);
}

export function readSessionGenerationIdsForKeys(
  database: Pick<OpenClawAgentDatabase, "db">,
  keys: Iterable<string>,
  options: { exactStoredKeys?: boolean } = {},
): string[] {
  const sessionKeys = [...keys].map((key) => (options.exactStoredKeys ? key : key.trim()));
  if (sessionKeys.length === 0) {
    return [];
  }
  const db = getSessionKysely(database.db);
  return executeSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_windows")
      .select("session_id")
      .where("session_key", "in", sqliteStringSet(sessionKeys)),
  ).rows.map((row) => row.session_id);
}

export function collectProjectedReferencedSessionIds(params: {
  database: Pick<OpenClawAgentDatabase, "db">;
  excludedSessionKeys: Iterable<string>;
  projectedStore: Record<string, SessionEntry>;
  candidateSessionIds?: readonly string[];
}): Set<string> {
  const excludedSessionKeys = new Set(params.excludedSessionKeys);
  const sessionIds = readReferencedSessionIds(
    params.database,
    excludedSessionKeys,
    params.candidateSessionIds,
  );
  for (const entry of Object.values(params.projectedStore)) {
    for (const sessionId of collectSessionStateIdsForEntry(entry)) {
      sessionIds.add(sessionId);
    }
  }
  return sessionIds;
}
