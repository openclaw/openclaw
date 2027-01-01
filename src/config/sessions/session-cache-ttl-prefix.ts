import { sql } from "kysely";
import { engineIndexHint } from "../../infra/database-engine/index-hint.js";
import { engineUnboundedRowLimit } from "../../infra/database-engine/row-limit.js";
import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { supportsSqliteSubqueryOrderReuse } from "../../infra/sqlite-native-runtime.js";
import type {
  CacheTtlProjectionPrefix,
  SessionTranscriptBoundedActiveContext,
} from "./session-accessor.sqlite-contract.js";
import {
  getActiveTranscriptKysely,
  readSnapshotEventRows,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import { collectCacheTtlProjectionPrefix } from "./session-cache-ttl-prefix-values.js";
import {
  readTranscriptPayload,
  transcriptEventModelNavigationSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";
import { assertTranscriptNavigationValid } from "./transcript-predicate-fields.js";

export function readCacheTtlProjectionPrefix(
  projection: CurrentTranscriptProjection,
  anchor:
    | { activePosition: number; id: string; entry: Record<string, unknown>; beforeRawSeq?: number }
    | undefined,
): CacheTtlProjectionPrefix | undefined {
  if (!anchor || anchor.activePosition === 0) {
    return undefined;
  }
  const entryType =
    /* kysely-allow-raw: exact-row identities carry the parsed kind; legacy rows retain native navigation. */
    sql`coalesce(marker.event_type, ${transcriptPredicateSql(projection.database.db, "navigation_last_type", "event")})`;
  const db = getActiveTranscriptKysely(projection.database);
  const indexed = db
    .selectFrom("transcript_event_identities")
    .select(["session_id", "seq", "event_type"])
    .where("session_id", "=", projection.resolved.sessionId);
  const candidates = projection.hasUnindexedPrefix
    ? db
        .selectFrom("session_transcript_active_events as active")
        .leftJoin(
          indexed
            .clearWhere()
            .modifyEnd(
              engineIndexHint(
                projection.database.db,
                "idx_agent_transcript_event_identity_sequence",
              ),
            )
            .as("identity"),
          (join) =>
            join
              .onRef("identity.session_id", "=", "active.session_id")
              .onRef("identity.seq", "=", "active.event_seq"),
        )
    : db
        .selectFrom(
          indexed
            .where("event_type", "in", ["custom", "reset"])
            .unionAll(indexed.where("event_type", "is", null))
            .as("identity"),
        )
        .crossJoin("session_transcript_active_events as active")
        .whereRef("identity.session_id", "=", "active.session_id")
        .whereRef("identity.seq", "=", "active.event_seq");
  const orderMarkersFirst =
    !projection.hasUnindexedPrefix &&
    !isPostgresSqlConnection(projection.database.db) &&
    supportsSqliteSubqueryOrderReuse();
  const markers = candidates
    .select([
      "active.session_id",
      "active.event_seq",
      "active.active_position",
      "identity.event_type",
    ])
    .where("active.session_id", "=", projection.resolved.sessionId)
    .where("active.active_position", "<", anchor.activePosition)
    .$call((query) =>
      anchor.beforeRawSeq === undefined
        ? query
        : query.where("active.event_seq", "<", anchor.beforeRawSeq),
    )
    .$if(orderMarkersFirst, (query) =>
      query
        .orderBy("active.active_position", "desc")
        .limit(engineUnboundedRowLimit(projection.database.db)),
    )
    .as("marker");
  const rows = iterateSqliteQuerySync(
    projection.database.db,
    db
      .selectFrom(markers)
      .crossJoin("transcript_events as event")
      .whereRef("event.session_id", "=", "marker.session_id")
      .whereRef("event.seq", "=", "marker.event_seq")
      .select("event.seq")
      .select((eb) =>
        eb
          .case()
          .when(entryType, "=", "reset")
          .then(
            transcriptEventModelNavigationSql(projection.database.db, "event", sql.lit("reset")),
          )
          .else(null)
          .end()
          .as("reset_json"),
      )
      .select(
        transcriptPredicateSql(projection.database.db, "navigation_valid", "event").as(
          "navigation_valid",
        ),
      )
      .where((eb) =>
        eb
          .case()
          .when("marker.event_type", "not in", ["custom", "reset"])
          .then(false)
          .else(
            eb.or([
              eb(
                transcriptPredicateSql(projection.database.db, "navigation_valid", "event"),
                "=",
                0,
              ),
              eb(entryType, "=", "reset"),
              eb.and([
                eb(entryType, "=", "custom"),
                eb(
                  transcriptPredicateSql(
                    projection.database.db,
                    "navigation_last_custom_type",
                    "event",
                  ),
                  "=",
                  "openclaw.cache-ttl",
                ),
              ]),
            ]),
          )
          .end(),
      )
      .orderBy("marker.active_position", "desc"),
  );
  return collectCacheTtlProjectionPrefix(
    anchor,
    (function* () {
      for (const row of rows) {
        assertTranscriptNavigationValid(row.navigation_valid);
        const eventJson =
          row.reset_json ?? readTranscriptPayload(readSnapshotEventRows(projection, [row.seq])[0]!);
        yield JSON.parse(eventJson) as unknown;
      }
    })(),
  );
}

export function bindCacheTtlProjectionPrefixes(
  bounded: Pick<
    SessionTranscriptBoundedActiveContext,
    "cacheTtlProjectionPrefixes" | "activeLeafEntryId" | "parents" | "opaqueParents"
  >,
  view: {
    getBranch(): readonly { id: string }[];
    getEntry(id: string): { id: string } | undefined;
  },
): SessionTranscriptBoundedActiveContext["cacheTtlProjectionPrefixes"] {
  const prefixes = bounded.cacheTtlProjectionPrefixes;
  if (!prefixes?.length) {
    return prefixes;
  }
  let visible: Set<string> | undefined;
  return prefixes.flatMap((prefix) => {
    if (prefix.anchorIds.some((id) => view.getEntry(id) !== undefined)) {
      return [prefix];
    }
    visible ??= new Set(view.getBranch().map((entry) => entry.id));
    const seen = new Set<string>();
    let id = bounded.activeLeafEntryId;
    let anchorId: string | undefined;
    while (id && !seen.has(id)) {
      if (visible.has(id)) {
        anchorId = id;
      }
      if (prefix.anchorIds.includes(id)) {
        return [{ ...prefix, anchorIds: anchorId ? [anchorId] : [] }];
      }
      seen.add(id);
      const parentId = bounded.parents.get(id);
      id = parentId === undefined ? (bounded.opaqueParents.get(id) ?? null) : parentId;
    }
    return [];
  });
}
