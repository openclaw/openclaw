import { isDeepStrictEqual } from "node:util";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { operatorStandingGrantPublication } from "../../gateway/operator-approval-store.publication.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import {
  jsonNativeFieldsValid,
  jsonSetPath,
  jsonType,
  jsonValue,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { normalizeSqliteNumber as normalizeNumber } from "../../infra/sqlite-number.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { hashCronJobDefinition } from "../definition-hash.js";
import { normalizeCronJobInput } from "../normalize.js";
import { getInvalidPersistedCronJobReason } from "../persisted-shape.js";
import { tryCronScheduleIdentity } from "../schedule-identity.js";
import {
  normalizeCronToolsAllowExecTarget,
  normalizeCronToolsAllowExecTargetRequirement,
  restoreCronPinnedExecGrant,
} from "../scheduled-tool-policy.js";
import type { CronJobState, CronStoredJob, CronStoreFile } from "../types.js";
import {
  CRON_DELIVERY_REPAIR_REQUIRED_MESSAGE,
  hasCanonicalCronDeliveryMode,
  decodeCronJobConfig as decodeDeliveryConfig,
} from "./delivery-codec.js";
import {
  decodeRuntimeCronJobConfig,
  resolveCronJobGrantDefinitionRevision,
  stripJobRuntimeFields,
} from "./job-config-codec.js";
import { retireSavedCronLogin } from "./saved-login-retirement.js";
import type {
  CronJobGenerationReadRow,
  CronJobInsert,
  CronJobReadRow,
  CronJobRow,
} from "./schema.js";
import {
  CRON_JOB_GENERATION_READ_COLUMNS,
  CRON_JOB_READ_COLUMNS,
  getCronStoreKysely,
} from "./schema.js";
import { serializeCronJobState } from "./state-codec.js";
import type { LoadedCronStore } from "./types.js";

function bindCronJobRow(storeKey: string, job: CronStoredJob, sortOrder: number): CronJobInsert {
  const definition = stripJobRuntimeFields(job);
  return {
    store_key: storeKey,
    job_id: job.id,
    declaration_key: job.declarationKey ?? null,
    owner_agent_id: job.owner?.agentId ?? null,
    name: job.name,
    description: job.description ?? null,
    enabled: job.enabled ? 1 : 0,
    updated_at: job.updatedAtMs,
    agent_id: job.agentId ?? null,
    payload_kind:
      isRecord(definition.payload) && typeof definition.payload.kind === "string"
        ? definition.payload.kind
        : job.payload.kind,
    job_json: JSON.stringify(definition),
    grant_definition_revision: resolveCronJobGrantDefinitionRevision(job),
    grant_definition_generation: 1,
    grant_definition_updated_at: job.updatedAtMs,
    state_json: serializeCronJobState(job.state ?? {}),
    runtime_updated_at_ms: job.updatedAtMs,
    schedule_identity: tryCronScheduleIdentity(job) ?? null,
    sort_order: sortOrder,
  };
}

function normalizeCronJobForSqlite(job: CronStoreFile["jobs"][number]): CronStoredJob | null {
  const raw: Record<string, unknown> = structuredClone(job);
  const hadDeleteAfterRun = Object.hasOwn(raw, "deleteAfterRun");
  raw.id = normalizeOptionalString(raw.id);
  delete raw.jobId;
  const normalized = normalizeCronJobInput(raw, { applyDefaults: true });
  if (!normalized || getInvalidPersistedCronJobReason(normalized)) {
    return null;
  }
  if (!hasCanonicalCronDeliveryMode(raw.delivery)) {
    normalized.delivery = raw.delivery;
  }
  if (!hadDeleteAfterRun) {
    delete normalized.deleteAfterRun;
  }
  const createdAtMs =
    typeof normalized.createdAtMs === "number" && Number.isFinite(normalized.createdAtMs)
      ? normalized.createdAtMs
      : Date.now();
  const updatedAtMs =
    typeof normalized.updatedAtMs === "number" && Number.isFinite(normalized.updatedAtMs)
      ? normalized.updatedAtMs
      : createdAtMs;
  return {
    ...normalized,
    createdAtMs,
    updatedAtMs,
    state: isRecord(normalized.state) ? (normalized.state as CronJobState) : {},
  } as CronStoredJob;
}

export function assertCronStoreCanPersist(store: CronStoreFile): void {
  const invalidJobs = store.jobs.reduce(
    (count, job) => count + (normalizeCronJobForSqlite(job) ? 0 : 1),
    0,
  );
  if (invalidJobs > 0) {
    throw new Error(`Cannot persist cron store with ${invalidJobs} invalid job(s)`);
  }
}

export function rowToCronJob(
  row: Pick<CronJobReadRow, "job_id" | "state_json" | "runtime_updated_at_ms" | "updated_at">,
  jobJson: Record<string, unknown>,
  createdAtMsFallback?: number,
  retire?: typeof retireSavedCronLogin,
): CronStoredJob | null {
  const state = safeParseJsonRecord(row.state_json);
  const schedule = isRecord(jobJson.schedule) ? jobJson.schedule : undefined;
  if (
    !state ||
    getInvalidPersistedCronJobReason(jobJson) ||
    (schedule?.kind === "stream" && jobJson.streamSandbox !== undefined) ||
    (jobJson.pluginCommand !== undefined &&
      (!isRecord(jobJson.payload) || jobJson.payload.kind !== "pluginCommand"))
  ) {
    return null;
  }
  const toolsAllowExecTarget = normalizeCronToolsAllowExecTarget(jobJson.toolsAllowExecTarget);
  const toolsAllowExecTargetRequirement = normalizeCronToolsAllowExecTargetRequirement(
    jobJson.toolsAllowExecTargetRequirement,
  );
  const createdAtMs =
    typeof jobJson.createdAtMs === "number" && Number.isFinite(jobJson.createdAtMs)
      ? jobJson.createdAtMs
      : (createdAtMsFallback ?? Date.now());
  const decoded = decodeRuntimeCronJobConfig(jobJson, retire);
  const {
    notify: _legacyNotify,
    toolsAllowExecTarget: _rawToolsAllowExecTarget,
    toolsAllowExecTargetRequirement: _rawToolsAllowExecTargetRequirement,
    ...runtimeConfig
  } = decoded.config;
  const payload = isRecord(runtimeConfig.payload) ? runtimeConfig.payload : undefined;
  const toolsAllow = Array.isArray(payload?.toolsAllow)
    ? payload.toolsAllow.filter((tool): tool is string => typeof tool === "string")
    : undefined;
  const runtimeToolsAllow = restoreCronPinnedExecGrant({
    toolsAllow,
    requirement: toolsAllowExecTargetRequirement,
    execTarget: toolsAllowExecTarget,
  });
  if (payload && runtimeToolsAllow) {
    runtimeConfig.payload = { ...payload, toolsAllow: runtimeToolsAllow };
  }
  const job = {
    ...runtimeConfig,
    id: row.job_id,
    ...(toolsAllowExecTarget ? { toolsAllowExecTarget } : {}),
    ...(toolsAllowExecTargetRequirement ? { toolsAllowExecTargetRequirement } : {}),
    createdAtMs,
    updatedAtMs:
      normalizeNumber(row.runtime_updated_at_ms) ?? normalizeNumber(row.updated_at) ?? createdAtMs,
    state: decoded.disabledError
      ? { ...state, nextRunAtMs: undefined, lastError: decoded.disabledError }
      : state,
  } as CronStoredJob;
  const { review } = job.state;
  const saved =
    review && !retire && readJobWithSavedLogin({ ...row, job_json: JSON.stringify(jobJson) });
  if (saved && review.configRevision === hashCronJobConfig(saved)) {
    const configRevision = hashCronJobConfig(projectCronJobThroughStorageCodec(job));
    job.state = { ...job.state, review: { ...review, configRevision } };
  }
  return job;
}

export function readJobWithSavedLogin(
  row: Parameters<typeof rowToCronJob>[0] & Pick<CronJobRow, "job_json">,
): CronStoredJob | null {
  const stored = safeParseJsonRecord(row.job_json);
  if (!stored || retireSavedCronLogin(stored).config === stored) {
    return null;
  }
  const job = rowToCronJob(row, stored, undefined, ({ ownerTransferPending, ...config }) => ({
    config:
      ownerTransferPending && !config.useTransferredOwnerAccount
        ? { ...config, ownerTransferPending }
        : config,
  }));
  const operatorScript = isRecord(stored.payload) && stored.payload.kind === "operatorScript";
  return (
    job &&
    Object.assign(job, {
      ...(operatorScript ? { requiresOperatorSource: true } : {}),
      ...(stored.streamSandbox ? { streamSandbox: stored.streamSandbox } : {}),
    })
  );
}

export function hashSavedLoginJob(jobId: string, stored: unknown): string | undefined {
  const saved = readJobWithSavedLogin({
    job_id: jobId,
    job_json: JSON.stringify(stored),
    state_json: "{}",
    runtime_updated_at_ms: null,
    updated_at: 0,
  });
  return saved ? hashCronJobConfig(saved) : undefined;
}

export function hashCronJobConfig(projected: CronStoredJob): string {
  const {
    failureDeliveryIntent: _failureDeliveryIntent,
    pendingOwnerProfileId: _offer,
    updatedAtMs: _updatedAtMs,
    state: _state,
    ...definition
  } = projected;
  return hashCronJobDefinition(definition);
}

export function projectCronJobThroughStorageCodec(job: CronStoredJob): CronStoredJob {
  const normalized = normalizeCronJobForSqlite(job);
  if (!normalized) {
    throw new Error(`cannot project invalid cron job ${job.id}`);
  }
  const jobJson = JSON.stringify(stripJobRuntimeFields(normalized));
  const row = {
    job_id: normalized.id,
    updated_at: normalized.updatedAtMs,
    state_json: serializeCronJobState(normalized.state ?? {}),
    runtime_updated_at_ms: normalized.updatedAtMs,
  };
  const projected = rowToCronJob(row, safeParseJsonRecord(jobJson) ?? {});
  if (!projected) {
    throw new Error(`cannot project cron job ${job.id} through storage codecs`);
  }
  return projected;
}

type CronJobGenerationReadOptions = {
  includeGrantDefinitionProjection: true;
  runningOutside?: ReadonlySet<string>;
};

export function loadCronRows(
  db: EngineConnection,
  storeKey: string,
  jobIds?: ReadonlySet<string>,
): CronJobReadRow[];
export function loadCronRows(
  db: EngineConnection,
  storeKey: string,
  jobIds: ReadonlySet<string> | undefined,
  opts: CronJobGenerationReadOptions,
): CronJobGenerationReadRow[];
export function loadCronRows(
  db: EngineConnection,
  storeKey: string,
  jobIds?: ReadonlySet<string>,
  opts?: CronJobGenerationReadOptions,
) {
  let query = getCronStoreKysely(db)
    .selectFrom(getCronStoreKysely(db).selectFrom("cron_jobs").selectAll().as("cron_rows"))
    .select(opts ? CRON_JOB_GENERATION_READ_COLUMNS : CRON_JOB_READ_COLUMNS)
    .where("store_key", "=", storeKey)
    .orderBy("sort_order", "asc")
    .orderBy("updated_at", "asc")
    .orderBy("job_id", "asc");
  if (jobIds) {
    const ids = [...jobIds];
    query =
      ids.length === 1
        ? query.where("job_id", "=", ids[0]!)
        : query.where("job_id", "in", sqliteStringSet(ids));
  }
  if (opts?.runningOutside) {
    query = query
      .where("job_id", "not in", sqliteStringSet([...opts.runningOutside]))
      .where((eb) => {
        const state = eb.ref("state_json");
        return eb
          .case()
          .when(jsonNativeFieldsValid(db, state))
          .then(eb(jsonType(db, state, ["runningAtMs"]), "is not", null))
          .else(true)
          .end();
      });
  }
  const rows = executeSqliteQuerySync(db, query).rows;
  return jobIds ? rows.filter((row) => jobIds.has(row.job_id)) : rows;
}

export function fingerprintCronJobRows(
  rows: readonly Pick<CronJobRow, "job_id" | "job_json" | "sort_order">[],
): string {
  const ordered = rows
    .map(({ job_id, job_json, sort_order }) => ({
      idBytes: Buffer.from(job_id),
      definition: { job_id, job_json, sort_order },
    }))
    .toSorted((left, right) => Buffer.compare(left.idBytes, right.idBytes));
  return sha256Hex(JSON.stringify(ordered.map(({ definition }) => definition)));
}

export function readCronJobsFingerprint(db: EngineConnection, storeKey: string): string {
  const rows = executeSqliteQuerySync(
    db,
    getCronStoreKysely(db)
      .selectFrom("cron_jobs")
      .select(["job_id", "job_json", "sort_order"])
      .where("store_key", "=", storeKey),
  ).rows;
  return fingerprintCronJobRows(rows);
}

export function fingerprintCronRuntimeRows(rows: readonly CronJobReadRow[]): string {
  const ordered = rows
    .map(({ job_id, state_json, runtime_updated_at_ms, updated_at, schedule_identity }) => ({
      job_id,
      state_json,
      runtime_updated_at_ms,
      updated_at,
      schedule_identity,
    }))
    .toSorted((left, right) => Buffer.compare(Buffer.from(left.job_id), Buffer.from(right.job_id)));
  return sha256Hex(JSON.stringify(ordered));
}

export function readCronStoreFingerprints(db: EngineConnection, storeKey: string) {
  const rows = loadCronRows(db, storeKey);
  return {
    jobsFingerprint: fingerprintCronJobRows(rows),
    runtimeFingerprint: fingerprintCronRuntimeRows(rows),
  };
}

export type CronJobFamilyIdentity = {
  declarationKey: string;
  name: string;
  ownerPluginTag: string;
};

export function deleteStaleCronJobFamilyRows(
  db: EngineConnection,
  activeStoreKey: string,
  family: CronJobFamilyIdentity,
): number {
  const staleRows = executeSqliteQuerySync(
    db,
    getCronStoreKysely(db)
      .selectFrom("cron_jobs")
      .select(["store_key", "job_id", "declaration_key", "name"])
      .select((eb) => [
        /^\p{ASCII}*$/u.test(family.name)
          ? eb
              .case()
              .when("name", "=", family.name)
              .then(eb.ref("description"))
              .else(null)
              .end()
              .as("description")
          : "description",
      ])
      .where("store_key", "!=", activeStoreKey),
  ).rows.filter(
    (row) =>
      row.declaration_key === family.declarationKey ||
      (row.name === family.name && row.description?.includes(family.ownerPluginTag) === true),
  );
  for (const row of staleRows) {
    deleteCronJobRowInDatabase(db, row.store_key, row.job_id);
  }
  return staleRows.length;
}

type CronRowReplaceOptions = {
  preserveRuntimeState?: boolean;
  knownExistingRow?: CronJobGenerationReadRow | null;
};

type CronRowReplaceResult = {
  existingJobIds: ReadonlySet<string>;
  jobs: CronStoredJob[];
  legacyAuthorityJobIds: ReadonlySet<string>;
};

export function replaceCronRows(
  db: EngineConnection,
  storeKey: string,
  store: CronStoreFile,
  opts?: CronRowReplaceOptions,
): CronRowReplaceResult {
  const existingRows = executeSqliteQuerySync(
    db,
    getCronStoreKysely(db)
      .selectFrom("cron_jobs")
      .select("job_id")
      .$if(opts?.preserveRuntimeState === true, (query) => query.select("job_json"))
      .where("store_key", "=", storeKey),
  ).rows;
  const normalizedJobs = store.jobs.map((job, index) =>
    upsertCronJobRow(db, storeKey, job, index, opts),
  );
  const nextJobIds = new Set(normalizedJobs.map((job) => job.id));
  const existingJobIds = new Set<string>();
  const legacyAuthorityJobIds = new Set<string>();
  for (const row of existingRows) {
    existingJobIds.add(row.job_id);
    const storedJob = row.job_json === undefined ? undefined : safeParseJsonRecord(row.job_json);
    if (
      storedJob &&
      (Object.hasOwn(storedJob, "runtimeAuthority") ||
        Object.hasOwn(storedJob, "runtimeAuthorityRecoveryRequired"))
    ) {
      legacyAuthorityJobIds.add(row.job_id);
    }
    if (nextJobIds.has(row.job_id)) {
      continue;
    }
    revokeCronJobStandingGrants(db, row.job_id, "cron-job-deleted");
    executeSqliteQuerySync(
      db,
      getCronStoreKysely(db)
        .deleteFrom("cron_jobs")
        .where("store_key", "=", storeKey)
        .where("job_id", "=", row.job_id),
    );
  }
  return { existingJobIds, jobs: normalizedJobs, legacyAuthorityJobIds };
}

export function upsertCronJobRow(
  db: EngineConnection,
  storeKey: string,
  job: CronStoredJob,
  sortOrder: number,
  opts?: CronRowReplaceOptions,
): CronStoredJob {
  const normalized = normalizeCronJobForSqlite(job);
  if (!normalized) {
    throw new Error(`Cannot persist invalid cron job ${job.id}`);
  }
  const unsupportedDelivery = !hasCanonicalCronDeliveryMode(normalized.delivery);
  const existingRow =
    unsupportedDelivery || opts?.knownExistingRow === undefined
      ? executeSqliteQueryTakeFirstSync(
          db,
          getCronStoreKysely(db)
            .selectFrom("cron_jobs")
            .selectAll()
            .where("store_key", "=", storeKey)
            .where("job_id", "=", normalized.id),
        )
      : (opts.knownExistingRow ?? undefined);
  const existingJobJson = existingRow ? safeParseJsonRecord(existingRow.job_json) : null;
  const existingJob =
    existingRow && existingJobJson ? rowToCronJob(existingRow, existingJobJson) : null;
  if (unsupportedDelivery) {
    const currentDefinition = existingJob
      ? stripJobRuntimeFields(projectCronJobThroughStorageCodec(existingJob))
      : undefined;
    const proposedDefinition = stripJobRuntimeFields(projectCronJobThroughStorageCodec(normalized));
    if (currentDefinition && existingJobJson && !Object.hasOwn(existingJobJson, "createdAtMs")) {
      delete currentDefinition.createdAtMs;
      delete proposedDefinition.createdAtMs;
    }
    if (!existingJob || !isDeepStrictEqual(currentDefinition, proposedDefinition)) {
      throw new Error(
        `Cannot persist cron job ${job.id}: ${CRON_DELIVERY_REPAIR_REQUIRED_MESSAGE}`,
      );
    }
    executeSqliteQuerySync(
      db,
      getCronStoreKysely(db)
        .updateTable("cron_jobs")
        .set({ sort_order: sortOrder })
        .where("store_key", "=", storeKey)
        .where("job_id", "=", normalized.id)
        .where("sort_order", "!=", sortOrder),
    );
    return existingJob;
  }
  const retainedGrantGeneration = readMaximumRetainedGrantDefinitionGeneration(db, normalized.id);
  const values = {
    ...bindCronJobRow(storeKey, normalized, sortOrder),
    grant_definition_generation: retainedGrantGeneration + 1,
  };
  const existingDefinitionRevision = existingJob
    ? resolveCronJobGrantDefinitionRevision(existingJob)
    : null;
  const saved = existingRow && readJobWithSavedLogin(existingRow);
  if (existingRow && existingJob) {
    rebindRunReceipts(db, existingRow, existingJob);
  }
  if (saved && existingJob && hasStandingGrantGenerationCompanion(db)) {
    rebindStandingGrants(db, saved, existingJob);
  }
  const generationPreservationGuard =
    existingRow?.grant_definition_revision &&
    existingDefinitionRevision === values.grant_definition_revision &&
    existingRow.grant_definition_revision ===
      resolveCronJobGrantDefinitionRevision(existingJob!, saved && existingRow.job_json) &&
    existingRow.grant_definition_updated_at === existingRow.updated_at
      ? {
          jobJson: existingRow.job_json,
          revision: existingRow.grant_definition_revision,
          updatedAt: existingRow.updated_at,
        }
      : null;
  const invalidatedGenerationFloor =
    Math.max(
      retainedGrantGeneration,
      typeof existingRow?.grant_definition_generation === "number" &&
        Number.isSafeInteger(existingRow.grant_definition_generation) &&
        existingRow.grant_definition_generation >= 1
        ? existingRow.grant_definition_generation
        : 0,
    ) + 1;
  const {
    state_json: _stateJson,
    runtime_updated_at_ms: _runtimeUpdatedAtMs,
    grant_definition_generation: _grantDefinitionGeneration,
    ...definitionValues
  } = values;
  const { grant_definition_generation: _fullGrantDefinitionGeneration, ...fullValues } = values;
  const stateDb = getCronStoreKysely(db);
  const insert = stateDb.insertInto("cron_jobs");
  const insertWithValues = hasStandingGrantGenerationCompanion(db)
    ? insert.values((eb) => ({
        ...values,
        grant_definition_generation: eb
          .selectFrom("operator_approval_standing_grant_generations")
          .innerJoin(
            "operator_approval_standing_grants",
            "operator_approval_standing_grants.grant_id",
            "operator_approval_standing_grant_generations.grant_id",
          )
          .select((inner) =>
            inner(
              inner.fn.coalesce(
                inner.fn.max<number>(
                  "operator_approval_standing_grant_generations.job_definition_generation",
                ),
                inner.val(0),
              ),
              "+",
              1,
            ).as("next_generation"),
          )
          .where("operator_approval_standing_grants.cron_job_id", "=", normalized.id),
      }))
    : insert.values(values);
  executeSqliteQuerySync(
    db,
    insertWithValues.onConflict((conflict) =>
      conflict.columns(["store_key", "job_id"]).doUpdateSet((eb) => {
        const incrementedGeneration = eb(
          eb.fn.coalesce("cron_jobs.grant_definition_generation", eb.val(0)),
          "+",
          1,
        );
        const invalidatedGeneration = eb
          .case()
          .when("cron_jobs.grant_definition_generation", ">=", invalidatedGenerationFloor)
          .then(incrementedGeneration)
          .else(invalidatedGenerationFloor)
          .end();
        return {
          ...(opts?.preserveRuntimeState ? definitionValues : fullValues),
          grant_definition_generation: generationPreservationGuard
            ? eb
                .case()
                .when(
                  eb.and([
                    eb("cron_jobs.job_json", "=", generationPreservationGuard.jobJson),
                    eb(
                      "cron_jobs.grant_definition_revision",
                      "=",
                      generationPreservationGuard.revision,
                    ),
                    eb("cron_jobs.updated_at", "=", generationPreservationGuard.updatedAt),
                    eb(
                      "cron_jobs.grant_definition_updated_at",
                      "=",
                      generationPreservationGuard.updatedAt,
                    ),
                  ]),
                )
                .then(eb.fn.coalesce("cron_jobs.grant_definition_generation", eb.val(1)))
                .else(invalidatedGeneration)
                .end()
            : invalidatedGeneration,
        };
      }),
    ),
  );
  return normalized;
}

export function rebindRunReceipts(db: EngineConnection, row: CronJobReadRow, job: CronStoredJob) {
  const saved = readJobWithSavedLogin(row);
  if (saved && tableExists(db, "cron_run_receipts")) {
    for (const enabled of [true, false]) {
      const current = projectCronJobThroughStorageCodec({ ...job, enabled });
      executeSqliteQuerySync(
        db,
        getCronStoreKysely(db)
          .updateTable("cron_run_receipts")
          .set({ config_revision: hashCronJobConfig(current) })
          .where("job_id", "=", job.id)
          .where("config_revision", "=", hashCronJobConfig({ ...saved, enabled })),
      );
    }
  }
}

function rebindStandingGrants(db: EngineConnection, saved: CronStoredJob, job: CronStoredJob) {
  for (const enabled of [true, false]) {
    const current = projectCronJobThroughStorageCodec({ ...job, enabled });
    const { rows } = executeSqliteQuerySync(
      db,
      getCronStoreKysely(db)
        .updateTable("operator_approval_standing_grants")
        .set({ job_config_revision: hashCronJobConfig(current) })
        .where("cron_job_id", "=", job.id)
        .where("job_config_revision", "=", hashCronJobConfig({ ...saved, enabled }))
        .returningAll(),
    );
    operatorStandingGrantPublication.stagePostimages(db, rows);
  }
}

function hasStandingGrantGenerationCompanion(db: EngineConnection): boolean {
  return (
    tableExists(db, "operator_approval_standing_grants") &&
    tableExists(db, "operator_approval_standing_grant_generations")
  );
}

function readMaximumRetainedGrantDefinitionGeneration(db: EngineConnection, jobId: string): number {
  if (!hasStandingGrantGenerationCompanion(db)) {
    return 0;
  }
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getCronStoreKysely(db)
      .selectFrom("operator_approval_standing_grant_generations")
      .innerJoin(
        "operator_approval_standing_grants",
        "operator_approval_standing_grants.grant_id",
        "operator_approval_standing_grant_generations.grant_id",
      )
      .select((eb) =>
        eb.fn
          .max<number>("operator_approval_standing_grant_generations.job_definition_generation")
          .as("max_generation"),
      )
      .where("operator_approval_standing_grants.cron_job_id", "=", jobId),
  );
  const maximum = row?.max_generation;
  return typeof maximum === "number" && Number.isSafeInteger(maximum) && maximum >= 1 ? maximum : 0;
}

export function resolveCronJobGrantDefinitionGenerationFloor(
  db: EngineConnection,
  jobId: string,
): number {
  return readMaximumRetainedGrantDefinitionGeneration(db, jobId) + 1;
}

export function deleteCronJobRowInDatabase(
  db: EngineConnection,
  storeKey: string,
  jobId: string,
): void {
  revokeCronJobStandingGrants(db, jobId, "cron-job-deleted");
  executeSqliteQuerySync(
    db,
    getCronStoreKysely(db)
      .deleteFrom("cron_job_scratch")
      .where("store_key", "=", storeKey)
      .where("job_id", "=", jobId),
  );
  executeSqliteQuerySync(
    db,
    getCronStoreKysely(db)
      .deleteFrom("cron_jobs")
      .where("store_key", "=", storeKey)
      .where("job_id", "=", jobId),
  );
}

export function revokeCronJobStandingGrants(
  db: EngineConnection,
  jobId: string,
  revokedBy: "cron-job-deleted" | "openclaw-id-reset",
): void {
  if (tableExists(db, "operator_approval_standing_grants")) {
    const revoked = executeSqliteQuerySync(
      db,
      getCronStoreKysely(db)
        .updateTable("operator_approval_standing_grants")
        .set({ revoked_at_ms: Date.now(), revoked_by: revokedBy })
        .where("cron_job_id", "=", jobId)
        .where("revoked_at_ms", "is", null)
        .returningAll(),
    );
    if (
      revokedBy === "openclaw-id-reset" &&
      revoked.rows.length > 0 &&
      executeSqliteQuerySync(
        db,
        getCronStoreKysely(db)
          .selectFrom("cron_jobs")
          .select("store_key")
          .where("job_id", "=", jobId)
          .limit(2),
      ).rows.length !== 1
    ) {
      throw new Error("Cannot associate automation approvals with a unique store for this reset.");
    }
    operatorStandingGrantPublication.stagePostimages(db, revoked.rows);
  }
}

export function updateCronRuntimeRows(
  db: EngineConnection,
  storeKey: string,
  store: CronStoreFile,
): void {
  for (const job of store.jobs) {
    updateCronRuntimeRow(db, storeKey, job);
  }
}

export function updateCronRuntimeRow(
  db: EngineConnection,
  storeKey: string,
  job: CronStoredJob,
  previousEnabled?: boolean,
): void {
  const enabled = job.enabled ?? true;
  const enabledChanged = previousEnabled !== undefined && previousEnabled !== enabled;
  executeSqliteQuerySync(
    db,
    getCronStoreKysely(db)
      .updateTable("cron_jobs")
      .set((eb) => ({
        state_json: serializeCronJobState(job.state ?? {}),
        runtime_updated_at_ms: job.updatedAtMs,
        schedule_identity: tryCronScheduleIdentity(job),
        ...(enabledChanged
          ? {
              enabled: enabled ? 1 : 0,
              job_json: jsonSetPath(
                db,
                eb.ref("job_json"),
                eb.val("$.enabled"),
                jsonValue(db, eb.val(enabled ? "true" : "false")),
                true,
              ),
            }
          : {}),
      }))
      .where("store_key", "=", storeKey)
      .where("job_id", "=", job.id),
  );
}

export function loadedCronStoreFromRows(
  rows: CronJobReadRow[],
  createdAtMsFallback?: number,
): LoadedCronStore {
  const jobs: CronStoredJob[] = [];
  const configJobs: LoadedCronStore["configJobs"] = [];
  const configJobIndexes: number[] = [];
  const configJobRuntimeEntries: LoadedCronStore["configJobRuntimeEntries"] = [];
  const invalidConfigRows: LoadedCronStore["invalidConfigRows"] = [];

  for (const [index, row] of rows.entries()) {
    const parsedJobJson = safeParseJsonRecord(row.job_json);
    const parsedStateJson = safeParseJsonRecord(row.state_json);
    if (!parsedJobJson || !parsedStateJson) {
      invalidConfigRows.push({
        sourceIndex: index,
        reason: parsedJobJson ? "invalid-state" : "invalid-payload",
        ...(parsedJobJson ? { job: decodeDeliveryConfig(parsedJobJson) } : {}),
        raw: { jobId: row.job_id, jobJson: row.job_json, stateJson: row.state_json },
      });
      continue;
    }
    const job = rowToCronJob(row, parsedJobJson, createdAtMsFallback);
    const configJob = decodeDeliveryConfig(parsedJobJson);
    const runtimeEntry = {
      updatedAtMs: normalizeNumber(row.runtime_updated_at_ms) ?? normalizeNumber(row.updated_at),
      scheduleIdentity: row.schedule_identity ?? undefined,
      state: parsedStateJson,
    };

    if (!job) {
      invalidConfigRows.push({
        sourceIndex: index,
        reason: getInvalidPersistedCronJobReason(configJob) ?? "invalid-payload",
        job: configJob,
        ...(runtimeEntry.state ? { state: runtimeEntry.state } : {}),
        ...(runtimeEntry.updatedAtMs !== undefined
          ? { updatedAtMs: runtimeEntry.updatedAtMs }
          : {}),
        ...(runtimeEntry.scheduleIdentity !== undefined
          ? { scheduleIdentity: runtimeEntry.scheduleIdentity }
          : {}),
      });
      continue;
    }

    jobs.push(job);
    configJobs.push(configJob);
    configJobIndexes.push(index);
    configJobRuntimeEntries.push(runtimeEntry);
  }

  return {
    store: { version: 1, jobs },
    configJobs,
    configJobIndexes,
    configJobRuntimeEntries,
    invalidConfigRows,
  };
}
