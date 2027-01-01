import { sql, type InferResult } from "kysely";
import { engineIndexHint } from "../../infra/database-engine/index-hint.js";
import {
  createSqliteQueryCache,
  getNodeSqliteKysely,
  prepareSqliteQueryIterator,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";

export const readSessionMaintenanceAgeQueries = createSqliteQueryCache((database) => {
  const postgres = isPostgresSqlConnection(database);
  const position =
    /* kysely-allow-raw: Closed engine choice of equivalent substring-position functions. */ sql.raw(
      postgres ? "strpos" : "instr",
    );
  const db =
    getNodeSqliteKysely<Pick<DB, "session_nodes" | "session_canonical_validation_pending">>(
      database,
    );
  const projection = db
    .selectFrom("session_nodes")
    .select((eb) => [
      "session_key",
      "updated_at",
      "archived_at",
      eb.cast<number | null>("last_activity_at", "double precision").as("last_activity_at"),
      eb.cast<number | null>("last_interaction_at", "double precision").as("last_interaction_at"),
      eb.cast<number | null>("session_started_at", "double precision").as("session_started_at"),
    ]);
  type ActivityRow = InferResult<typeof projection>[number];
  const ordered = db
    .selectFrom(
      projection
        .modifyEnd(engineIndexHint(database, "idx_agent_session_nodes_updated_at"))
        .as("age_rows"),
    )
    .where("archived_at", "is", null)
    .orderBy("updated_at", "asc")
    .orderBy("session_key", "desc");

  const namespaces = db
    .withRecursive("age_namespaces", (query) =>
      query
        .selectFrom("session_nodes")
        .select((eb) => eb.fn.min<string | null>("session_key").as("first_key"))
        .where("session_key", ">=", "agent:")
        .where("session_key", "<", "agent;")
        .unionAll(
          query
            .selectFrom("age_namespaces")
            .select((eb) =>
              eb
                .selectFrom("session_nodes")
                .select((inner) => inner.fn.min<string | null>("session_key").as("first_key"))
                .where(
                  "session_key",
                  ">",
                  /* kysely-allow-raw: skip a complete namespace or only the malformed key, preserving later indexed ranges. */
                  sql<string>`CASE
                    WHEN ${position}(substr(${eb.ref("age_namespaces.first_key")}, 7), ':') > 0
                    THEN substr(${eb.ref("age_namespaces.first_key")}, 1, 5 + ${position}(substr(${eb.ref("age_namespaces.first_key")}, 7), ':')) || ';'
                    ELSE ${eb.ref("age_namespaces.first_key")}
                  END`,
                )
                .where("session_key", "<", "agent;")
                .as("first_key"),
            )
            .where("first_key", "is not", null),
        ),
    )
    .selectFrom("age_namespaces")
    .crossJoin(projection.as("age_rows"));
  const namespaceRows = (kind: "dashboard" | "cron") =>
    namespaces
      .where((eb) => {
        const bound = (suffix: string) =>
          /* kysely-allow-raw: indexed bound relative to the current agent prefix. */
          sql<string>`substr(first_key, 1, 6 + ${position}(substr(first_key, 7), ':')) || ${suffix}`;
        const range = (start: string, end: string) =>
          eb.and([
            eb("age_rows.session_key", ">=", bound(start)),
            eb("age_rows.session_key", "<", bound(end)),
          ]);
        const direct = range(kind + ":", kind + ";");
        if (kind !== "cron") {
          return direct;
        }
        const asciiWhitespace = range("\t", "!");
        const nonAsciiWhitespace = range("\u00a0", "\uffff");
        return eb.or([direct, asciiWhitespace, nonAsciiWhitespace]);
      })
      .$if(kind === "cron", (query) =>
        query
          .where("age_rows.session_key", "like", "%cron:%")
          .where((eb) =>
            eb.or([
              eb("age_rows.session_key", "not like", "agent:%:cron:_%:run:_%"),
              eb("age_rows.session_key", "like", "agent:%:%cron:%:%:%:%"),
            ]),
          )
          .where(
            "age_rows.session_key",
            "not in",
            db.selectFrom("session_canonical_validation_pending").select("session_key"),
          ),
      )
      .where("archived_at", "is", null)
      .selectAll("age_rows");
  const uncertified = db
    .selectFrom("session_canonical_validation_pending as pending")
    .crossJoin(projection.as("age_rows"))
    .whereRef("pending.session_key", "=", "age_rows.session_key")
    .where("archived_at", "is", null)
    .selectAll("age_rows");
  const pageSize = 64;
  function* readPages<Row>(read: (previous: Row | undefined) => IterableIterator<Row>) {
    let previous: Row | undefined;
    while (true) {
      let count = 0;
      for (const row of read(previous)) {
        previous = row;
        count++;
        yield row;
      }
      if (count < pageSize) {
        return;
      }
    }
  }

  function activityQueries(kind: "dashboard" | "cron") {
    const rows = namespaceRows(kind);
    if (postgres && kind === "cron") {
      const cron = db.selectFrom(rows.unionAll(uncertified).as("cron_rows")).selectAll();
      const prepare = (bounded: boolean) =>
        prepareSqliteQueryIterator<{ maximum?: number; previous?: ActivityRow }, ActivityRow>(
          database,
          (parameter) =>
            cron
              .$if(bounded, (query) =>
                query.where(
                  "updated_at",
                  "<",
                  parameter(({ maximum }) => maximum ?? null),
                ),
              )
              .where(
                "session_key",
                ">",
                parameter(({ previous }) => previous?.session_key ?? ""),
              )
              .orderBy("session_key", "asc")
              .limit(pageSize),
        );
      const all = prepare(false);
      const before = prepare(true);
      return {
        all: () => readPages<ActivityRow>((previous) => all({ previous })),
        before: (maximum: number) =>
          readPages<ActivityRow>((previous) => before({ maximum, previous })),
      };
    }
    return {
      all: prepareSqliteQueryIterator(database, () => rows.unionAll(uncertified)),
      before: prepareSqliteQueryIterator<number, ActivityRow>(database, (parameter) => {
        const maximum = parameter((value) => value);
        return rows
          .where("age_rows.updated_at", "<", maximum)
          .unionAll(uncertified.where("age_rows.updated_at", "<", maximum));
      }),
    };
  }
  type AgeRow = Pick<ActivityRow, "session_key" | "updated_at">;
  const after = prepareSqliteQueryIterator<{ minimum: number; previous?: AgeRow }, AgeRow>(
    database,
    (parameter) => {
      const query = ordered.select(["session_key", "updated_at"]).where(
        "updated_at",
        ">",
        parameter(({ minimum }) => minimum),
      );
      if (!postgres) {
        return query;
      }
      const timestamp = parameter(({ minimum, previous }) => previous?.updated_at ?? minimum);
      return query
        .where("session_key", "!~", "^agent:[^:]+:cron:[^:]+$")
        .where("updated_at", ">=", timestamp)
        .where((eb) =>
          eb.or([
            eb("updated_at", ">", timestamp),
            eb(
              "session_key",
              "<",
              parameter(({ previous }) => previous?.session_key ?? null),
            ),
          ]),
        )
        .limit(pageSize);
    },
  );

  return {
    after: postgres
      ? (minimum: number) => readPages<AgeRow>((previous) => after({ minimum, previous }))
      : (minimum: number) => after({ minimum }),
    activity: prepareSqliteQueryIterator(database, () => ordered.selectAll("age_rows")),
    activityBefore: prepareSqliteQueryIterator<number, ActivityRow>(database, (parameter) =>
      ordered.selectAll("age_rows").where(
        "updated_at",
        "<",
        parameter((maximum) => maximum),
      ),
    ),
    dashboard: activityQueries("dashboard"),
    cron: activityQueries("cron"),
  };
});
