import type { SkillLibrarySelection } from "../../../packages/gateway-protocol/src/schema/skill-library.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB as StateDatabase } from "../../state/openclaw-state-db.generated.js";

type RevisionSelection = Pick<SkillLibrarySelection, "skillId" | "revision">;
export type SkillLibraryReadOnlyOperations = {
  "skills.library.descriptions": {
    input: readonly RevisionSelection[];
    output: Array<{ description: string; slug?: string } | undefined> | undefined;
  };
  "skills.library.manifests": {
    input: readonly RevisionSelection[];
    output: Array<{ files_json: string } | undefined> | undefined;
  };
};

function revisionBatchQuery(db: EngineConnection, selections: readonly RevisionSelection[]) {
  return getNodeSqliteKysely<
    Pick<StateDatabase, "skill_library_revisions" | "skill_library_entries">
  >(db)
    .selectFrom("skill_library_revisions")
    .where((eb) =>
      eb.or(
        selections.map((pin) =>
          eb.and([
            eb("skill_library_revisions.skill_id", "=", pin.skillId),
            eb("skill_library_revisions.revision", "=", pin.revision),
          ]),
        ),
      ),
    );
}

function orderRevisionRows<Row extends { skill_id: string; revision: string }>(
  selections: readonly RevisionSelection[],
  rows: readonly Row[],
): Array<Omit<Row, "skill_id" | "revision"> | undefined> {
  const metadata = new Map(
    rows.map(({ skill_id, revision, ...value }) => [JSON.stringify([skill_id, revision]), value]),
  );
  return selections.map((pin) => metadata.get(JSON.stringify([pin.skillId, pin.revision])));
}

export function selectSkillLibraryRevisionMetadataBatch(
  db: EngineConnection,
  selections: readonly RevisionSelection[],
) {
  const rows = executeSqliteQuerySync(
    db,
    revisionBatchQuery(db, selections)
      .leftJoin("skill_library_entries", (join) =>
        join
          .onRef("skill_library_entries.skill_id", "=", "skill_library_revisions.skill_id")
          .on("skill_library_entries.removed", "=", 0),
      )
      .select([
        "skill_library_revisions.skill_id",
        "skill_library_revisions.revision",
        "skill_library_revisions.description",
        "skill_library_entries.slug as slug",
      ]),
  ).rows.map((row) => Object.assign({}, row, { slug: row.slug ?? undefined }));
  return orderRevisionRows(selections, rows);
}

export function selectSkillLibraryRevisionManifestsBatch(
  db: EngineConnection,
  selections: readonly RevisionSelection[],
) {
  const rows = executeSqliteQuerySync(
    db,
    revisionBatchQuery(db, selections).select(["skill_id", "revision", "files_json"]),
  ).rows;
  return orderRevisionRows(selections, rows);
}
