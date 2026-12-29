import { sql, type InferResult } from "kysely";
import { engineIndexHint } from "../../infra/database-engine/index-hint.js";
import {
  createSqliteQueryCache,
  getNodeSqliteKysely,
  prepareSqliteQueryIterator,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { readSqliteTextEncoding } from "../../infra/sqlite-schema-admission.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { SESSION_ID_TRIM_CHARACTERS } from "./session-accessor.sqlite-entry-read.js";

export const readSessionMaintenanceAgeQueries = createSqliteQueryCache((database) => {
  const postgres = isPostgresSqlConnection(database);
  const positionName = postgres ? "strpos" : "instr";
  const position =
    /* kysely-allow-raw: Closed engine choice of equivalent substring-position functions. */ sql.raw(
      positionName,
    );
  const db =
    getNodeSqliteKysely<Pick<DB, "session_nodes" | "session_canonical_validation_pending">>(
      database,
    );
  const projection = db
    .selectFrom("session_nodes")
    .select(["session_key", "updated_at", "archived_at"])
    .select((eb) => [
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
  const bound = (suffix: string) =>
    /* kysely-allow-raw: append a range bound for the namespace or a leading whitespace character. */
    sql<string>`substr(first_key, 1, 6 + ${position}(substr(first_key, 7), ':')) || ${suffix}`;
  const namespaceRows = (name: "dashboard" | "cron") =>
    namespaces
      .where((eb) => {
        const range = (start: string, end: string) =>
          eb.and([
            eb("age_rows.session_key", ">=", bound(start)),
            eb("age_rows.session_key", "<", bound(end)),
          ]);
        const exact = range(name + ":", name + ";");
        return name === "cron"
          ? eb.or([exact, range("\t", "!"), range("\u00a0", "\uff00")])
          : exact;
      })
      .where("archived_at", "is", null)
      .selectAll("age_rows");
  const dashboards = namespaceRows("dashboard");
  const uncertified = db
    .selectFrom("session_canonical_validation_pending as pending")
    .crossJoin(projection.as("age_rows"))
    .whereRef("pending.session_key", "=", "age_rows.session_key")
    .where("archived_at", "is", null)
    .selectAll("age_rows");
  type AgeRow = Pick<ActivityRow, "session_key" | "updated_at">;
  const pageSize = 64;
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

  const cronPage = (canonical: boolean) =>
    prepareSqliteQueryIterator<ActivityRow | undefined, ActivityRow>(database, (parameter) => {
      const source = canonical ? namespaceRows("cron").unionAll(uncertified) : projection;
      const query = db
        .selectFrom(source.as("cron_rows"))
        .selectAll()
        .where("archived_at", "is", null)
        .where((eb) => {
          const whitespace = eb.val(SESSION_ID_TRIM_CHARACTERS);
          const key = eb.fn<string>("lower", [
            eb.fn<string>(postgres ? "btrim" : "trim", ["session_key", whitespace]),
          ]);
          const rest =
            /* kysely-allow-raw: skip agent:<id>: without trimming the run prefix. */
            sql<string>`substr(${key}, 7 + ${position}(substr(${key}, 7), ':'))`;
          const jobAndScope = eb.fn<string>("substr", [rest, eb.val(6)]);
          const separator = eb.fn<number>(positionName, [jobAndScope, eb.val(":")]);
          const suffix = eb.fn<string>("substr", [jobAndScope, separator]);
          return eb.and([
            eb(eb.fn<string>("ltrim", [rest, whitespace]), "like", "cron:%"),
            eb.not(
              eb.and([
                eb(rest, "like", "cron:%"),
                eb(separator, ">", 1),
                eb(suffix, "like", ":run:_%"),
                eb(suffix, "not like", ":run::%"),
              ]),
            ),
          ]);
        });
      return postgres
        ? query
            .where(
              "session_key",
              ">",
              parameter((previous) => previous?.session_key ?? ""),
            )
            .orderBy("session_key")
            .limit(pageSize)
        : query;
    });
  const legacyCrons = cronPage(false);
  const crons =
    postgres || readSqliteTextEncoding(database) === "UTF-8" ? cronPage(true) : legacyCrons;

  function* pages<Row>(read: (previous?: Row) => IterableIterator<Row>) {
    let previous: Row | undefined;
    while (true) {
      let count = 0;
      for (const row of read(previous)) {
        previous = row;
        count++;
        yield row;
      }
      if (!postgres || count < pageSize) {
        return;
      }
    }
  }

  return {
    after: (minimum: number) => pages<AgeRow>((previous) => after({ minimum, previous })),
    crons: (canonical: boolean) => pages(canonical ? crons : legacyCrons),
    activity: prepareSqliteQueryIterator(database, () => ordered.selectAll("age_rows")),
    activityBefore: prepareSqliteQueryIterator<number, ActivityRow>(database, (parameter) =>
      ordered.selectAll("age_rows").where(
        "updated_at",
        "<",
        parameter((maximum) => maximum),
      ),
    ),
    dashboards: prepareSqliteQueryIterator(database, () => dashboards.unionAll(uncertified)),
    dashboardsBefore: prepareSqliteQueryIterator<number, ActivityRow>(database, (parameter) => {
      const maximum = parameter((value) => value);
      return dashboards
        .where("age_rows.updated_at", "<", maximum)
        .unionAll(uncertified.where("age_rows.updated_at", "<", maximum));
    }),
  };
});
