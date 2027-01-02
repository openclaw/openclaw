import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import {
  CODE_MODE_STORE_CUSTOM_TYPE,
  collectCodeModeStoreWrites,
} from "../../agents/code-mode-session-store-replay.js";
import {
  jsonExtractText,
  jsonLastStringValue,
  jsonPathValue,
  jsonType,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../../sessions/nested-tool-activity.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { readSessionEntryIdentity } from "./session-accessor.sqlite-entry-read.js";
import {
  findUnindexedActiveTranscriptEntry,
  iterateUnindexedActiveTranscriptNavigation,
} from "./session-accessor.sqlite-history-navigation.js";
import {
  type CurrentTranscriptProjection,
  readCurrentProjectionSnapshot,
  selectActiveTranscriptIdentityRows,
  selectActiveTranscriptMetadataRows,
} from "./session-accessor.sqlite-projection-read.js";
import { readTranscriptIdentityByEventId } from "./session-accessor.sqlite-read.js";
import {
  getSessionKysely,
  resolveSqliteTranscriptReadScope,
} from "./session-accessor.sqlite-scope.js";
import {
  loadTranscriptSuffixEventsBoundedFromDatabase,
  readPreviousIndexedTranscriptEventSync,
} from "./session-accessor.sqlite-suffix-read.js";
import {
  resolveTranscriptMessageAppendParent,
  createKeptControlReader,
  findUnindexedNavigationEntry,
  typedNavigationCount,
  selectTranscriptNavigationRows,
} from "./session-accessor.sqlite-transcript-parent.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import type { SessionTranscriptRuntimeTarget } from "./session-accessor.types.js";
import { readWithCanonicalSessionAdmission } from "./session-canonical-key.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import type {
  SessionTranscriptMaintenanceRead,
  SessionTranscriptMaintenanceFacts,
} from "./session-transcript-hydration.types.js";
import {
  REWRITE_PAGE_ROWS,
  selectTranscriptMaintenanceSuffix,
  assertTranscriptRewriteVersion,
  selectRewriteLabels,
  selectTranscriptRewritePage,
  resolveRewriteKeptTargets,
} from "./session-transcript-maintenance-suffix.js";
import { shouldProjectActiveEvent } from "./session-transcript-projection-append.js";
import { SessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import { transcriptEventHeaderReadBytesSql } from "./session-transcript-read-bytes.js";
import {
  SessionTranscriptReadFenceError,
  resolveSqliteSessionTranscriptReadFence,
} from "./session-transcript-read-fence.js";
import {
  readIndexedCustomBranchSequences,
  readTranscriptReportEvent,
  readTranscriptReportEvents,
  readTranscriptReportNavigation,
} from "./session-transcript-report-read.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";
import {
  isSessionTranscriptLeafControl,
  parseSessionTranscriptTreeEntry,
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";

type RewriteRequest = Extract<
  SessionTranscriptMaintenanceRead,
  { operation: "rewrite"; entryId: string }
>;

function* readRewriteLabels(
  projection: CurrentTranscriptProjection,
  fromSeq: number,
  remaining: ReadonlySet<string>,
) {
  const {
    database,
    resolved: { sessionId },
    state,
  } = projection;
  // Older imports can have gaps in the identity index. Skip known non-labels,
  // then check navigation before decoding a payload from the remaining rows.
  const labels = selectTranscriptNavigationRows(database, sessionId)
    .select("seq")
    .where("seq", ">=", fromSeq)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("transcript_event_identities as identity")
            .select("identity.seq")
            .whereRef("identity.session_id", "=", "transcript_events.session_id")
            .whereRef("identity.seq", "=", "transcript_events.seq")
            .where("identity.event_type", "not in", ["label", ""]),
        ),
      ),
    )
    .clearOrderBy()
    .orderBy("seq", "desc")
    .limit(REWRITE_PAGE_ROWS);
  let through = state.indexedSeq;
  for (;;) {
    const { rows } = executeSqliteQuerySync(database.db, labels.where("seq", "<=", through));
    for (const row of rows) {
      const entry = asOptionalRecord(JSON.parse(row.event_json));
      if (
        entry?.type === "label" &&
        typeof entry.targetId === "string" &&
        remaining.has(entry.targetId)
      ) {
        yield readTranscriptReportEvent(database, sessionId, row.seq);
      }
      through = row.seq - 1;
    }
    if (rows.length < REWRITE_PAGE_ROWS) {
      return;
    }
  }
}

function readLocalBranchPage(
  projection: CurrentTranscriptProjection,
  leaf: string,
  request: RewriteRequest,
) {
  const {
    database,
    resolved: { sessionId },
  } = projection;
  const navigation = selectTranscriptNavigationRows(database, sessionId).select([
    "seq",
    transcriptEventHeaderReadBytesSql().as("bytes"),
  ]);
  if (request.branchWindow) {
    const seqs = request.branchWindow;
    if (seqs.length < 2 || seqs.length > REWRITE_PAGE_ROWS + 2) {
      throw new Error("Invalid transcript rewrite window");
    }
    const bySeq = new Map(
      executeSqliteQuerySync(database.db, navigation.where("seq", "in", seqs)).rows.map((row) => [
        row.seq,
        row,
      ]),
    );
    const [previous, ...rows] = seqs.map((seq) => {
      const row = bySeq.get(seq);
      const entry = row && asOptionalRecord(JSON.parse(row.event_json));
      const id = readNonBlankString(entry?.id);
      if (
        !row ||
        !id ||
        !shouldProjectActiveEvent(entry) ||
        isSessionTranscriptLeafControl(entry)
      ) {
        throw new Error("Invalid transcript rewrite row");
      }
      return { id, seq, bytes: row.bytes + 1 };
    });
    if (
      !previous ||
      rows[0]?.id !== request.entryId ||
      (rows.length <= REWRITE_PAGE_ROWS && rows.at(-1)?.id !== leaf)
    ) {
      throw new Error("Invalid transcript rewrite continuation");
    }
    return selectTranscriptRewritePage(rows, request.retainedIds, previous.id, (row) => row.bytes);
  }
  const throughSeq =
    readTranscriptIdentityByEventId(database, sessionId, leaf)?.seq ??
    findUnindexedNavigationEntry(projection, leaf)?.event_seq;
  if (throughSeq === undefined) {
    throw new Error("Transcript rewrite entry is not on the selected path");
  }
  const readIndexedAncestry = () => {
    if (projection.hasUnindexedPrefix) {
      return undefined;
    }
    const db = getSessionKysely(database.db);
    const ancestors = db
      .withRecursive("rewrite_path", (query) =>
        query
          .selectFrom("transcript_event_identities")
          .select(["parent_id", "seq"])
          .where("session_id", "=", sessionId)
          .where("event_id", "=", leaf)
          .where(
            typedNavigationCount(projection, throughSeq, ["leaf", "reset"]),
            "=",
            throughSeq + 1,
          )
          .unionAll(
            query
              .selectFrom("transcript_event_identities as parent")
              .innerJoin("rewrite_path as child", "parent.event_id", "child.parent_id")
              .select(["parent.parent_id", "parent.seq"])
              .where("parent.session_id", "=", sessionId)
              .whereRef("parent.seq", "<", "child.seq"),
          ),
      )
      .selectFrom("rewrite_path")
      .select("seq");
    const rows = executeSqliteQuerySync(database.db, navigation.where("seq", "in", ancestors)).rows;
    let parentId: string | null = null;
    for (const row of rows) {
      const entry = parseSessionTranscriptTreeEntry(JSON.parse(row.event_json));
      if (
        !entry ||
        entry.parentId !== parentId ||
        (row.seq !== throughSeq && entry.leafId !== entry.id)
      ) {
        return undefined;
      }
      parentId = entry.id;
    }
    return parentId === leaf ? rows : undefined;
  };
  const metadata =
    readIndexedAncestry() ??
    executeSqliteQuerySync(database.db, navigation.where("seq", "<=", throughSeq)).rows;
  const selected = () => {
    const tree = scanSessionTranscriptTree(
      metadata.map((row) => JSON.parse(row.event_json) as unknown),
    );
    return tree.hasInvalidLeafControl ? [] : selectSessionTranscriptTreePathNodes(tree, leaf);
  };
  let branch = selected();
  if (branch[0]?.parentId) {
    for (const row of iterateSqliteQuerySync(
      database.db,
      navigation.where("seq", ">", throughSeq),
    )) {
      metadata.push(row);
    }
    branch = selected();
  }
  const path = branch.filter(({ entry }) => shouldProjectActiveEvent(entry));
  const start = path.findIndex(({ id }) => id === request.entryId);
  if (start < 0 || path.at(-1)?.id !== leaf) {
    throw new Error("Transcript rewrite entry is not on the selected path");
  }
  const rows = path.slice(start, start + REWRITE_PAGE_ROWS + 1).map(({ id, index }) => {
    const { seq, bytes } = metadata[index]!;
    return { id, seq, bytes: bytes + 1 };
  });
  const page = selectTranscriptRewritePage(
    rows,
    request.retainedIds,
    path[start - 1]?.id ?? null,
    (row) => row.bytes,
  );
  if (!page.rewrite.nextEntryId) {
    return page;
  }
  const branchSeqs = path.slice(start).map(({ index }) => metadata[index]!.seq);
  return { ...page, rewrite: { ...page.rewrite, branchSeqs } };
}

function readRewritePage(projection: CurrentTranscriptProjection, request: RewriteRequest) {
  const { database, resolved, state } = projection;
  const lookup = (id: string) =>
    executeSqliteQueryTakeFirstSync(
      database.db,
      selectActiveTranscriptIdentityRows(database)
        .select("active.active_position")
        .where("identity.session_id", "=", resolved.sessionId)
        .where("identity.event_id", "=", id),
    ) ??
    (!projection.hasUnindexedPrefix &&
    readTranscriptIdentityByEventId(database, resolved.sessionId, id)
      ? undefined
      : findUnindexedActiveTranscriptEntry(projection, id));
  const leaf = request.pendingLeafId;
  const tip = leaf && !request.branchWindow ? lookup(leaf) : undefined;
  if (leaf && !tip) {
    return readLocalBranchPage(projection, leaf, request);
  }
  const anchor = lookup(request.entryId);
  const end = tip ? tip.active_position + 1 : state.activeEventCount;
  if (!anchor || anchor.active_position >= end) {
    throw new Error("Transcript rewrite entry is not on the selected path");
  }
  const start = anchor.active_position;
  const offset = Math.max(0, start - 1);
  const limit = Math.min(end - start, REWRITE_PAGE_ROWS + 1) + start - offset;
  const rows = executeSqliteQuerySync(
    database.db,
    selectActiveTranscriptMetadataRows(database)
      .leftJoin("transcript_event_identities as identity", (join) =>
        join
          .onRef("identity.session_id", "=", "active.session_id")
          .onRef("identity.seq", "=", "active.event_seq"),
      )
      .select("identity.event_id as id")
      .where("active.session_id", "=", resolved.sessionId)
      .where("active.active_position", ">=", offset)
      .orderBy("active.active_position", "asc")
      .limit(limit),
  ).rows;
  if (rows.some((row) => row.id === null)) {
    for (const prior of iterateUnindexedActiveTranscriptNavigation(projection, {
      fromActivePosition: offset,
      beforeActivePosition: offset + limit,
    })) {
      const row = rows[prior.active_position - offset];
      if (row?.event_seq === prior.event_seq && typeof prior.event.id === "string") {
        row.id ??= prior.event.id;
      }
    }
  }
  if (rows.length !== limit) {
    throw new Error("Transcript rewrite page is incomplete");
  }
  const page = rows.map((row, index) => {
    if (row.active_position !== offset + index || !row.id) {
      throw new Error("Transcript rewrite requires a selected entry");
    }
    return { id: row.id, seq: row.event_seq, bytes: row.serialized_bytes };
  });
  return selectTranscriptRewritePage(
    page.slice(start - offset),
    request.retainedIds,
    start > 0 ? page[0]!.id : null,
    (row) => row.bytes,
  );
}

export function readSessionTranscriptMaintenance(
  database: OpenClawAgentReadOnlyDatabase,
  target: SessionTranscriptRuntimeTarget,
  request: SessionTranscriptMaintenanceRead,
): SessionTranscriptMaintenanceFacts {
  if (request.operation === "custom-branch" || request.operation === "code-mode-store") {
    return readWithCanonicalSessionAdmission(database, () => {
      const diagnosticContext: { codeModeReplay?: string } = {};
      const read = () => {
        const fence = resolveSqliteSessionTranscriptReadFence({ database, ...target });
        assertSessionTranscriptHot(database.db, target.sessionId);
        const version = readTranscriptContextVersionInTransaction(database, target.sessionId);
        if (request.operation === "code-mode-store" && fence && version.rawSeq !== null) {
          version.rawSeq = Math.min(version.rawSeq, fence.beforeRawSeq - 1);
        }
        const customType =
          request.operation === "code-mode-store"
            ? CODE_MODE_STORE_CUSTOM_TYPE
            : request.customType;
        const checkpoint = request.operation === "code-mode-store" ? request.checkpoint : undefined;
        let events: Iterable<Record<string, unknown>> | undefined;
        if (
          checkpoint &&
          checkpoint.generation === version.generation &&
          checkpoint.rawSeq <= (version.rawSeq ?? -1)
        ) {
          const rows = iterateSqliteQuerySync(
            database.db,
            getSessionKysely(database.db)
              .selectFrom("transcript_events")
              .select(transcriptEventJsonSql(database.db).as("event_json"))
              .where("session_id", "=", target.sessionId)
              .where("seq", ">", checkpoint.rawSeq)
              .where("seq", "<=", version.rawSeq!)
              .orderBy("seq", "asc")
              .limit(257),
          );
          events = selectTranscriptMaintenanceSuffix(
            (function* () {
              for (const row of rows) {
                yield {
                  event: JSON.parse(row.event_json) as unknown,
                  bytes: row.event_json.length * 2,
                };
              }
            })(),
            checkpoint,
            request.leafEntryId,
            customType,
          );
          diagnosticContext.codeModeReplay =
            events === undefined ? "suffix-rejected" : "incremental";
        } else if (request.operation === "code-mode-store") {
          diagnosticContext.codeModeReplay = !checkpoint
            ? "no-checkpoint"
            : checkpoint.generation !== version.generation
              ? "generation-changed"
              : "checkpoint-out-of-range";
        }
        const incremental = events !== undefined;
        if (!events) {
          const indexedSequences = readIndexedCustomBranchSequences(
            database,
            target.sessionId,
            request.leafEntryId,
            customType,
            fence?.beforeRawSeq,
          );
          if (indexedSequences !== undefined) {
            const indexedEvents = readTranscriptReportEvents(
              database,
              target.sessionId,
              indexedSequences,
            );
            events =
              request.operation === "code-mode-store"
                ? indexedEvents
                : (function* () {
                    for (const event of indexedEvents) {
                      if (event.type === "custom" && event.customType === customType) {
                        yield event;
                      }
                    }
                  })();
          } else {
            const candidates = new Set<number>();
            const readNavigation = () =>
              readTranscriptReportNavigation(database, target.sessionId, fence?.beforeRawSeq, {
                type: customType,
                candidates,
              });
            if (request.operation === "code-mode-store" && !isPostgresSqlConnection(database.db)) {
              const sequences = readNavigation().customBranchSequences(
                request.leafEntryId,
                candidates,
              );
              if (sequences) {
                events = readTranscriptReportEvents(database, target.sessionId, sequences);
              }
            } else {
              events = readNavigation().readCustomBranch(request.leafEntryId, customType, (seq) =>
                candidates.has(seq)
                  ? readTranscriptReportEvent(database, target.sessionId, seq)
                  : undefined,
              );
            }
          }
        }
        return {
          kind: "transcript-maintenance" as const,
          version,
          ...(request.operation === "code-mode-store"
            ? {
                store: events
                  ? { writes: collectCodeModeStoreWrites(events, incremental), incremental }
                  : undefined,
              }
            : { events: events && [...events] }),
        };
      };
      return runSqliteReadSnapshotSync(database.db, read, { diagnosticContext });
    });
  }
  if (request.operation === "previous") {
    return {
      kind: "transcript-maintenance",
      previous: readPreviousIndexedTranscriptEventSync(target, request.beforeSeq, {
        readOnly: true,
      })?.event,
    };
  }
  if (request.operation === "rewrite") {
    return readWithCanonicalSessionAdmission(database, () => {
      const resolved = resolveSqliteTranscriptReadScope(target);
      const snapshot = readCurrentProjectionSnapshot(database, resolved, (projection) => {
        const { version } = projection;
        const fence = resolveSqliteSessionTranscriptReadFence({ database, ...resolved });
        if (fence && version.rawSeq !== null && version.rawSeq >= fence.beforeRawSeq) {
          throw new SessionTranscriptReadFenceError(
            "Transcript suffix crosses the current-turn admission fence",
          );
        }
        assertTranscriptRewriteVersion(request.version, version);
        if ("labelTargets" in request) {
          return {
            kind: "transcript-maintenance" as const,
            version,
            labels: selectRewriteLabels(request.labelTargets, (remaining) =>
              readRewriteLabels(projection, request.fromSeq, remaining),
            ),
          };
        }
        const { rewrite, omitted, seq } = readRewritePage(projection, request);
        const events = [
          ...readTranscriptReportEvents(
            database,
            resolved.sessionId,
            omitted.map((row) => row.seq),
          ),
        ];
        const keptTargets = resolveRewriteKeptTargets(
          request.firstKeptIds,
          events,
          createKeptControlReader(projection),
        );
        return {
          kind: "transcript-maintenance" as const,
          version,
          seq,
          rewrite: { ...rewrite, keptTargets },
          events,
        };
      });
      if (snapshot.kind !== "value") {
        assertTranscriptRewriteVersion(request.version, snapshot.version);
        throw new SessionTranscriptProjectionUnavailableError(resolved.sessionId);
      }
      return snapshot.value;
    });
  }
  if (request.operation === "suffix") {
    return {
      kind: "transcript-maintenance",
      events: loadTranscriptSuffixEventsBoundedFromDatabase(
        database,
        target,
        request.startSeq,
        request,
      ),
    };
  }
  if (request.operation === "nested-activity") {
    return readWithCanonicalSessionAdmission(database, () =>
      runSqliteReadSnapshotSync(database.db, () => {
        const first = readTranscriptIdentityByEventId(
          database,
          target.sessionId,
          request.firstEntryId,
        );
        const last = readTranscriptIdentityByEventId(
          database,
          target.sessionId,
          request.lastEntryId,
        );
        if (!first || !last || first.seq > last.seq) {
          throw new Error("Accepted nested tool activity is no longer available");
        }
        const rows = iterateSqliteQuerySync(
          database.db,
          getSessionKysely(database.db)
            .selectFrom("transcript_events")
            .select(transcriptEventJsonSql(database.db).as("event_json"))
            .where("session_id", "=", target.sessionId)
            .where("seq", ">=", first.seq)
            .where("seq", "<=", last.seq)
            .$if(!isPostgresSqlConnection(database.db), (query) =>
              query.where((eb) => {
                const metadata = eb.ref("navigation_json");
                const navigation = jsonExtractText(database.db, metadata, "navigation");
                const model = jsonExtractText(database.db, metadata, "model");
                const members = getSessionKysely(database.db)
                  .fn<{ key: string }>("json_each", [navigation])
                  .as("member");
                const envelopeMembers = getSessionKysely(database.db)
                  .selectFrom(members)
                  .select((member) => member.fn.countAll<number>().as("count"))
                  .where("member.key", "in", ["type", "message"]);
                return eb
                  .case()
                  .when(
                    eb.and([
                      eb("event_json", "is", null),
                      eb("navigation_json", "is not", null),
                      eb(envelopeMembers, "=", 2),
                      eb(jsonPathValue(database.db, navigation, eb.val("$.type")), "=", "message"),
                      eb(jsonType(database.db, navigation, eb.val("$.message")), "=", "object"),
                    ]),
                  )
                  .then(
                    eb(
                      jsonLastStringValue(database.db, eb.fn.coalesce(model, eb.val("{}")), [
                        "message",
                        "customType",
                      ]),
                      "=",
                      NESTED_TOOL_ACTIVITY_CUSTOM_TYPE,
                    ),
                  )
                  .else(true)
                  .end();
              }),
            )
            .orderBy("seq", "asc"),
        );
        const events: TranscriptEvent[] = [];
        for (const row of rows) {
          const event: TranscriptEvent = JSON.parse(row.event_json);
          const message = asOptionalRecord(asOptionalRecord(event)?.message);
          if (
            message?.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE &&
            asOptionalRecord(message.details)?.scopeId === request.scopeId
          ) {
            events.push(event);
          }
        }
        return { kind: "transcript-maintenance" as const, events };
      }),
    );
  }
  return readWithCanonicalSessionAdmission(database, () =>
    runSqliteReadSnapshotSync(
      database.db,
      (): SessionTranscriptMaintenanceFacts =>
        request.operation === "identity"
          ? {
              kind: "transcript-maintenance",
              seq: readTranscriptIdentityByEventId(database, target.sessionId, request.eventId)
                ?.seq,
            }
          : {
              kind: "transcript-maintenance",
              version: readTranscriptContextVersionInTransaction(database, target.sessionId),
              rewrittenAt: executeSqliteQueryTakeFirstSync(
                database.db,
                getSessionKysely(database.db)
                  .selectFrom("transcript_rewrite_watermarks")
                  .select("updated_at")
                  .where("session_id", "=", target.sessionId),
              )?.updated_at,
              lifecycleRevision: readSessionEntryIdentity(database, target.sessionKey)
                ?.lifecycleRevision,
              appendParentId: resolveTranscriptMessageAppendParent(database, target.sessionId, {}),
            },
      { databaseLabel: database.path, operationLabel: "session transcript maintenance read" },
    ),
  );
}
