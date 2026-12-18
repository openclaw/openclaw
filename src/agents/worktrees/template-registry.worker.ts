import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { Selectable } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { retryBusyWorkerBegin } from "../../infra/sqlite-worker-admission-retry.js";
import { requestSqliteWorkerOperationAdmission } from "../../infra/sqlite-worker-operation-admission.js";
import { currentSqliteWorkerOperationAdmission } from "../../infra/sqlite-worker-operation-settlement.js";
import {
  parseStateLeaseProcessOwner,
  readStateLeaseProcessOwnerStatus,
  type StateLeaseProcessOwner,
} from "../../infra/state-lease-process-owner.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "../../state/openclaw-state-feature-schema-ensure.js";
import type {
  WorkerOperationContext,
  WorkerOperationHandlers,
  WorkerOperations,
} from "../../state/worker-operation-registry.js";
import { assertSandboxStateOwnerPathCurrent } from "../sandbox/state-owner-path.js";
import { assertWorkspaceFilesystemEvidence } from "../workspace-state-guard.js";
import { retainedWorktreeTemplateKey, type WorktreeTemplateRecord } from "./template-registry.js";
import type { WorktreeWorkerAuthority } from "./types.js";

type TemplateFilesystemAuthority = Pick<
  WorktreeWorkerAuthority,
  "workspaceEvidence" | "stateOwnerPath"
>;

function assertTemplateFilesystem(input: TemplateFilesystemAuthority | undefined): void {
  for (const evidence of input?.workspaceEvidence ?? []) {
    assertWorkspaceFilesystemEvidence(evidence);
  }
  if (input?.stateOwnerPath) {
    assertSandboxStateOwnerPathCurrent(input.stateOwnerPath);
  }
}

type TemplateDatabase = Pick<DB, "worktree_templates" | "state_leases">;
const TEMPLATE_READER_SCOPE = "core:managed-worktrees:template-readers";
const kyselyFor = (db: EngineConnection) => getNodeSqliteKysely<TemplateDatabase>(db);
const ensureTemplateSchema = createOpenClawStateSchemaEnsurer({
  table: "worktree_templates",
  operationLabel: "agents.worktrees.templates.schema.ensure",
});

function rowToRecord(
  row: Selectable<TemplateDatabase["worktree_templates"]>,
): WorktreeTemplateRecord {
  if (row.status !== "preparing" && row.status !== "ready") {
    throw new Error(`Invalid worktree template status: ${row.status}`);
  }
  return {
    cacheKey: row.cache_key,
    id: row.id,
    repoRoot: row.repo_root,
    commonDir: row.common_dir,
    worktreeRoot: row.worktree_root,
    path: row.path,
    backend: row.backend,
    sourceCommit: row.source_commit,
    contentKey: row.content_key,
    status: row.status,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

function openTemplateDatabase(context: WorkerOperationContext) {
  const options = { ...context.stateOptions(), database: context.open() };
  ensureTemplateSchema(options);
  return options;
}

function worktreeTemplateMutation<Input, Output>(
  operationLabel: string,
  mutate: (db: EngineConnection, input: Input) => Output,
) {
  return (input: Input & TemplateFilesystemAuthority, context: WorkerOperationContext): Output => {
    const owner = currentSqliteWorkerOperationAdmission.getStore()?.owner;
    if (!owner) {
      throw new Error("Template mutation requires its native operation");
    }
    const previous = owner.assertPhysicalSourceCurrent;
    owner.assertPhysicalSourceCurrent = () => {
      previous?.();
      assertTemplateFilesystem(input);
    };
    try {
      assertTemplateFilesystem(input);
      const options = openTemplateDatabase(context);
      return retryBusyWorkerBegin(
        options.database,
        ({ db }) => {
          requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
          const result = mutate(db, input);
          requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
          return result;
        },
        (operation, busyTimeoutMs) =>
          runOpenClawStateWriteTransaction(operation, options, { operationLabel, busyTimeoutMs }),
      );
    } finally {
      owner.assertPhysicalSourceCurrent = previous;
    }
  };
}

function hasTemplateReaders(db: EngineConnection, id: string): boolean {
  const k = kyselyFor(db);
  const rows = executeSqliteQuerySync(
    db,
    k
      .selectFrom("state_leases")
      .select(["lease_key", "owner", "payload_json"])
      .where("scope", "=", TEMPLATE_READER_SCOPE),
  ).rows;
  let retained = false;
  for (const row of rows) {
    const payload = safeParseJsonRecord(row.payload_json ?? "");
    if (typeof payload?.template !== "string") {
      throw new Error("Worktree template reader is unreadable; template retained");
    }
    const owner = parseStateLeaseProcessOwner(row.payload_json);
    if (readStateLeaseProcessOwnerStatus(owner) === "dead") {
      executeSqliteQuerySync(
        db,
        k
          .deleteFrom("state_leases")
          .where("scope", "=", TEMPLATE_READER_SCOPE)
          .where("lease_key", "=", row.lease_key)
          .where("owner", "=", row.owner),
      );
    } else if (payload.template === id) {
      retained = true;
    }
  }
  return retained;
}

export const worktreeTemplateReadOperations = {
  "worktrees.templates.read": (
    input: { cacheKey: string; contentKey?: string } & TemplateFilesystemAuthority,
    db,
  ) => {
    assertTemplateFilesystem(input);
    const { cacheKey, contentKey } = input;
    const row = tableExists(db, "worktree_templates")
      ? executeSqliteQuerySync(
          db,
          kyselyFor(db)
            .selectFrom("worktree_templates")
            .selectAll()
            .where(
              "cache_key",
              "in",
              contentKey === undefined
                ? [cacheKey]
                : [cacheKey, retainedWorktreeTemplateKey(cacheKey, contentKey)],
            )
            .orderBy((eb) =>
              eb
                .case()
                .when("content_key", "=", contentKey ?? "")
                .then(0)
                .else(1)
                .end(),
            )
            .limit(1),
        ).rows[0]
      : undefined;
    return {
      type: "worktrees.templates.read" as const,
      record: row ? rowToRecord(row) : undefined,
    };
  },
  "worktrees.templates.has": (input: TemplateFilesystemAuthority | undefined, db) => {
    assertTemplateFilesystem(input);
    return {
      type: "worktrees.templates.has" as const,
      has:
        tableExists(db, "worktree_templates") &&
        executeSqliteQuerySync(
          db,
          kyselyFor(db).selectFrom("worktree_templates").select("cache_key").limit(1),
        ).rows.length > 0,
    };
  },
  "worktrees.templates.list": (input: TemplateFilesystemAuthority | undefined, db) => {
    assertTemplateFilesystem(input);
    return {
      type: "worktrees.templates.list" as const,
      records: tableExists(db, "worktree_templates")
        ? executeSqliteQuerySync(
            db,
            kyselyFor(db)
              .selectFrom("worktree_templates")
              .selectAll()
              .orderBy("last_used_at", "asc")
              .orderBy("created_at", "asc")
              .orderBy("id", "asc"),
          ).rows.map(rowToRecord)
        : [],
    };
  },
} satisfies WorkerOperationHandlers<EngineConnection>;

export const worktreeTemplateOperations = {
  "worktrees.templates.reserve": worktreeTemplateMutation(
    "worktrees.templates.reserve",
    (db, record: WorktreeTemplateRecord & { status: "preparing" }) => {
      executeSqliteQuerySync(
        db,
        kyselyFor(db).insertInto("worktree_templates").values({
          cache_key: record.cacheKey,
          id: record.id,
          repo_root: record.repoRoot,
          common_dir: record.commonDir,
          worktree_root: record.worktreeRoot,
          path: record.path,
          backend: record.backend,
          source_commit: record.sourceCommit,
          content_key: record.contentKey,
          status: record.status,
          created_at: record.createdAt,
          last_used_at: record.lastUsedAt,
        }),
      );
    },
  ),
  "worktrees.templates.ready": worktreeTemplateMutation(
    "worktrees.templates.ready",
    (
      db,
      {
        id,
        now,
        publication,
        advance,
      }: {
        id: string;
        now: number;
        publication?: { cacheKey: string; previousId?: string; retainedCacheKey?: string };
        advance?: Pick<WorktreeTemplateRecord, "sourceCommit" | "contentKey">;
      },
    ) => {
      const k = kyselyFor(db);
      const updated =
        executeSqliteQuerySync(
          db,
          k
            .updateTable("worktree_templates")
            .set({
              status: "ready",
              last_used_at: now,
              ...(advance && {
                source_commit: advance.sourceCommit,
                content_key: advance.contentKey,
              }),
            })
            .where("id", "=", id),
        ).numAffectedRows === 1n;
      if (updated && publication) {
        if (publication.previousId) {
          executeSqliteQuerySync(
            db,
            k
              .updateTable("worktree_templates")
              .set({
                cache_key: publication.retainedCacheKey ?? `retired:${publication.previousId}`,
                status: publication.retainedCacheKey ? "ready" : "preparing",
              })
              .where("id", "=", publication.previousId),
          );
        }
        executeSqliteQuerySync(
          db,
          k
            .updateTable("worktree_templates")
            .set({ cache_key: publication.cacheKey })
            .where("id", "=", id),
        );
      }
      return updated;
    },
  ),
  "worktrees.templates.delete": worktreeTemplateMutation(
    "worktrees.templates.delete",
    (db, { id }: { id: string }) =>
      executeSqliteQuerySync(
        db,
        kyselyFor(db).deleteFrom("worktree_templates").where("id", "=", id),
      ).numAffectedRows === 1n,
  ),
  "worktrees.templates.retainReader": worktreeTemplateMutation(
    "worktrees.templates.retainReader",
    (
      db,
      input: {
        key: string;
        owner: StateLeaseProcessOwner;
      } & (
        | { id: string; unpublish?: true }
        | {
            selection: Pick<WorktreeTemplateRecord, "cacheKey" | "contentKey" | "backend"> & {
              now?: number;
              validatedId?: string;
            };
          }
      ),
    ) => {
      const k = kyselyFor(db);
      const row = executeSqliteQuerySync(
        db,
        "id" in input
          ? k.selectFrom("worktree_templates").selectAll().where("id", "=", input.id)
          : k
              .selectFrom("worktree_templates")
              .selectAll()
              .where("cache_key", "in", [
                input.selection.cacheKey,
                retainedWorktreeTemplateKey(input.selection.cacheKey, input.selection.contentKey),
              ])
              .where("content_key", "=", input.selection.contentKey)
              .where("backend", "=", input.selection.backend)
              .where("status", "=", "ready"),
      ).rows[0];
      if (!row) {
        return undefined;
      }
      const unpublish = "id" in input && input.unpublish;
      if (
        "selection" in input &&
        input.selection.validatedId !== row.id &&
        !hasTemplateReaders(db, row.id)
      ) {
        return undefined;
      }
      if (unpublish && hasTemplateReaders(db, row.id)) {
        return undefined;
      }
      if (unpublish) {
        executeSqliteQuerySync(
          db,
          k
            .updateTable("worktree_templates")
            .set({
              status: "preparing",
            })
            .where("id", "=", row.id),
        );
      }
      if (
        "selection" in input &&
        input.selection.now !== undefined &&
        input.selection.now > row.last_used_at
      ) {
        row.last_used_at = input.selection.now;
        executeSqliteQuerySync(
          db,
          k
            .updateTable("worktree_templates")
            .set({ last_used_at: row.last_used_at })
            .where("id", "=", row.id),
        );
      }
      const now = Date.now();
      executeSqliteQuerySync(
        db,
        kyselyFor(db)
          .insertInto("state_leases")
          .values({
            scope: TEMPLATE_READER_SCOPE,
            lease_key: input.key,
            owner: input.key,
            expires_at: null,
            heartbeat_at: null,
            payload_json: JSON.stringify({ owner: input.owner, template: row.id }),
            created_at: now,
            updated_at: now,
          }),
      );
      return rowToRecord(row);
    },
  ),
  "worktrees.templates.releaseReader": worktreeTemplateMutation(
    "worktrees.templates.releaseReader",
    (db, { key }: { key: string }) => {
      executeSqliteQuerySync(
        db,
        kyselyFor(db)
          .deleteFrom("state_leases")
          .where("scope", "=", TEMPLATE_READER_SCOPE)
          .where("lease_key", "=", key)
          .where("owner", "=", key),
      );
    },
  ),
  "worktrees.templates.hasReaders": worktreeTemplateMutation(
    "worktrees.templates.hasReaders",
    (db, { id }: { id: string }) => hasTemplateReaders(db, id),
  ),
} satisfies WorkerOperationHandlers;

export type WorktreeTemplateWorkerOperations = WorkerOperations<typeof worktreeTemplateOperations>;
