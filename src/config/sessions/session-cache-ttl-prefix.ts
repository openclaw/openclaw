import { sql, type AliasedSelectQueryBuilder } from "kysely";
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
import {
  collectCacheTtlProjectionPrefix,
  startsCacheTtlProjectionPrefix,
} from "./session-cache-ttl-prefix-values.js";
import {
  readTranscriptPayload,
  transcriptEventModelNavigationSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";
import { assertTranscriptNavigationValid } from "./transcript-predicate-fields.js";

type ControlMarkers = AliasedSelectQueryBuilder<
  { active_position: number; event_seq: number; event_type: string | null; session_id: string },
  "marker"
>;

function iterateControlEvents(
  projection: CurrentTranscriptProjection,
  markers: ControlMarkers,
  ordered: boolean,
) {
  const entryType =
    /* kysely-allow-raw: exact-row identities carry the parsed kind; legacy rows retain native navigation. */
    sql`coalesce(marker.event_type, ${transcriptPredicateSql(projection.database.db, "navigation_last_type", "event")})`;
  const db = getActiveTranscriptKysely(projection.database);
  return iterateSqliteQuerySync(
    projection.database.db,
    db
      .selectFrom(markers)
      .crossJoin("transcript_events as event")
      .whereRef("event.session_id", "=", "marker.session_id")
      .whereRef("event.seq", "=", "marker.event_seq")
      .select(["event.seq", "marker.active_position"])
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
      .$if(ordered, (query) => query.orderBy("marker.active_position", "desc")),
  );
}

function selectControlIdentities(projection: CurrentTranscriptProjection) {
  return getActiveTranscriptKysely(projection.database)
    .selectFrom("transcript_event_identities")
    .select(["session_id", "seq", "event_type"])
    .where("session_id", "=", projection.resolved.sessionId);
}

function findPrefixStart(
  projection: CurrentTranscriptProjection,
  anchor: { activePosition: number; beforeRawSeq?: number },
  decode: (row: { reset_json: string | null; seq: number }) => unknown,
): number | undefined {
  const db = getActiveTranscriptKysely(projection.database);
  const anchorSeq = db
    .selectFrom("session_transcript_active_events")
    .select("event_seq")
    .where("session_id", "=", projection.resolved.sessionId)
    .where("active_position", "=", anchor.activePosition);
  const identities = selectControlIdentities(projection)
    .where("seq", "<", anchorSeq)
    .$if(anchor.beforeRawSeq !== undefined, (query) =>
      query.where("seq", "<", anchor.beforeRawSeq!),
    );
  const markers = db
    .selectFrom(
      identities
        .where("event_type", "=", "custom")
        .unionAll(identities.where("event_type", "=", "reset"))
        .unionAll(identities.where("event_type", "is", null))
        .orderBy("seq", "desc")
        .limit(engineUnboundedRowLimit(projection.database.db))
        .as("identity"),
    )
    .crossJoin("session_transcript_active_events as active")
    .whereRef("identity.session_id", "=", "active.session_id")
    .whereRef("identity.seq", "=", "active.event_seq")
    .where("active.active_position", "<", anchor.activePosition)
    .select([
      "active.session_id",
      "active.event_seq",
      "active.active_position",
      "identity.event_type",
    ])
    .as("marker");
  for (const row of iterateControlEvents(projection, markers, false)) {
    if (row.navigation_valid !== 0 && startsCacheTtlProjectionPrefix(decode(row))) {
      return row.active_position;
    }
  }
  return undefined;
}

export function readCacheTtlProjectionPrefix(
  projection: CurrentTranscriptProjection,
  anchor:
    | { activePosition: number; id: string; entry: Record<string, unknown>; beforeRawSeq?: number }
    | undefined,
): CacheTtlProjectionPrefix | undefined {
  if (!anchor || anchor.activePosition === 0) {
    return undefined;
  }
  const decoded = new Map<number, unknown>();
  const decode = (row: { reset_json: string | null; seq: number }): unknown => {
    if (!decoded.has(row.seq)) {
      const eventJson =
        row.reset_json ?? readTranscriptPayload(readSnapshotEventRows(projection, [row.seq])[0]!);
      decoded.set(row.seq, JSON.parse(eventJson));
    }
    return decoded.get(row.seq);
  };
  const start = projection.hasUnindexedPrefix
    ? undefined
    : findPrefixStart(projection, anchor, decode);
  const scanPositions = projection.hasUnindexedPrefix || start !== undefined;
  const db = getActiveTranscriptKysely(projection.database);
  const indexed = selectControlIdentities(projection);
  const candidates = scanPositions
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
    !scanPositions &&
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
    .$if(start !== undefined, (query) => query.where("active.active_position", ">=", start!))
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
  return collectCacheTtlProjectionPrefix(
    anchor,
    (function* () {
      for (const row of iterateControlEvents(projection, markers, true)) {
        assertTranscriptNavigationValid(row.navigation_valid);
        yield decode(row);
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
  const visible = new Set(view.getBranch().map((entry) => entry.id));
  const parents = new Map([...bounded.opaqueParents, ...bounded.parents]);
  return prefixes.flatMap((prefix) => {
    if (prefix.anchorIds.some((id) => view.getEntry(id) !== undefined)) {
      return [prefix];
    }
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
      id = parents.get(id) ?? null;
    }
    return [];
  });
}
