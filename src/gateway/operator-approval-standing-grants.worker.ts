import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { stableStringify } from "@openclaw/normalization-core";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { Expression, Selectable } from "kysely";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import { resolveCronJobGrantDefinitionRevision } from "../cron/store/job-config-codec.js";
import {
  hashCronJobConfig,
  loadedCronStoreFromRows,
  readJobWithSavedLogin,
  resolveCronJobGrantDefinitionGenerationFloor,
} from "../cron/store/row-codec.js";
import { readCronRunReceiptCurrentFactsInDatabase } from "../cron/store/run-receipt-read.js";
import { jsonExtractText, jsonValid } from "../infra/database-engine/json-values.js";
import { trimShellBoundaryWhitespace } from "../infra/exec-control-command-guard.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { runSqliteDeferredTransactionSync } from "../infra/sqlite-transaction.js";
import { ensureStatePostgresFragment } from "../state/openclaw-state-db-engine.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
  type OpenClawStateDatabaseOptions,
} from "../state/openclaw-state-db.js";
import { getOpenClawStateFeatureSchemaSql } from "../state/openclaw-state-feature-schema.js";
import type {
  CronStandingGrantMintSpec,
  CronStandingGrantLookupInput,
  CronStandingGrantRecord,
  ConsumeCronStandingGrantResult,
  CronStandingGrantListing,
  RevokeCronStandingGrantResult,
} from "./operator-approval-standing-grants.types.js";
import { operatorStandingGrantPublication } from "./operator-approval-store.publication.js";

const STANDING_GRANT_TABLE = "operator_approval_standing_grants";
const STANDING_GRANT_GENERATION_TABLE = "operator_approval_standing_grant_generations";

const STANDING_GRANT_SCHEMA_SQL = getOpenClawStateFeatureSchemaSql(STANDING_GRANT_TABLE);

type StandingGrantDatabase = Pick<
  OpenClawStateKyselyDatabase,
  | "operator_approval_standing_grants"
  | "operator_approval_standing_grant_generations"
  | "operator_approvals"
  | "cron_jobs"
>;

function projectCronStandingGrant(
  row: Selectable<StandingGrantDatabase[typeof STANDING_GRANT_TABLE]>,
): CronStandingGrantRecord {
  return {
    grantId: row.grant_id,
    mintedByApprovalId: row.minted_by_approval_id,
    agentId: row.agent_id,
    cronJobId: row.cron_job_id,
    jobConfigRevision: row.job_config_revision,
    operationBinding: row.operation_binding,
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
    lastUsedAtMs: row.last_used_at_ms,
    useCount: row.use_count,
  };
}

const installStandingGrantSchema = createSqliteSchemaEnsurer(() => STANDING_GRANT_SCHEMA_SQL, {
  tables: [STANDING_GRANT_TABLE, STANDING_GRANT_GENERATION_TABLE],
});

function ensureStandingGrantSchema(db: EngineConnection): void {
  if (isPostgresSqlConnection(db)) {
    ensureStatePostgresFragment(db, STANDING_GRANT_TABLE);
    return;
  }
  const ddl = getAdmittedSqliteSchemaFacts(db)?.tableSql.get(STANDING_GRANT_TABLE);
  if (ddl && /\bexpires_at_ms\s+INTEGER\s+NOT\s+NULL\b/iu.test(ddl)) {
    db.exec(`DROP TABLE ${STANDING_GRANT_TABLE};`); // sqlite-allow-raw -- Unshipped-shape repair DDL.
  }
  installStandingGrantSchema(db);
}

function decodeDefinitionGeneration(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function replacedLoginInvocation(binding: string) {
  const saved = safeParseJsonRecord(binding);
  if (!saved?.loginOperation || typeof saved.command !== "string") {
    return undefined;
  }
  const { loginOperation: _, ...invocation } = saved;
  return { ...invocation, command: trimShellBoundaryWhitespace(saved.command) };
}

export function mintCronStandingGrantLocked(
  database: OpenClawStateDatabase,
  params: CronStandingGrantMintSpec & {
    approvalId: string;
    nowMs: number;
    expiresAtMs: number | null;
  },
): void {
  ensureStandingGrantSchema(database.db);
  const stateDb = getNodeSqliteKysely<StandingGrantDatabase>(database.db);
  const expired = executeSqliteQuerySync(
    database.db,
    stateDb
      .deleteFrom(STANDING_GRANT_TABLE)
      .where("expires_at_ms", "is not", null)
      .where("expires_at_ms", "<=", params.nowMs)
      .where((eb) => {
        const invocation = (value: Expression<string>) => {
          const valid = eb.case().when(jsonValid(database.db, value)).then(value).end();
          return {
            login: jsonExtractText(database.db, valid, "loginOperation"),
            command: eb.fn<string | null>(isPostgresSqlConnection(database.db) ? "btrim" : "trim", [
              jsonExtractText(database.db, valid, "command"),
              eb.val(" \t\n"),
            ]),
            cwd: eb.fn.coalesce(jsonExtractText(database.db, valid, "cwd"), eb.val("")),
          };
        };
        const reviewed = invocation(eb.ref("operator_approval_standing_grants.operation_binding"));
        const fallback = eb
          .selectFrom("operator_approval_standing_grants as legacy")
          .select("legacy.grant_id")
          .whereRef("legacy.agent_id", "=", "operator_approval_standing_grants.agent_id")
          .whereRef("legacy.cron_job_id", "=", "operator_approval_standing_grants.cron_job_id")
          .where("legacy.revoked_at_ms", "is", null)
          .where((row) => {
            const legacy = invocation(row.ref("legacy.operation_binding"));
            return row.and([
              row(legacy.login, "is", null),
              row(legacy.command, "=", reviewed.command),
              row(legacy.cwd, "=", reviewed.cwd),
              row.or([
                row("legacy.expires_at_ms", "is", null),
                row("legacy.expires_at_ms", ">", params.nowMs),
              ]),
            ]);
          });
        return eb.or([eb(reviewed.login, "is", null), eb.not(eb.exists(fallback))]);
      })
      .returning("grant_id"),
  );
  operatorStandingGrantPublication.stageDeletions(
    database.db,
    expired.rows.map((row) => row.grant_id),
  );
  const jobRows = executeSqliteQuerySync(
    database.db,
    stateDb.selectFrom("cron_jobs").selectAll().where("job_id", "=", params.cronJobId).limit(2),
  ).rows;
  if (jobRows.length !== 1) {
    return;
  }
  const jobRow = jobRows[0]!;
  const loaded = loadedCronStoreFromRows(jobRows);
  const job = loaded.store.jobs.find((entry) => entry.id === params.cronJobId);
  if (
    !job ||
    job.openClawIdSuspension ||
    resolveCronJobConfigRevision(job) !== params.jobConfigRevision
  ) {
    return;
  }
  const saved = readJobWithSavedLogin(jobRow);
  const grantDefinitionRevision = resolveCronJobGrantDefinitionRevision(
    job,
    saved && jobRow.job_json,
  );
  let jobDefinitionGeneration = decodeDefinitionGeneration(jobRow.grant_definition_generation);
  const projectionStale =
    jobRow.grant_definition_revision !== grantDefinitionRevision ||
    jobRow.grant_definition_updated_at !== jobRow.updated_at;
  if (projectionStale || jobDefinitionGeneration === null) {
    const retainedGenerationFloor = resolveCronJobGrantDefinitionGenerationFloor(
      database.db,
      params.cronJobId,
    );
    jobDefinitionGeneration = decodeDefinitionGeneration(
      Math.max((jobDefinitionGeneration ?? 0) + 1, retainedGenerationFloor),
    );
    if (jobDefinitionGeneration === null) {
      return;
    }
    executeSqliteQuerySync(
      database.db,
      stateDb
        .updateTable("cron_jobs")
        .set({
          grant_definition_revision: grantDefinitionRevision,
          grant_definition_generation: jobDefinitionGeneration,
          grant_definition_updated_at: jobRow.updated_at,
        })
        .where("store_key", "=", jobRow.store_key)
        .where("job_id", "=", jobRow.job_id),
    );
  }
  const legacy = replacedLoginInvocation(params.operationBinding);
  if (legacy) {
    const bindings = [stableStringify(legacy)];
    if (params.legacyScratchEnvHash) {
      bindings.push(stableStringify({ ...legacy, envHash: params.legacyScratchEnvHash }));
    }
    const retired = executeSqliteQuerySync(
      database.db,
      stateDb
        .updateTable(STANDING_GRANT_TABLE)
        .set({ revoked_at_ms: params.nowMs, revoked_by: "cron-grant-replaced" })
        .where("agent_id", "=", params.agentId)
        .where("cron_job_id", "=", params.cronJobId)
        .where("operation_binding", "in", bindings)
        .where("revoked_at_ms", "is", null)
        .where(
          "job_config_revision",
          "in",
          saved ? [params.jobConfigRevision, hashCronJobConfig(saved)] : [params.jobConfigRevision],
        )
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom(STANDING_GRANT_GENERATION_TABLE)
              .select("grant_id")
              .whereRef(
                "operator_approval_standing_grant_generations.grant_id",
                "=",
                "operator_approval_standing_grants.grant_id",
              )
              .where("job_definition_generation", "=", jobDefinitionGeneration),
          ),
        )
        .returningAll(),
    );
    operatorStandingGrantPublication.stagePostimages(database.db, retired.rows);
  }
  const replaced = executeSqliteQuerySync(
    database.db,
    stateDb
      .deleteFrom(STANDING_GRANT_TABLE)
      .where("agent_id", "=", params.agentId)
      .where("cron_job_id", "=", params.cronJobId)
      .where("operation_binding", "=", params.operationBinding)
      .returning("grant_id"),
  );
  operatorStandingGrantPublication.stageDeletions(
    database.db,
    replaced.rows.map((row) => row.grant_id),
  );
  const grantId = randomUUID();
  const inserted = executeSqliteQuerySync(
    database.db,
    stateDb
      .insertInto(STANDING_GRANT_TABLE)
      .values({
        grant_id: grantId,
        minted_by_approval_id: params.approvalId,
        agent_id: params.agentId,
        cron_job_id: params.cronJobId,
        job_config_revision: params.jobConfigRevision,
        operation_binding: params.operationBinding,
        created_at_ms: params.nowMs,
        expires_at_ms: params.expiresAtMs,
        revoked_at_ms: null,
        revoked_by: null,
        last_used_at_ms: null,
        use_count: 0,
      })
      .returningAll(),
  );
  operatorStandingGrantPublication.stagePostimages(database.db, inserted.rows);
  executeSqliteQuerySync(
    database.db,
    stateDb.insertInto(STANDING_GRANT_GENERATION_TABLE).values({
      grant_id: grantId,
      job_definition_generation: jobDefinitionGeneration,
    }),
  );
}

export function lookupCronStandingGrantInDatabase(
  db: EngineConnection,
  params: CronStandingGrantLookupInput,
  recordUse: boolean,
): ConsumeCronStandingGrantResult {
  return runSqliteDeferredTransactionSync(db, () => {
    if (!tableExists(db, STANDING_GRANT_TABLE)) {
      return { outcome: "no-grant" };
    }
    const nowMs = params.nowMs ?? Date.now();
    const stateDb = getNodeSqliteKysely<StandingGrantDatabase>(db);
    const jobGrants = stateDb
      .selectFrom(STANDING_GRANT_TABLE)
      .where("agent_id", "=", params.agentId)
      .where("cron_job_id", "=", params.cronJobId);
    const findGrant = (binding: string) =>
      executeSqliteQueryTakeFirstSync(
        db,
        jobGrants
          .selectAll()
          .where("operation_binding", "=", binding)
          .orderBy("created_at_ms", "desc")
          .orderBy("grant_id", "desc")
          .limit(1),
      );
    let grant = findGrant(params.operationBinding);
    const legacy = params.legacyLoginBindings;
    if (!grant && legacy) {
      for (const binding of legacy) {
        grant = findGrant(binding);
        if (grant) {
          break;
        }
      }
      if (grant) {
        const bindings = executeSqliteQuerySync(db, jobGrants.select("operation_binding")).rows;
        for (const row of bindings) {
          const replaced = replacedLoginInvocation(row.operation_binding);
          if (replaced && legacy.includes(stableStringify(replaced))) {
            return { outcome: "no-grant" };
          }
        }
      }
    }
    if (
      !grant ||
      (params.expectedGrant &&
        (grant.grant_id !== params.expectedGrant.grantId ||
          grant.minted_by_approval_id !== params.expectedGrant.mintedByApprovalId))
    ) {
      return { outcome: "no-grant" };
    }
    if (grant.revoked_at_ms !== null) {
      return { outcome: "revoked" };
    }
    if (grant.expires_at_ms !== null && grant.expires_at_ms <= nowMs) {
      return { outcome: "expired" };
    }
    const jobRows = executeSqliteQuerySync(
      db,
      stateDb.selectFrom("cron_jobs").selectAll().where("job_id", "=", params.cronJobId).limit(2),
    ).rows;
    if (jobRows.length !== 1) {
      return { outcome: "job-missing" };
    }
    const loaded = loadedCronStoreFromRows(jobRows);
    const job = loaded.store.jobs.find((entry) => entry.id === params.cronJobId);
    if (!job) {
      return { outcome: "job-missing" };
    }
    const jobRow = jobRows[0]!;
    const saved = readJobWithSavedLogin(jobRow);
    if (
      job.openClawIdSuspension ||
      resolveCronJobConfigRevision(job) !== params.jobConfigRevision ||
      (grant.job_config_revision !== params.jobConfigRevision &&
        (!saved || grant.job_config_revision !== hashCronJobConfig(saved)))
    ) {
      return { outcome: "job-revision-changed" };
    }
    if (
      jobRow.grant_definition_revision !==
      resolveCronJobGrantDefinitionRevision(job, saved && jobRow.job_json)
    ) {
      return { outcome: "job-revision-changed" };
    }
    if (jobRow.grant_definition_updated_at !== jobRow.updated_at) {
      return { outcome: "job-revision-changed" };
    }
    const grantGenerationRow = tableExists(db, STANDING_GRANT_GENERATION_TABLE)
      ? executeSqliteQueryTakeFirstSync(
          db,
          stateDb
            .selectFrom(STANDING_GRANT_GENERATION_TABLE)
            .select("job_definition_generation")
            .where("grant_id", "=", grant.grant_id),
        )
      : undefined;
    const grantGeneration = decodeDefinitionGeneration(
      grantGenerationRow?.job_definition_generation,
    );
    const jobGeneration = decodeDefinitionGeneration(jobRow.grant_definition_generation);
    if (grantGeneration === null || jobGeneration === null || grantGeneration !== jobGeneration) {
      return { outcome: "job-revision-changed" };
    }
    const { handle } = params;
    const facts = readCronRunReceiptCurrentFactsInDatabase(db, {
      type: "cron.currentReceipt",
      handle,
      includeJob: false,
      includeAvailability: true,
    });
    if (
      !isDeepStrictEqual(facts.receipt, handle) ||
      facts.deletionBlocked ||
      handle.agentId !== params.agentId ||
      handle.jobId !== params.cronJobId ||
      handle.storeKey !== jobRow.store_key ||
      handle.configRevision !== params.jobConfigRevision ||
      (job.agentId !== undefined && job.agentId !== handle.agentId)
    ) {
      return { outcome: "receipt-not-current" };
    }
    const approvalRow = executeSqliteQueryTakeFirstSync(
      db,
      stateDb
        .selectFrom("operator_approvals")
        .select(["status", "decision"])
        .where("approval_id", "=", grant.minted_by_approval_id),
    );
    if (!approvalRow) {
      return { outcome: "approval-missing" };
    }
    if (approvalRow.status !== "allowed" || approvalRow.decision !== "allow-always") {
      return { outcome: "approval-not-allow-always" };
    }
    if (!recordUse) {
      return {
        outcome: "consumed",
        grant: projectCronStandingGrant(grant),
      };
    }
    const nextUseCount = grant.use_count + 1;
    const updated = executeSqliteQuerySync(
      db,
      stateDb
        .updateTable(STANDING_GRANT_TABLE)
        .set({ last_used_at_ms: nowMs, use_count: nextUseCount })
        .where("grant_id", "=", grant.grant_id)
        .where("revoked_at_ms", "is", null)
        .where((eb) => eb.or([eb("expires_at_ms", "is", null), eb("expires_at_ms", ">", nowMs)])),
    );
    if (updated.numAffectedRows !== 1n) {
      return { outcome: "no-grant" };
    }
    operatorStandingGrantPublication.stagePostimages(db, [
      {
        ...grant,
        last_used_at_ms: nowMs,
        use_count: nextUseCount,
      },
    ]);
    return {
      outcome: "consumed",
      grant: {
        ...projectCronStandingGrant(grant),
        lastUsedAtMs: nowMs,
        useCount: nextUseCount,
      },
    };
  });
}

export function consumeCronStandingGrantInDatabase(
  params: CronStandingGrantLookupInput & {
    recordUse: boolean;
    databaseOptions?: OpenClawStateDatabaseOptions;
  },
): ConsumeCronStandingGrantResult {
  return runOpenClawStateWriteTransaction(
    ({ db }) => lookupCronStandingGrantInDatabase(db, params, params.recordUse),
    params.databaseOptions,
  );
}

export function listCronStandingGrantsInDatabase(
  db: EngineConnection,
  params: { limit?: number } = {},
): CronStandingGrantListing[] {
  const limit = Math.max(1, Math.min(params.limit ?? 200, 500));
  if (!tableExists(db, STANDING_GRANT_TABLE)) {
    return [];
  }
  const stateDb = getNodeSqliteKysely<StandingGrantDatabase>(db);
  const rows = executeSqliteQuerySync(
    db,
    stateDb
      .selectFrom(STANDING_GRANT_TABLE)
      .leftJoin("cron_jobs", "cron_jobs.job_id", "operator_approval_standing_grants.cron_job_id")
      .selectAll(STANDING_GRANT_TABLE)
      .select("cron_jobs.name as cron_job_name")
      .orderBy("operator_approval_standing_grants.created_at_ms", "desc")
      .orderBy("operator_approval_standing_grants.grant_id", "desc")
      .limit(limit),
  ).rows;
  return rows.map((row) =>
    Object.assign(projectCronStandingGrant(row), {
      cronJobName: row.cron_job_name ?? null,
      revokedAtMs: row.revoked_at_ms,
      revokedBy: row.revoked_by,
    }),
  );
}

export function revokeCronStandingGrantInDatabase(params: {
  grantId: string;
  revokedBy: string;
  nowMs?: number;
  databaseOptions?: OpenClawStateDatabaseOptions;
}): RevokeCronStandingGrantResult {
  return runOpenClawStateWriteTransaction((database) => {
    if (!tableExists(database.db, STANDING_GRANT_TABLE)) {
      return { outcome: "not-found" };
    }
    const nowMs = params.nowMs ?? Date.now();
    const stateDb = getNodeSqliteKysely<StandingGrantDatabase>(database.db);
    const grant = executeSqliteQueryTakeFirstSync(
      database.db,
      stateDb.selectFrom(STANDING_GRANT_TABLE).selectAll().where("grant_id", "=", params.grantId),
    );
    if (!grant) {
      return { outcome: "not-found" };
    }
    if (grant.revoked_at_ms !== null) {
      return { outcome: "already-revoked" };
    }
    executeSqliteQuerySync(
      database.db,
      stateDb
        .updateTable(STANDING_GRANT_TABLE)
        .set({ revoked_at_ms: nowMs, revoked_by: params.revokedBy })
        .where("grant_id", "=", params.grantId)
        .where("revoked_at_ms", "is", null),
    );
    operatorStandingGrantPublication.stagePostimages(database.db, [
      {
        ...grant,
        revoked_at_ms: nowMs,
        revoked_by: params.revokedBy,
      },
    ]);
    return {
      outcome: "revoked",
      grant: {
        ...projectCronStandingGrant(grant),
        cronJobName: null,
        revokedAtMs: nowMs,
        revokedBy: params.revokedBy,
      },
    };
  }, params.databaseOptions);
}
