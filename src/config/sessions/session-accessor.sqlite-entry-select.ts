import { expressionBuilder } from "kysely";
import { jsonArrayValue, jsonOrderedArray } from "../../infra/database-engine/json-values.js";
import { executeSqliteQuerySync, sqliteStringSet } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import {
  getExactSessionEntryQueries,
  selectReadableSessionEntryRows,
} from "./session-accessor.sqlite-entry-query.js";
import {
  selectSessionEntryWindowFacts,
  takeSessionEntryWindowFacts,
} from "./session-accessor.sqlite-provenance.js";
import { canonicalSessionValidationQuery } from "./session-canonical-key.js";
import type { CanonicalSessionValidationRow } from "./session-canonical-row.js";
import type { SessionEntryProjection } from "./session-entry-snapshot-values.js";
import { sessionEntrySnapshotColumnsForKeys } from "./session-entry-snapshots.js";
import type { ResolvedSessionEntryRow } from "./session-entry-storage.types.js";

type OpenClawAgentDatabaseReader = Pick<OpenClawAgentDatabase, "agentId" | "db">;

export type ReadableSessionEntryRow = ResolvedSessionEntryRow["row"] &
  (CanonicalSessionValidationRow | { retained_window_id?: never });

export function readSelectedSessionEntryRows(
  database: OpenClawAgentDatabaseReader,
  selection: string | readonly string[],
  projection: SessionEntryProjection | "delivery",
  validation?: "canonical",
  options?: {
    includeBoardPresence?: boolean;
    includeMembership?: boolean;
    includeWindowFacts?: true;
    includeMetadataColumns?: boolean;
    includeRowTranscriptProjection?: true;
    projectParticipants?: false;
  },
): ReadableSessionEntryRow[] {
  const key =
    typeof selection === "string" ? selection : selection.length === 1 ? selection[0] : undefined;
  if (
    key !== undefined &&
    projection !== "delivery" &&
    !options?.includeBoardPresence &&
    !options?.includeMembership &&
    !options?.includeWindowFacts &&
    !options?.includeMetadataColumns &&
    !options?.includeRowTranscriptProjection
  ) {
    const queries = getExactSessionEntryQueries(database.db);
    const row =
      validation === "canonical"
        ? queries.canonical(key, projection)
        : queries.row(key, projection);
    return row ? [row] : [];
  }
  const baseQuery =
    validation === "canonical"
      ? canonicalSessionValidationQuery(database, { metadata: true })
          .select("session_nodes.updated_at")
          .select(
            sessionEntrySnapshotColumnsForKeys(
              undefined,
              projection === "delivery" ? "list" : projection,
            ),
          )
      : selectReadableSessionEntryRows(database, projection);
  const metadataQuery = baseQuery.$if(
    validation !== "canonical" && options?.includeMetadataColumns === true,
    (builder) =>
      builder.select([
        "session_nodes.last_read_at",
        "session_nodes.pinned_at",
        "session_nodes.icon",
      ]),
  );
  const windowQuery = metadataQuery.$if(options?.includeWindowFacts === true, (builder) =>
    builder
      .leftJoin(
        selectSessionEntryWindowFacts(database),
        "entry_window.window_session_id",
        "session_nodes.current_session_id",
      )
      .selectAll("entry_window")
      .select((eb) => [
        eb
          .selectFrom("transcript_rewrite_watermarks")
          .select("generation")
          .whereRef("session_id", "=", "session_nodes.current_session_id")
          .as("transcript_generation"),
        eb.fn
          .coalesce(
            eb
              .selectFrom("session_transcript_cold_archives")
              .select("last_seq")
              .whereRef("session_id", "=", "session_nodes.current_session_id"),
            eb
              .selectFrom("transcript_events")
              .select((inner) => inner.fn.max<number>("seq").as("max_seq"))
              .whereRef("session_id", "=", "session_nodes.current_session_id"),
          )
          .as("transcript_max_seq"),
      ]),
  );
  const participantQuery = windowQuery.$if(
    (options?.includeWindowFacts === true || options?.includeRowTranscriptProjection === true) &&
      options.projectParticipants !== false &&
      projection !== "delivery",
    (builder) =>
      builder.select((outer) =>
        tableExists(database.db, "session_participants")
          ? outer
              .selectFrom("session_participants")
              .select((inner) =>
                jsonOrderedArray(
                  database.db,
                  jsonArrayValue(database.db, [
                    inner.ref("identity_namespace"),
                    inner.ref("actor_id"),
                  ]),
                  [
                    inner.ref("first_prompted_at"),
                    inner.ref("actor_id"),
                    inner.ref("identity_namespace"),
                  ],
                ).as("identities"),
              )
              .whereRef("session_participants.session_key", "=", "session_nodes.session_key")
              .$asScalar()
              .as("participant_identities_json")
          : outer.val("[]").as("participant_identities_json"),
      ),
  );
  const transcriptQuery = participantQuery.$if(
    options?.includeRowTranscriptProjection === true,
    (builder) =>
      builder
        .leftJoin(
          "session_windows as row_transcript_window",
          "row_transcript_window.session_id",
          "session_nodes.current_session_id",
        )
        .leftJoin(
          "session_transcript_index_state as row_transcript_index",
          "row_transcript_index.session_id",
          "session_nodes.current_session_id",
        )
        .select([
          "row_transcript_window.row_transcript_json",
          "row_transcript_window.row_transcript_updated_at",
          "row_transcript_window.transcript_updated_at as row_transcript_source_updated_at",
          "row_transcript_index.indexed_seq as row_transcript_indexed_seq",
        ])
        .select((eb) =>
          eb
            .case()
            .when(
              eb.and([
                eb("row_transcript_window.row_transcript_json", "is not", null),
                eb(
                  "row_transcript_window.row_transcript_updated_at",
                  "=",
                  eb.ref("row_transcript_window.transcript_updated_at"),
                ),
              ]),
            )
            .then(eb.lit(true))
            .else(
              eb.or([
                eb.exists(
                  eb
                    .selectFrom("transcript_events")
                    .select("seq")
                    .whereRef("session_id", "=", "session_nodes.current_session_id")
                    .where(
                      "navigation_type",
                      isPostgresSqlConnection(database.db) ? "is distinct from" : "is not",
                      "session",
                    ),
                ),
                eb.exists(
                  eb
                    .selectFrom("session_transcript_cold_archives")
                    .select("session_id")
                    .whereRef("session_id", "=", "session_nodes.current_session_id"),
                ),
              ]),
            )
            .end()
            .as("row_transcript_present"),
        ),
  );
  const eb = expressionBuilder<OpenClawAgentKyselyDatabase, "session_nodes">();
  const boardQuery = options?.includeBoardPresence
    ? transcriptQuery.select(
        (tableExists(database.db, "board_widgets")
          ? eb.exists(
              eb
                .selectFrom("board_tabs")
                .select("session_key")
                .whereRef("board_tabs.session_key", "=", "session_nodes.session_key"),
            )
          : eb.lit(0)
        ).as("board_present"),
      )
    : transcriptQuery;
  const query = options?.includeMembership
    ? boardQuery.select((outer) => [
        tableExists(database.db, "session_members")
          ? outer
              .selectFrom("session_members")
              .select((builder) =>
                jsonOrderedArray(
                  database.db,
                  jsonArrayValue(database.db, [builder.ref("identity_id"), builder.ref("access")]),
                  [builder.ref("identity_id")],
                  "not-null",
                ).as("levels"),
              )
              .whereRef("session_members.session_key", "=", "session_nodes.session_key")
              .where("access", "is not", null)
              .$asScalar()
              .as("member_access_json")
          : outer.val("[]").as("member_access_json"),
        tableExists(database.db, "session_members")
          ? outer
              .selectFrom("session_members")
              .select((builder) =>
                jsonOrderedArray(
                  database.db,
                  builder.ref("identity_id"),
                  [builder.ref("identity_id")],
                  "not-null",
                ).as("ids"),
              )
              .whereRef("session_members.session_key", "=", "session_nodes.session_key")
              .$asScalar()
              .as("member_ids_json")
          : outer.val("[]").as("member_ids_json"),
      ])
    : boardQuery;
  const rows = executeSqliteQuerySync(
    database.db,
    (typeof selection === "string"
      ? query.where("session_nodes.session_key", "=", selection)
      : query.where("session_nodes.session_key", "in", sqliteStringSet(selection))
    ).orderBy("session_nodes.session_key", "asc"),
  ).rows;
  if (options?.includeMembership) {
    const membershipRows: ReadableSessionEntryRow[] = rows;
    for (const row of membershipRows) {
      if (row.member_access_json) {
        row.member_access_json = JSON.stringify(
          Object.fromEntries(JSON.parse(row.member_access_json)),
        );
      }
    }
  }
  return options?.includeWindowFacts
    ? rows.map((row) => {
        const window = takeSessionEntryWindowFacts(row);
        const { transcript_generation, transcript_max_seq, ...entryRow } = row;
        return {
          ...entryRow,
          window,
          transcriptWatermark: {
            sessionId: row.current_session_id,
            generation: transcript_generation ?? null,
            maxSeq: transcript_max_seq ?? null,
          },
        };
      })
    : rows;
}
