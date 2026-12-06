import type { Selectable } from "kysely";
import { slugifyWorktreeTitle } from "../agents/worktrees/name.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import { createOpenClawStateSchemaEnsurer } from "../state/openclaw-state-feature-schema-ensure.js";
import type { WorkerOperationHandlers } from "../state/worker-operation-registry.js";
import type {
  ProjectRegistryIdentity,
  ProjectRegistryInsert,
  ProjectRegistryRecord,
} from "./project-registry.types.js";

type ProjectsDatabase = Pick<OpenClawStateKyselyDatabase, "projects">;
type ProjectRow = Selectable<ProjectsDatabase["projects"]>;

const PROJECT_ID_MAX_LENGTH = 64;

export const ensureProjectRegistrySchema = createOpenClawStateSchemaEnsurer({
  table: "projects",
  operationLabel: "projects.registry.schema.ensure",
});

function rowToProject(row: ProjectRow): ProjectRegistryRecord {
  return {
    id: row.id,
    displayName: row.display_name,
    repoRoot: row.repo_root,
    ...(row.origin_url ? { originUrl: row.origin_url } : {}),
    // SAFETY: The canonical projects.source CHECK permits these two stored values.
    source: row.source as "registered" | "cloned",
  };
}

export function insertProjectRegistryInDatabase(
  database: EngineConnection,
  input: ProjectRegistryInsert,
): ProjectRegistryRecord {
  const db = getNodeSqliteKysely<ProjectsDatabase>(database);
  const sameRoot = executeSqliteQueryTakeFirstSync(
    database,
    db.selectFrom("projects").selectAll().where("repo_root", "=", input.repoRoot),
  );
  if (sameRoot) {
    return rowToProject(sameRoot);
  }
  if (input.source === "cloned" && input.originUrl && input.reuseOrigin !== false) {
    const duplicate = executeSqliteQueryTakeFirstSync(
      database,
      db.selectFrom("projects").selectAll().where("origin_url", "=", input.originUrl),
    );
    if (duplicate) {
      return rowToProject(duplicate);
    }
  }
  const existing = new Set(
    executeSqliteQuerySync(database, db.selectFrom("projects").select("id")).rows.map(
      (row) => row.id,
    ),
  );
  const baseId = slugifyWorktreeTitle(input.displayName) ?? "project";
  let id = baseId;
  for (let suffixNumber = 2; existing.has(id); suffixNumber++) {
    const suffix = `-${suffixNumber}`;
    id = `${baseId.slice(0, PROJECT_ID_MAX_LENGTH - suffix.length).replace(/-+$/u, "")}${suffix}`;
  }
  const now = Date.now();
  const row = {
    id,
    display_name: input.displayName,
    repo_root: input.repoRoot,
    origin_url: input.originUrl ?? null,
    source: input.source,
    created_at_ms: now,
    updated_at_ms: now,
  };
  executeSqliteQuerySync(database, db.insertInto("projects").values(row));
  return rowToProject(row);
}

export const projectRegistryReadOperations = {
  "projects.list": (_input: undefined, database) => ({
    type: "projects.list" as const,
    projects: tableExists(database, "projects")
      ? executeSqliteQuerySync(
          database,
          getNodeSqliteKysely<ProjectsDatabase>(database).selectFrom("projects").selectAll(),
        ).rows.map(rowToProject)
      : [],
  }),
} satisfies WorkerOperationHandlers<EngineConnection>;

export function resolveProjectRegistryInDatabase(
  database: EngineConnection,
  id: string,
): ProjectRegistryRecord | undefined {
  const db = getNodeSqliteKysely<ProjectsDatabase>(database);
  const row = executeSqliteQueryTakeFirstSync(
    database,
    db.selectFrom("projects").selectAll().where("id", "=", id),
  );
  return row ? rowToProject(row) : undefined;
}

export function resolveRecordedProjectByRootInDatabase(
  database: EngineConnection,
  repoRoot: string,
  source?: ProjectRegistryInsert["source"],
): ProjectRegistryRecord | undefined {
  const db = getNodeSqliteKysely<ProjectsDatabase>(database);
  const query = db.selectFrom("projects").selectAll().where("repo_root", "=", repoRoot).limit(1);
  const row = executeSqliteQueryTakeFirstSync(
    database,
    source ? query.where("source", "=", source) : query,
  );
  return row ? rowToProject(row) : undefined;
}

function readMatchingProjectRow(
  database: EngineConnection,
  project: ProjectRegistryIdentity,
): ProjectRow | undefined {
  const db = getNodeSqliteKysely<ProjectsDatabase>(database);
  const row = executeSqliteQueryTakeFirstSync(
    database,
    db.selectFrom("projects").selectAll().where("id", "=", project.id),
  );
  return row &&
    row.id === project.id &&
    row.repo_root === project.repoRoot &&
    row.source === project.source &&
    (row.origin_url ?? undefined) === project.originUrl
    ? row
    : undefined;
}

export function resolveProjectCloneRefreshOwnerInDatabase(
  database: EngineConnection,
  project: ProjectRegistryIdentity,
): ProjectRegistryRecord | undefined {
  const current = readMatchingProjectRow(database, project);
  return current?.source === "cloned" ? rowToProject(current) : undefined;
}

export function removeProjectRegistryInDatabase(
  database: EngineConnection,
  project: ProjectRegistryIdentity,
): boolean {
  if (!readMatchingProjectRow(database, project)) {
    return false;
  }
  const db = getNodeSqliteKysely<ProjectsDatabase>(database);
  return (
    executeSqliteQuerySync(database, db.deleteFrom("projects").where("id", "=", project.id))
      .numAffectedRows === 1n
  );
}

export function renameProjectRegistryInDatabase(
  database: EngineConnection,
  project: ProjectRegistryIdentity & { displayName: string },
): ProjectRegistryRecord | undefined {
  const current = readMatchingProjectRow(database, project);
  if (!current) {
    return undefined;
  }
  const renamed = { ...current, display_name: project.displayName, updated_at_ms: Date.now() };
  executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<ProjectsDatabase>(database)
      .updateTable("projects")
      .set({ display_name: renamed.display_name, updated_at_ms: renamed.updated_at_ms })
      .where("id", "=", project.id),
  );
  return rowToProject(renamed);
}

export function removeProjectCheckoutReferenceInDatabase(
  database: EngineConnection,
  project: Pick<ProjectRegistryIdentity, "id" | "repoRoot">,
): "missing" | "changed" | "remaining" | "final" {
  const db = getNodeSqliteKysely<ProjectsDatabase>(database);
  const current = executeSqliteQueryTakeFirstSync(
    database,
    db.selectFrom("projects").selectAll().where("id", "=", project.id),
  );
  if (!current) {
    return "missing";
  }
  if (current.source !== "cloned" || current.repo_root !== project.repoRoot) {
    return "changed";
  }
  executeSqliteQuerySync(database, db.deleteFrom("projects").where("id", "=", project.id));
  const sibling = executeSqliteQueryTakeFirstSync(
    database,
    db
      .selectFrom("projects")
      .selectAll()
      .where("repo_root", "=", project.repoRoot)
      .orderBy("id", "asc"),
  );
  if (!sibling) {
    return "final";
  }
  if (sibling.source === "registered") {
    executeSqliteQuerySync(
      database,
      db
        .updateTable("projects")
        .set({
          source: "cloned",
          origin_url: sibling.origin_url ?? current.origin_url,
          updated_at_ms: Date.now(),
        })
        .where("id", "=", sibling.id),
    );
  }
  return "remaining";
}
