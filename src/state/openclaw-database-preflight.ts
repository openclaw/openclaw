import { realpathSync } from "node:fs";
import nodePath from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { listGatewayOwnedAgentIds } from "../agents/agent-roster.js";
import {
  listConfiguredSessionStoreAgentIds,
  resolveConfiguredAgentDatabaseTargets,
  selectConfiguredAgentDatabaseOwner,
  resolveConfiguredAgentDatabaseCandidatePaths,
  resolveConfiguredAgentDatabaseCandidates,
} from "../config/sessions/targets.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import { postgresWriterOperation } from "../infra/database-engine/writer-operation.js";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { isSqliteCorruptionError } from "../infra/sqlite-error-diagnostics.js";
import { deferSqliteSnapshotCleanupAfterRead } from "../infra/sqlite-readonly-location-cleanup.js";
import { readSourceSidecars } from "../infra/sqlite-readonly-location.js";
import { prepareSqliteReadOnlyLocation } from "../infra/sqlite-snapshot-source.js";
import { runSqliteDeferredTransactionSync } from "../infra/sqlite-transaction.js";
import { resolvePathJournalPolicy } from "../infra/sqlite-wal-filesystem.js";
import {
  AgentDatabaseAdmissionError,
  canIsolateAgentDatabase,
  classifyAgentDatabaseFailure,
  createAgentDatabaseHeldRefusal,
  createAgentDatabaseInspectionRefusal,
  inspectAgentDatabaseAdmission,
  isAgentDatabaseCorruptionRefusal,
  listAgentDatabaseAdmissionRefusals,
  readAgentDatabaseCorruption,
  recordAgentDatabaseAdmissions,
  skipUnownedAgentDatabaseCorruption,
} from "./agent-database-admission.js";
import { getAgentDatabaseStartupAdmission } from "./agent-database-startup.js";
import type {
  AgentDeletionJournalDisposition,
  AgentDeletionJournalPurpose,
} from "./agent-deletion-journal.types.js";
import {
  isArtifactPreservingStateRead,
  isLiveStateRead,
} from "./artifact-preserving-state-reads.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import {
  createAgentSchemaInspectionWorker,
  inspectStateSchemaSnapshot,
} from "./openclaw-agent-schema-inspection-worker.js";
import type { AgentSchemaInspection } from "./openclaw-agent-schema-inspection.js";
import { preflightAgentDatabasesBounded } from "./openclaw-database-preflight-agent-scheduler.js";
import { cleanupOpenClawStatePreflight } from "./openclaw-database-preflight-cleanup.js";
import { inspectAgentSchemaInPlace } from "./openclaw-database-preflight-in-place.js";
import {
  collectAgentDatabasePreflightTargets,
  inspectDatabaseCandidatePresence,
  recordAgentDatabaseRecoveryInspection,
  selectAgentDatabaseInspectionTargets,
} from "./openclaw-database-preflight-targets.js";
import {
  createIndeterminateDatabaseReadinessError,
  OpenClawDatabaseSchemaPreflightError,
} from "./openclaw-database-preflight.messages.js";
import type {
  IndeterminateOpenClawDatabase,
  OpenClawDatabaseSchemaPreflight,
  OpenClawDatabasePreflightOptions,
  OpenClawDatabaseReadinessOptions,
} from "./openclaw-database-preflight.types.js";
import { getOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";
import {
  OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "./openclaw-state-db-contract.js";
import {
  executeExistingOpenClawStateRead,
  getActiveOpenClawStateDatabaseReadSnapshotAsync,
} from "./openclaw-state-db-readonly.js";
import * as schemaRead from "./openclaw-state-db-schema-migration-required.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import {
  inspectStateDatabaseSchema,
  type StateSchemaInspectionInput,
} from "./openclaw-state-schema-preflight.js";

export type {
  IncompatibleOpenClawDatabase,
  IndeterminateOpenClawDatabase,
  OpenClawDatabaseSchemaPreflight,
} from "./openclaw-database-preflight.types.js";

export { OPENCLAW_DATABASE_SCHEMA_DOCS_URL } from "./openclaw-state-db.js";
export { preflightOpenClawStateDatabasePath } from "./openclaw-database-preflight-state-path.js";
export { OpenClawDatabaseSchemaPreflightError } from "./openclaw-database-preflight.messages.js";

const indeterminateCauses = new WeakMap<IndeterminateOpenClawDatabase, unknown>();
const indeterminateAgentIds = new WeakMap<IndeterminateOpenClawDatabase, string>();

export function getIndeterminateAgentDatabaseId(
  database: IndeterminateOpenClawDatabase,
): string | undefined {
  return database.agentId ?? indeterminateAgentIds.get(database);
}

export function getOpenClawDatabaseReadinessFailure(
  database: IndeterminateOpenClawDatabase,
): unknown {
  return indeterminateCauses.get(database);
}

export const assertOpenClawDatabasesReady = postgresWriterOperation(
  runAssertOpenClawDatabasesReady,
);

async function runAssertOpenClawDatabasesReady(
  options: OpenClawDatabaseReadinessOptions,
): Promise<void> {
  const schemas = await preflightOpenClawDatabaseSchemas(
    {
      env: options.env,
      onAgentInspection: options.onAgentInspection,
      takeStateSchemaReader: options.takeStateSchemaReader,
      onRegisteredAgentDatabases: options.onRegisteredAgentDatabases,
      verifyCurrentSchemaShape: true,
      ...(options.config
        ? {
            agentAdmissionConfig: options.config,
            configuredAgentDatabaseTargets: [],
            ...resolveConfiguredAgentDatabaseCandidates(options.config, { env: options.env }),
          }
        : {}),
      ...(options.operation === "gateway-startup"
        ? { requireStartupMigrationReadiness: true }
        : {}),
      ...(options.operation === "gateway-startup" || options.operation === "gateway-restart"
        ? { skipCorruptAgentStores: true }
        : {}),
      ...(options.operation === "doctor"
        ? {
            configuredAgentDatabaseTargets: options.configuredAgentDatabaseTargets,
            inspectHeldAgentDatabaseTargets: options.configuredAgentDatabaseTargets.filter(
              (target) =>
                !options.config || !canIsolateAgentDatabase(options.config, target.agentId),
            ),
          }
        : {}),
    },
    options.operation === "doctor" ? "maintenance" : "runtime",
  );
  const failures: unknown[] = [];
  const canary = getAgentDatabaseStartupAdmission()?.updateCanary;
  const refusals = new Map(
    [
      ...(canary ? listAgentDatabaseAdmissionRefusals({ env: options.env }) : []),
      ...(schemas.agentRefusals ?? []),
    ].map((refusal) => [[refusal.agentId, ...refusal.paths, refusal.reason].join("\0"), refusal]),
  );
  for (const refusal of refusals.values()) {
    if (refusal.code === "agent-database-held") {
      continue;
    }
    const error = new AgentDatabaseAdmissionError(refusal);
    const corrupt = isAgentDatabaseCorruptionRefusal(refusal);
    if (
      !options.config ||
      (corrupt &&
        (canary ||
          (options.operation !== "gateway-startup" &&
            !canIsolateAgentDatabase(options.config, refusal.agentId)))) ||
      ((refusal.code === "agent-database-ownership-mismatch" ||
        (options.operation === "gateway-startup" &&
          refusal.code !== "agent-database-inspection-pending")) &&
        !corrupt &&
        !canIsolateAgentDatabase(options.config, refusal.agentId))
    ) {
      failures.push(error);
    }
  }
  if (schemas.incompatible.length > 0) {
    failures.push(
      new OpenClawDatabaseSchemaPreflightError(schemas.incompatible, {
        operation: options.operation,
      }),
    );
  }
  if (schemas.indeterminate.length > 0) {
    failures.push(
      createIndeterminateDatabaseReadinessError(
        schemas.indeterminate,
        options.operation,
        indeterminateCauses,
      ),
    );
  }
  if (failures.length > 0) {
    throw failures.length === 1
      ? failures[0]
      : new AggregateError(failures, failures.map((error) => formatErrorMessage(error)).join("\n"));
  }
  if (options.operation === "gateway-startup") {
    recordAgentDatabaseAdmissions(schemas.agentRefusals ?? [], {
      env: options.env,
      source: "startup",
    });
  }
  if (options.operation === "doctor") {
    for (const publication of schemas.deferredSchemaPublications ?? []) {
      options.onDeferredSchemaPublication?.(publication);
    }
    options.onVerified?.(schemas);
  }
}

export async function preflightOpenClawDatabaseSchemas(
  inputOptions: OpenClawDatabasePreflightOptions,
  purpose: AgentDeletionJournalPurpose = "maintenance",
): Promise<OpenClawDatabaseSchemaPreflight> {
  const startedAt = performance.now();
  const options = isArtifactPreservingStateRead("agent")
    ? { ...inputOptions, preserveSourceArtifacts: true }
    : inputOptions;
  options.signal?.throwIfAborted();
  const supportedVersions = options.supportedVersions ?? {
    state: OPENCLAW_STATE_SCHEMA_VERSION,
    agent: OPENCLAW_AGENT_SCHEMA_VERSION,
  };
  const result: OpenClawDatabaseSchemaPreflight = { incompatible: [], indeterminate: [] };
  const startup = options.requireStartupMigrationReadiness
    ? getAgentDatabaseStartupAdmission()
    : undefined;
  const admissionConfig = options.agentAdmissionConfig;
  const admittedAgentIds = new Set(
    admissionConfig
      ? [
          ...listConfiguredSessionStoreAgentIds(admissionConfig),
          ...listGatewayOwnedAgentIds(admissionConfig),
        ]
      : [],
  );
  const scheduling = startup?.scheduling(
    options.env,
    admissionConfig
      ? (options.configuredAgentDatabaseCandidatePaths ??
          resolveConfiguredAgentDatabaseCandidatePaths(admissionConfig, { env: options.env }))
      : [],
    admittedAgentIds,
  );
  let prestartedReader: ReturnType<typeof createAgentSchemaInspectionWorker> | undefined;
  await using readerCustody = {
    take(this: void) {
      const reader = prestartedReader;
      prestartedReader = undefined;
      return reader;
    },
    async [Symbol.asyncDispose]() {
      await prestartedReader?.[Symbol.asyncDispose]();
    },
  };
  if (
    options.requireStartupMigrationReadiness &&
    options.scope !== "state" &&
    getDatabaseEngineInput("agent")
  ) {
    prestartedReader = createAgentSchemaInspectionWorker();
    prestartedReader.prestart(
      scheduling && options.signal
        ? AbortSignal.any([scheduling.signal, options.signal])
        : (scheduling?.signal ?? options.signal),
    );
  }
  const prepareSchemaHeader = startup?.prepareSchemaHeaders(options.env);
  const preparedStartup =
    options.reuseStartupSchemaPreparation &&
    !options.requireStartupMigrationReadiness &&
    !options.verifyCurrentSchemaShape &&
    !options.openStateSchemaReadAdmission
      ? getAgentDatabaseStartupAdmission()
      : undefined;
  const assertPreparedStateSchema = preparedStartup?.takePreparedStateSchema(options.env);
  const readPreparedSchemaHeader = preparedStartup?.takePreparedSchemaHeaders(options.env);
  const refusalOwner = startup ?? preparedStartup;
  const priorRefusals = refusalOwner?.captureRefusals(options.env);
  const statePath = nodePath.resolve(resolveOpenClawStateSqlitePath(options.env));
  let registeredDatabases: { agentId: string; path: string }[] = [];
  let deletionJournal: AgentDeletionJournalDisposition = {
    status: "unavailable",
    cause: "missing",
    reason: "shared state database missing",
  };
  let stateDatabase: DatabaseSync | undefined;
  let closeStateSchemaReadAdmission: (() => void) | undefined;
  let stateSnapshot: Awaited<ReturnType<typeof prepareSqliteReadOnlyLocation>> | undefined;
  const stateInspectionErrors: unknown[] = [];
  const statePresence = inspectDatabaseCandidatePresence(statePath);
  if (statePresence.status === "indeterminate") {
    result.indeterminate.push({ kind: "state", path: statePath, reason: statePresence.reason });
    return result;
  }
  try {
    if (statePresence.status === "present") {
      if (getDatabaseEngineInput("state")) {
        const read = await executeExistingOpenClawStateRead(
          { env: options.env },
          {
            type: "stateBootstrap.inspect",
            input: {
              pathname: statePath,
              supportedVersion: supportedVersions.state,
              purpose,
              scope: options.scope,
            },
          },
          { signal: options.signal, current: true, live: options.inspectStateInPlace },
        );
        if (!read) {
          throw new Error("Shared state disappeared during PostgreSQL startup admission");
        }
        Object.assign(result, read.inspection.schemas);
        registeredDatabases = read.inspection.registeredDatabases ?? [];
        deletionJournal = read.inspection.deletionJournal ?? deletionJournal;
      } else {
        const activeSnapshot = await getActiveOpenClawStateDatabaseReadSnapshotAsync({
          env: options.env,
        });
        const assertStateSource = activeSnapshot ? undefined : assertPreparedStateSchema;
        const liveState =
          purpose === "runtime" &&
          (isLiveStateRead() ||
            (!getOpenClawDatabaseMaintenanceScope() && options.preserveSourceArtifacts !== true)) &&
          (!activeSnapshot || activeSnapshot.location === statePath);
        let stateLocation =
          activeSnapshot?.location ?? (liveState || assertStateSource ? statePath : undefined);
        options.signal?.throwIfAborted();
        const sidecars =
          stateLocation === undefined &&
          options.preferStateWalRead === true &&
          options.preserveSourceArtifacts !== false &&
          purpose === "maintenance" &&
          options.scope === "state"
            ? readSourceSidecars(realpathSync.native(statePath))
            : undefined;
        const preferStateWalRead = sidecars?.wal && sidecars.shm && !sidecars.journal;
        const input: StateSchemaInspectionInput = {
          pathname: statePath,
          supportedVersion: supportedVersions.state,
          requireStartupMigrationReadiness: options.requireStartupMigrationReadiness,
          verifyCurrentSchemaShape: options.verifyCurrentSchemaShape,
          scope: options.scope,
          inspectInPlace: options.inspectStateInPlace,
          purpose,
          ...(preferStateWalRead ? { preserveSourceArtifacts: true } : {}),
        };
        const inspectSource =
          options.inspectStateInPlace ||
          (stateLocation === undefined &&
            (options.preserveSourceArtifacts === false || preferStateWalRead));
        // Private snapshots hold no live database admission after the read completes.
        const pooledSnapshot =
          purpose === "runtime" &&
          !options.requireStartupMigrationReadiness &&
          !options.takeStateSchemaReader &&
          !options.openStateSchemaReadAdmission &&
          !assertStateSource &&
          !inspectSource &&
          !liveState;
        const reader =
          !assertStateSource &&
          !pooledSnapshot &&
          (purpose === "runtime" || inspectSource) &&
          (!options.requireStartupMigrationReadiness || liveState) &&
          !options.openStateSchemaReadAdmission
            ? (options.takeStateSchemaReader?.() ?? createAgentSchemaInspectionWorker())
            : undefined;
        if (liveState && options.requireStartupMigrationReadiness && !prestartedReader) {
          prestartedReader = reader;
        }
        await using _ = reader === prestartedReader ? undefined : reader;
        let inspection =
          reader && (inspectSource || liveState)
            ? await reader.inspectState(input, options.signal)
            : null;
        if (!inspection) {
          if (options.inspectStateInPlace) {
            throw new Error("Shared state could not be inspected in place");
          }
          if (stateLocation === undefined) {
            stateSnapshot = await prepareSqliteReadOnlyLocation(realpathSync.native(statePath), {
              preserveSourceArtifacts: options.preserveSourceArtifacts ?? true,
              allowLiveOwner: options.preserveSourceArtifacts !== false,
              signal: options.signal,
              requireCleanup: true,
              reuse: true,
            });
            stateLocation = stateSnapshot.location;
          }
          options.signal?.throwIfAborted();
          if (pooledSnapshot) {
            inspection = await inspectStateSchemaSnapshot(
              input,
              stateLocation,
              options.env ?? process.env,
              options.signal,
            );
          } else if (reader) {
            inspection = await reader.inspectState(input, options.signal, stateLocation);
          } else {
            stateDatabase = openNodeSqliteDatabase(stateLocation, {
              readOnly: true,
              timeout: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
            });
            closeStateSchemaReadAdmission = options.openStateSchemaReadAdmission?.(stateDatabase);
            const admittedDatabase = stateDatabase;
            assertStateSource?.();
            inspection =
              assertStateSource || stateLocation === statePath
                ? runSqliteDeferredTransactionSync(
                    admittedDatabase,
                    () => inspectStateDatabaseSchema(admittedDatabase, input),
                    { operationLabel: "state.schema-preflight" },
                  )
                : inspectStateDatabaseSchema(stateDatabase, input);
            assertStateSource?.();
          }
        }
        if (!inspection) {
          throw new Error("Missing state schema inspection result");
        }
        Object.assign(result, inspection.schemas);
        stateInspectionErrors.push(...inspection.inspectionErrors);
        inspection.schemas.indeterminate.forEach((row, index) => {
          const error = inspection.inspectionErrors[index];
          indeterminateCauses.set(
            row,
            options.requireStartupMigrationReadiness
              ? schemaRead.annotateStartupStateInspectionFailure(error, statePath, options.signal)
              : error,
          );
        });
        if (
          startup &&
          inspection.inspectionErrors.length === 0 &&
          inspection.schemas.incompatible.length === 0 &&
          inspection.schemas.indeterminate.length === 0 &&
          !inspection.schemas.pendingMigrations?.length
        ) {
          startup.recordStateSchemaPreparation(options.env);
        }
        if (options.scope === "state" || !inspection.deletionJournal) {
          return result;
        }
        registeredDatabases = inspection.registeredDatabases ?? [];
        deletionJournal = inspection.deletionJournal;
      }
    }
  } catch (error) {
    const failure = schemaRead.normalizeOpenClawStateSchemaReadError(error, statePath);
    stateInspectionErrors.push(failure);
    if (options.signal?.aborted || options.requireStartupMigrationReadiness) {
      throw schemaRead.annotateStartupStateInspectionFailure(failure, statePath, options.signal);
    }
    const row: IndeterminateOpenClawDatabase = {
      kind: "state",
      path: statePath,
      reason: formatErrorMessage(failure),
    };
    indeterminateCauses.set(row, failure);
    result.indeterminate.push(row);
    return result;
  } finally {
    await cleanupOpenClawStatePreflight({
      database: stateDatabase,
      closeAdmission: closeStateSchemaReadAdmission,
      snapshot: stateSnapshot,
      inspectionErrors: stateInspectionErrors,
    });
  }
  if (options.scope === "state") {
    return result;
  }
  const agentStartedAt = performance.now();
  const { candidates, configuredTargets, isRetainedPath, failures, preparedDiscovery } =
    collectAgentDatabasePreflightTargets({
      ...options,
      registeredDatabases,
      deletionJournal,
      purpose,
    });
  const recordRecoveryFailure = (pathname: string, reason: string) => {
    preparedDiscovery?.discovery.failures.push({ path: pathname, reason });
  };
  for (const failure of failures) {
    result.indeterminate.push({ kind: "agent", ...failure });
  }
  const { admissionTargets, inspectionTargets } = selectAgentDatabaseInspectionTargets(
    { ...options, purpose },
    candidates,
    configuredTargets,
  );
  const held = new Map<string, Set<string>>();
  const liveTargets = inspectionTargets.filter((row) => {
    if (!row.held) {
      return true;
    }
    if (row.agentId) {
      const paths = held.get(row.agentId) ?? new Set<string>();
      paths.add(row.path);
      held.set(row.agentId, paths);
    }
    return false;
  });
  const skipCorrupt = options.skipCorruptAgentStores === true;
  const recordInspectionFailure = (
    row: { agentId?: string; path: string },
    inspection: OpenClawDatabaseSchemaPreflight,
    error: unknown,
  ): boolean => {
    const owner =
      skipCorrupt && admissionConfig && isSqliteCorruptionError(error)
        ? selectConfiguredAgentDatabaseOwner(
            resolveConfiguredAgentDatabaseTargets(admissionConfig, {
              env: options.env,
              registeredDatabases,
            }),
            nodePath.resolve(row.path),
            row.agentId,
          )
        : row.agentId;
    if (skipCorrupt && !owner && admissionConfig && isSqliteCorruptionError(error)) {
      skipUnownedAgentDatabaseCorruption(row.path, error, options.env);
      return true;
    }
    const refused =
      owner && skipCorrupt
        ? classifyAgentDatabaseFailure(owner, row.path, error, { env: options.env })
        : error;
    if (
      skipCorrupt &&
      refused instanceof AgentDatabaseAdmissionError &&
      isAgentDatabaseCorruptionRefusal(refused.refusal)
    ) {
      (inspection.agentRefusals ??= []).push(refused.refusal);
      return true;
    }
    if (startup?.recordInspectionFailure(row, inspection, error)) {
      return true;
    }
    if (
      !admissionTargets ||
      !admissionConfig ||
      options.requireStartupMigrationReadiness ||
      !row.agentId ||
      !canIsolateAgentDatabase(admissionConfig, row.agentId)
    ) {
      return false;
    }
    (inspection.agentRefusals ??= []).push(
      createAgentDatabaseInspectionRefusal({
        agentId: row.agentId,
        paths: [row.path],
        reason: formatErrorMessage(error),
        cause: error,
      }),
    );
    return true;
  };
  const stats = await preflightAgentDatabasesBounded(
    liveTargets,
    async (row, inspection, claimAgentTarget, inspectSchema) => {
      const agentPath = row.path;
      if (refusalOwner?.reuseRefusal(row, inspection, priorRefusals)) {
        return undefined;
      }
      const known = skipCorrupt && readAgentDatabaseCorruption(agentPath);
      if (known && recordInspectionFailure(row, inspection, known)) {
        return undefined;
      }
      const { presence } = row;
      if (presence.status === "indeterminate") {
        if (row.holdForDeletionRecovery) {
          recordRecoveryFailure(agentPath, presence.reason);
          return undefined;
        }
        if (!recordInspectionFailure(row, inspection, new Error(presence.reason))) {
          inspection.indeterminate.push({
            kind: "agent",
            path: agentPath,
            reason: presence.reason,
          });
        }
        return undefined;
      }
      let agentSnapshot: Awaited<ReturnType<typeof prepareSqliteReadOnlyLocation>> | undefined;
      let readSucceeded = false;
      try {
        const realAgentPath = realpathSync.native(agentPath);
        if (row.agentId === undefined && isRetainedPath(realAgentPath)) {
          return undefined;
        }
        if (!claimAgentTarget(realAgentPath, row.agentId)) {
          return undefined;
        }
        let schemaInspection: AgentSchemaInspection | null =
          readPreparedSchemaHeader?.(realAgentPath, supportedVersions.agent) ?? null;
        const recordPreparedSchemaHeader = prepareSchemaHeader?.(realAgentPath);
        const inspectOwnership =
          row.holdForDeletionRecovery ||
          (row.agentId !== undefined && admittedAgentIds.has(row.agentId));
        const schemaInput = {
          pathname: realAgentPath,
          agentId: row.agentId,
          env: options.env,
          supportedVersion: supportedVersions.agent,
          inspectOwnership,
          verifyCurrentSchemaShape: row.holdForDeletionRecovery
            ? false
            : options.verifyCurrentSchemaShape,
          requireStartupMigrationReadiness: row.holdForDeletionRecovery
            ? false
            : options.requireStartupMigrationReadiness,
        };
        schemaInspection ??= await inspectAgentSchemaInPlace(schemaInput, inspectSchema, {
          purpose,
          preserveSourceArtifacts: options.preserveSourceArtifacts,
          signal: options.signal,
        });
        if (!schemaInspection) {
          agentSnapshot = await prepareSqliteReadOnlyLocation(realAgentPath, {
            preserveSourceArtifacts: options.preserveSourceArtifacts ?? true,
            allowLiveOwner: options.preserveSourceArtifacts !== false,
            signal: options.signal,
            requireCleanup: true,
          });
          options.signal?.throwIfAborted();
          schemaInspection = await inspectSchema(
            schemaInput,
            options.signal,
            agentSnapshot.location,
          );
        }
        if (!schemaInspection) {
          throw new Error(`Agent database inspection returned no result: ${agentPath}`);
        }
        readSucceeded = !schemaInspection.failure && !schemaInspection.reason;
        const { version: agentVersion, writerAppVersion, agentSchemaMeta } = schemaInspection;
        const agentAdmissionVersion =
          purpose === "runtime" && options.supportedVersions === undefined
            ? (schemaInspection.minReader ?? agentVersion)
            : agentVersion;
        if (row.holdForDeletionRecovery) {
          recordAgentDatabaseRecoveryInspection(
            preparedDiscovery,
            agentPath,
            realAgentPath,
            schemaInspection,
          );
          return undefined;
        }
        if (agentAdmissionVersion <= supportedVersions.agent && inspectOwnership && row.agentId) {
          const refusal = inspectAgentDatabaseAdmission({
            agentId: row.agentId,
            path: agentPath,
            metadata: agentSchemaMeta ?? null,
          });
          if (refusal) {
            (inspection.agentRefusals ??= []).push(refusal);
            return undefined;
          }
        }
        if (agentVersion < supportedVersions.agent) {
          (inspection.pendingMigrations ??= []).push({
            kind: "agent",
            path: agentPath,
            ...(row.agentId !== undefined ? { agentId: row.agentId } : {}),
            foundVersion: agentVersion,
            supportedVersion: supportedVersions.agent,
          });
        }
        if (schemaInspection.failure && !schemaInspection.reason) {
          throw schemaInspection.failure;
        }
        if (schemaInspection?.reason) {
          if (startup || (admissionTargets && !options.requireStartupMigrationReadiness)) {
            throw schemaInspection.failure ?? new Error(schemaInspection.reason);
          }
          const failure: IndeterminateOpenClawDatabase = {
            kind: "agent",
            path: agentPath,
            reason: schemaInspection.reason,
            ...(options.requireStartupMigrationReadiness ? { agentId: row.agentId } : {}),
          };
          if (schemaInspection.failure) {
            indeterminateCauses.set(failure, schemaInspection.failure);
          }
          inspection.indeterminate.push(failure);
          return undefined;
        }
        if (agentAdmissionVersion > supportedVersions.agent) {
          const incompatible = {
            kind: "agent",
            path: agentPath,
            ...(row.agentId !== undefined ? { agentId: row.agentId } : {}),
            foundVersion: agentVersion,
            supportedVersion: supportedVersions.agent,
            ...(writerAppVersion ? { writerAppVersion } : {}),
            ...(schemaInspection.minReader !== undefined &&
            schemaInspection.minReader < agentVersion
              ? { readerFloor: schemaInspection.minReader }
              : {}),
          } as const;
          if (
            !admissionTargets ||
            !admissionConfig ||
            !row.agentId ||
            !canIsolateAgentDatabase(admissionConfig, row.agentId) ||
            !recordInspectionFailure(
              row,
              inspection,
              new OpenClawDatabaseSchemaPreflightError([incompatible]),
            )
          ) {
            inspection.incompatible.push(incompatible);
          }
        }
        recordPreparedSchemaHeader?.(schemaInspection);
        const journalPreparationPending =
          options.requireStartupMigrationReadiness &&
          !getDatabaseEngineInput("agent") &&
          resolvePathJournalPolicy(realAgentPath) === "rollback";
        if (schemaInspection.readReady && !journalPreparationPending) {
          (inspection.readReadyAgentPaths ??= []).push(realAgentPath);
        }
        return schemaInspection.preparationPending || journalPreparationPending
          ? "defer"
          : undefined;
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        if (row.holdForDeletionRecovery) {
          recordRecoveryFailure(agentPath, formatErrorMessage(error));
          return undefined;
        }
        if (recordInspectionFailure(row, inspection, error)) {
          return undefined;
        }
        if (options.requireStartupMigrationReadiness) {
          throw error;
        }
        const failure: IndeterminateOpenClawDatabase = {
          kind: "agent",
          path: agentPath,
          reason: formatErrorMessage(error),
        };
        indeterminateCauses.set(failure, error);
        if (row.agentId) {
          indeterminateAgentIds.set(failure, row.agentId);
        }
        inspection.indeterminate.push(failure);
      } finally {
        if (agentSnapshot) {
          let failure: { error: unknown } | undefined;
          try {
            if (!(await agentSnapshot.cleanupAsync())) {
              failure = {
                error: new Error(
                  `SQLite read-only worker snapshot cleanup failed: ${agentSnapshot.location}`,
                ),
              };
            }
          } catch (error) {
            if (
              !readSucceeded ||
              !deferSqliteSnapshotCleanupAfterRead(error, agentSnapshot.cleanupRoot)
            ) {
              failure = { error };
            }
          }
          if (failure && !recordInspectionFailure(row, inspection, failure.error)) {
            if (row.holdForDeletionRecovery) {
              recordRecoveryFailure(agentPath, formatErrorMessage(failure.error));
            } else {
              inspection.indeterminate.push({
                kind: "agent",
                path: agentPath,
                reason: formatErrorMessage(failure.error),
              });
            }
          }
        }
        if (readSucceeded && options.onAgentDatabaseChecked) {
          await options.onAgentDatabaseChecked(liveTargets.length);
        }
      }
      return undefined;
    },
    result,
    options.signal,
    scheduling,
    readerCustody.take,
  );
  if (preparedDiscovery) {
    options.onAgentDatabaseDiscovery?.(preparedDiscovery);
  }
  for (const [agentId, paths] of held) {
    (result.agentRefusals ??= []).push(createAgentDatabaseHeldRefusal(agentId, [...paths]));
  }
  stats.schemaProcessCount += prestartedReader?.processCount ?? 0;
  options.onAgentInspection?.({
    ...stats,
    statePreflightMs: agentStartedAt - startedAt,
    agentPreflightMs: performance.now() - agentStartedAt,
  });
  options.onRegisteredAgentDatabases?.(registeredDatabases);
  return result;
}
