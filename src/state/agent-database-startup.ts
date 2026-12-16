import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { formatErrorMessage } from "../infra/errors.js";
import { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { retryAsync } from "../infra/retry.js";
import {
  getOrLoadSqliteDatabaseAdmissionForPath,
  prepareSqliteDatabaseAdmission,
  readSqliteDatabaseCleanClose,
  readSqliteDatabaseIntegrityVerification,
} from "../infra/sqlite-database-admission.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { readSqliteIntegrityFileIdentity } from "../infra/sqlite-file-generation.js";
import { withSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker.js";
import { schemaAdmission } from "../infra/sqlite-schema-admission.js";
import {
  assertExistingDatabaseIdentity,
  readDatabasePathIdentitySync,
} from "../infra/sqlite-worker-identity.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { assertionSucceeds } from "../shared/assertion.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { createPermitPool } from "../shared/permit-pool.js";
import {
  AgentDatabaseSchemaAdmissionChangedError,
  AgentDatabaseStartupPublicationError,
} from "./agent-database-admission-error.js";
import {
  AgentDatabaseAdmissionError,
  createAgentDatabaseDeletionRefusal,
  createAgentDatabaseInspectionRefusal,
  failPendingAgentDatabase,
  isAgentDatabasePreparationRetryable,
  listAgentDatabaseAdmissionRefusals,
  preparePendingAgentDatabase,
  preparePendingAgentDatabaseRead,
  publishPendingAgentDatabaseReadAdmission,
  readAgentDatabaseAdmissionRefusal,
  type AgentDatabaseAdmissionRefusal,
} from "./agent-database-admission.js";
import { withAgentDatabasePreparationContext } from "./agent-database-preparation-context.js";
import {
  prepareAgentDatabaseStartupVerification,
  createAgentDatabaseRuntimeIntegrityObserver,
} from "./agent-database-startup-integrity.js";
import {
  createAgentDatabaseStartupObservation,
  startAgentDatabasePreparationProgress,
  recoveryTiming,
} from "./agent-database-startup-observation.js";
import type {
  PreparedSchemaHeader,
  PreparedSchemaHeaders,
  PendingAgentDatabaseInspection as PendingInspection,
  AgentDatabaseStartupActivation as Activation,
  AgentDatabaseStartupPreparationPhase as PreparationPhase,
  AgentRestartInputRecovery,
  PendingAgentDatabaseRecovery as PendingRecovery,
} from "./agent-database-startup.types.js";
import { readAgentDeletionJournalStatusInWorker } from "./agent-deletion-journal.read.js";
import {
  AGENT_DATABASE_PREFLIGHT_CONCURRENCY,
  AGENT_DATABASE_PREPARATION_CONCURRENCY,
  OPENCLAW_AGENT_SCHEMA_VERSION,
} from "./openclaw-agent-db-contract.js";
import {
  createOpenClawAgentDatabasePathMatcher,
  includesOpenClawAgentDatabasePath,
} from "./openclaw-agent-db.paths.js";
import type { OpenClawDatabaseSchemaPreflight } from "./openclaw-database-preflight.types.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { withStateStartupVerification } from "./openclaw-state-startup-verification.js";

const log = createSubsystemLogger("state/agent-admission");
const startupAdmission = new AsyncLocalStorage<AgentDatabaseStartupAdmission>();

type SessionImportTarget = { agentId: string; storePath: string; sqlitePath: string };

export class AgentDatabaseStartupSupersededError extends Error {
  constructor(agentId: string, subject: "startup" | "secrets") {
    super(`Agent ${agentId} ${subject} preparation was superseded`);
    this.name = "AgentDatabaseStartupSupersededError";
  }
}

class AgentDatabaseStartupAdmission {
  constructor(
    private readonly deferInspections = true,
    private readonly requiredAgentId?: string,
  ) {}

  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly activation = createDeferredCore<Activation | undefined>();
  private readonly work = new Set<Promise<unknown>>();
  private readonly pending = new Map<string, PendingRecovery>();
  private readonly verifying = createPermitPool(2);
  private readonly deferredSessionImports = new Map<string, () => void>();
  readonly observation = createAgentDatabaseStartupObservation(
    this.pending,
    this.signal,
    createAgentDatabaseRuntimeIntegrityObserver(
      this.signal,
      this.activation.promise,
      this.verifying,
      (work) => this.track(work),
    ),
  );
  private adopted = false;
  private activated = false;
  private stopped = false;
  private stopping?: Promise<void>;
  private publication: Promise<void> = Promise.resolve();
  private publishingAgentId?: string;
  private progressTimer?: ReturnType<typeof setInterval>;
  private readonly opening = createPermitPool(AGENT_DATABASE_PREFLIGHT_CONCURRENCY);
  private readonly migrating = createPermitPool(AGENT_DATABASE_PREPARATION_CONCURRENCY);
  private readonly journalReads = createPermitPool(8);
  private preparedSchemaHeaders?: PreparedSchemaHeaders;

  get isStopped(): boolean {
    return this.stopped;
  }

  prepareSchemaHeaders(env: NodeJS.ProcessEnv) {
    const prepared: PreparedSchemaHeaders = {
      statePath: resolveOpenClawStateSqlitePath(env),
      headers: new Map(),
    };
    this.preparedSchemaHeaders = prepared;
    return (pathname: string) => (header: PreparedSchemaHeader) => {
      if (
        !this.stopped &&
        this.preparedSchemaHeaders === prepared &&
        header.version >= OPENCLAW_AGENT_SCHEMA_VERSION &&
        (header.minReader ?? header.version) <= OPENCLAW_AGENT_SCHEMA_VERSION
      ) {
        prepared.headers.set(pathname, header);
      }
    };
  }

  takePreparedSchemaHeaders(env: NodeJS.ProcessEnv) {
    const prepared = this.preparedSchemaHeaders;
    this.preparedSchemaHeaders = undefined;
    return (pathname: string, supportedVersion: number) => {
      const header = prepared?.headers.get(pathname);
      return !this.stopped &&
        prepared?.statePath === resolveOpenClawStateSqlitePath(env) &&
        header !== undefined &&
        header.version >= supportedVersion &&
        (header.minReader ?? header.version) <= supportedVersion
        ? header
        : undefined;
    };
  }

  recordStateSchemaPreparation(env: NodeJS.ProcessEnv): void {
    const prepared = this.preparedSchemaHeaders;
    if (this.stopped || prepared?.statePath !== resolveOpenClawStateSqlitePath(env)) {
      return;
    }
    const schema = getOrLoadSqliteDatabaseAdmissionForPath(
      prepared.statePath,
      schemaAdmission,
      () => undefined,
    );
    const identity = prepareSqliteDatabaseAdmission(prepared.statePath);
    if (schema && identity) {
      prepared.state = { identity, schemaAdmissionId: schema.admissionId };
    }
  }

  hasPreparedStateSchema(): boolean {
    return this.preparedSchemaHeaders?.state !== undefined;
  }

  takePreparedStateSchema(env: NodeJS.ProcessEnv): (() => void) | undefined {
    const prepared = this.preparedSchemaHeaders;
    const state = prepared?.state;
    if (!prepared || !state || prepared.statePath !== resolveOpenClawStateSqlitePath(env)) {
      return undefined;
    }
    const assertCurrent = () => {
      const schema = getOrLoadSqliteDatabaseAdmissionForPath(
        prepared.statePath,
        schemaAdmission,
        () => undefined,
      );
      if (
        this.stopped ||
        prepareSqliteDatabaseAdmission(prepared.statePath) !== state.identity ||
        schema?.admissionId !== state.schemaAdmissionId
      ) {
        throw new Error("Prepared startup state schema changed before source inspection");
      }
    };
    return assertionSucceeds(assertCurrent) ? assertCurrent : undefined;
  }

  get pendingPreparation(): Promise<unknown> | undefined {
    return this.work.size > 0 ? Promise.allSettled(this.work) : undefined;
  }

  readonly waitForAgentPreparation = this.observation.waitForAgentPreparation;

  track(work: Promise<unknown>): void {
    this.work.add(work);
    const settled = () => this.work.delete(work);
    void work.then(settled, settled);
  }

  hasDeferredSessionImport(
    env: NodeJS.ProcessEnv,
    agentId: string,
    storePath: string,
    sqlitePath: string,
  ): boolean {
    const assertCurrent = this.deferredSessionImports.get(
      JSON.stringify([resolveOpenClawStateSqlitePath(env), agentId, storePath, sqlitePath]),
    );
    return assertCurrent !== undefined && assertionSucceeds(assertCurrent);
  }

  deferSessionImport<T>(
    env: NodeJS.ProcessEnv,
    targets: readonly SessionImportTarget[],
    unverified: readonly SessionImportTarget[],
    run: (
      targets: readonly SessionImportTarget[],
      authority: { assertCurrent: () => void },
    ) => Promise<T>,
    settle: (reports: readonly T[], authority: { assertCurrent: () => void }) => Promise<void>,
  ): void {
    const statePath = resolveOpenClawStateSqlitePath(env);
    const assertPaths = new Map(
      targets.map((target) => {
        const { agentId, storePath, sqlitePath } = target;
        const identity = readDatabasePathIdentitySync(sqlitePath);
        const assertCurrent = () => {
          this.signal.throwIfAborted();
          if (identity.key.startsWith("file:")) {
            assertExistingDatabaseIdentity(sqlitePath, identity.key, identity.birthtime);
          }
        };
        assertCurrent();
        return [
          target,
          { key: JSON.stringify([statePath, agentId, storePath, sqlitePath]), assertCurrent },
        ] as const;
      }),
    );
    for (const { key, assertCurrent } of assertPaths.values()) {
      this.deferredSessionImports.set(key, assertCurrent);
    }
    const releaseTargets = (released: readonly SessionImportTarget[]) => {
      for (const target of released) {
        const registration = assertPaths.get(target);
        if (
          registration &&
          this.deferredSessionImports.get(registration.key) === registration.assertCurrent
        ) {
          this.deferredSessionImports.delete(registration.key);
        }
      }
    };
    const groups = new Map<string, SessionImportTarget[]>();
    for (const target of targets) {
      const directory = path.dirname(target.storePath);
      const group = groups.get(directory);
      if (group) {
        group.push(target);
      } else {
        groups.set(directory, [target]);
      }
    }
    const needsVerification = new Set(unverified);
    this.track(
      runInDetachedAsyncContext(async () => {
        const warnPending = (error: unknown) => {
          if (!this.signal.aborted) {
            log.warn(`Legacy session import remains pending: ${formatErrorMessage(error)}`);
          }
        };
        try {
          const activation = await this.activation.promise;
          if (!activation?.verifyIntegrity || this.stopped) {
            return;
          }
          await racePromiseWithAbortSignal(activation.preparationReady, this.signal);
          const owner = captureGatewayStateOwner(statePath);
          if (owner?.role !== "gateway") {
            throw new Error("Gateway state ownership is unavailable");
          }
          const assertGatewayCurrent = () => {
            this.signal.throwIfAborted();
            owner.assertCurrent();
            if (!activation.isCurrent()) {
              throw new Error("Gateway no longer owns the pending session import");
            }
          };
          assertGatewayCurrent();
          const ready = racePromiseWithAbortSignal(
            activation.waitForPostReadyWork?.() ?? Promise.resolve(),
            this.signal,
          );
          let imports = Promise.resolve();
          const runGroup = async (group: readonly SessionImportTarget[]) => {
            const selected = group.filter((target) => needsVerification.has(target));
            const assertCurrent = () => {
              assertGatewayCurrent();
              for (const target of group) {
                assertPaths.get(target)?.assertCurrent();
              }
            };
            assertCurrent();
            await Promise.all([
              ready,
              ...selected.map(async ({ agentId, sqlitePath }) => {
                const verification = prepareAgentDatabaseStartupVerification(
                  {
                    agentId,
                    paths: [sqlitePath],
                    env,
                    signal: this.signal,
                    configurationBound: false,
                  },
                  activation,
                  this.verifying,
                );
                await this.waitForAgentPreparation(agentId, { env });
                assertCurrent();
                await verification?.verify();
              }),
            ]);
            const work = imports.then(() => {
              assertCurrent();
              if (
                selected.some(
                  ({ sqlitePath }) => !readSqliteDatabaseIntegrityVerification(sqlitePath),
                )
              ) {
                throw new Error("Agent database integrity verification did not complete");
              }
              return run(group, { assertCurrent });
            });
            imports = work.then(
              () => {},
              () => {},
            );
            return await work;
          };
          const reports = await Promise.allSettled(
            [...groups.values()].map((group) =>
              runGroup(group).catch((error: unknown) => {
                releaseTargets(group);
                warnPending(error);
                throw error;
              }),
            ),
          );
          const completed = reports.flatMap((result) =>
            result.status === "fulfilled" ? [result.value] : [],
          );
          if (completed.length === reports.length) {
            assertGatewayCurrent();
            await settle(completed, { assertCurrent: assertGatewayCurrent });
          }
        } catch (error) {
          warnPending(error);
        } finally {
          releaseTargets(targets);
        }
      }),
    );
  }

  scheduling(
    env: NodeJS.ProcessEnv,
    runtimePaths: readonly string[],
    runtimeAgentIds: ReadonlySet<string>,
  ) {
    const samePath = createOpenClawAgentDatabasePathMatcher();
    return {
      signal: this.signal,
      canDefer: (target: PendingInspection["target"]) =>
        this.deferInspections &&
        target.agentId !== undefined &&
        target.agentId !== this.requiredAgentId &&
        runtimeAgentIds.has(target.agentId) &&
        includesOpenClawAgentDatabasePath(runtimePaths, target.path, samePath),
      cleanClose: (target: PendingInspection["target"]) => {
        try {
          return readSqliteDatabaseCleanClose(target.path);
        } catch {
          return false;
        }
      },
      track: (work: Promise<unknown>) => this.track(work),
      defer: (inspections: PendingInspection[], reason: string) =>
        this.defer({ env, inspections, reason }),
    };
  }

  recordInspectionFailure(
    target: PendingInspection["target"],
    inspection: OpenClawDatabaseSchemaPreflight,
    error: unknown,
  ): boolean {
    this.signal.throwIfAborted();
    if (!target.agentId) {
      return false;
    }
    (inspection.agentRefusals ??= []).push(
      createAgentDatabaseInspectionRefusal({
        agentId: target.agentId,
        paths: [target.path],
        reason: formatErrorMessage(error),
        cause: error,
      }),
    );
    return true;
  }

  captureRefusals(env: NodeJS.ProcessEnv): ReadonlyMap<string, AgentDatabaseAdmissionRefusal> {
    return new Map(
      listAgentDatabaseAdmissionRefusals({ env })
        .filter((refusal) => this.pending.get(refusal.agentId)?.refusal === refusal)
        .map((refusal) => [refusal.agentId, refusal]),
    );
  }

  reuseRefusal(
    target: PendingInspection["target"],
    inspection: OpenClawDatabaseSchemaPreflight,
    priorRefusals?: ReadonlyMap<string, AgentDatabaseAdmissionRefusal>,
  ): boolean {
    const refusal = target.agentId && priorRefusals?.get(target.agentId);
    if (!refusal || !includesOpenClawAgentDatabasePath(refusal.paths, target.path)) {
      return false;
    }
    (inspection.agentRefusals ??= []).push(refusal);
    return true;
  }

  defer(params: {
    env: NodeJS.ProcessEnv;
    inspections: readonly PendingInspection[];
    reason: string;
  }): AgentDatabaseAdmissionRefusal[] {
    this.signal.throwIfAborted();
    const env = cloneEnvWithPlatformSemantics(params.env);
    const grouped = new Map<string, PendingInspection[]>();
    for (const inspection of params.inspections) {
      const agentId = inspection.target.agentId;
      if (!agentId) {
        throw new Error(
          `Cannot defer a database without an agent owner: ${inspection.target.path}`,
        );
      }
      grouped.set(agentId, [...(grouped.get(agentId) ?? []), inspection]);
    }
    const refusals: AgentDatabaseAdmissionRefusal[] = [];
    for (const [agentId, inspections] of grouped) {
      const paths = [...new Set(inspections.map(({ target }) => target.path))];
      const refusal = createAgentDatabaseInspectionRefusal({
        agentId,
        paths,
        pending: true,
        reason: `Agent ${agentId} has not completed startup inspection and preparation. ${params.reason}`,
      });
      const startedAt = performance.now();
      const completion = createDeferredCore();
      const readReady = createDeferredCore();
      const inputReady = createDeferredCore();
      const recovery: PendingRecovery = {
        refusal,
        completion: completion.promise,
        readReady: readReady.promise,
        startedAt,
        phase: "inspection",
        phaseStartedAt: startedAt,
        phaseDurationsMs: {},
      };
      const finishInputs = () => {
        inputReady.resolve();
        if (this.pending.get(agentId) === recovery) {
          this.pending.delete(agentId);
        }
        if (this.pending.size === 0) {
          clearInterval(this.progressTimer);
          this.progressTimer = undefined;
        }
      };
      const phase = (name: PreparationPhase) => {
        const now = performance.now();
        recovery.phaseDurationsMs = recoveryTiming(recovery, now).phaseDurationsMs;
        recovery.phase = name;
        recovery.phaseStartedAt = now;
      };
      this.pending.set(agentId, recovery);
      this.progressTimer ??= startAgentDatabasePreparationProgress(
        this.pending,
        () => this.publishingAgentId,
      );
      refusals.push(refusal);
      log.info(refusal.reason, { agentId, paths });
      const witnesses = paths.map((pathname) => {
        try {
          return { pathname, identity: readSqliteIntegrityFileIdentity(pathname) };
        } catch (error) {
          return { pathname, error };
        }
      });
      const checked = Promise.allSettled(inspections.map(({ result }) => result));
      const work = runInDetachedAsyncContext(async () => {
        const preparation: {
          maintenance?: () => Promise<void>;
          recoverInputs?: AgentRestartInputRecovery;
          withdraw?: () => void;
        } = {};
        let revokeReadAdmission: (() => void) | undefined;
        let publicationComplete = createDeferredCore();
        const releasePublication = () => {
          if (this.publishingAgentId === agentId) {
            this.publishingAgentId = undefined;
          }
          publicationComplete.resolve();
        };
        let integrity: ReturnType<typeof prepareAgentDatabaseStartupVerification>;
        let preparedSuccessfully = false;
        try {
          const results = await checked;
          phase("activation");
          const activation = await this.activation.promise;
          if (!activation || this.stopped) {
            return;
          }
          const assertLifetimeCurrent = () => {
            this.signal.throwIfAborted();
            if (!activation.isCurrent() || this.pending.get(agentId) !== recovery) {
              throw new Error(`Gateway no longer owns preparation for agent ${agentId}`);
            }
          };
          const assertCurrent = () => {
            assertLifetimeCurrent();
            for (const witness of witnesses) {
              if (!witness.identity) {
                throw witness.error;
              }
              readSqliteIntegrityFileIdentity(witness.pathname, witness.identity);
            }
          };
          const capacityRetry = {
            attempts: 4,
            minDelayMs: 500,
            maxDelayMs: 8000,
            jitter: 0.2,
            sleep: (ms: number) => sleepWithAbort(ms, this.signal),
            shouldRetry: isAgentDatabasePreparationRetryable,
          };
          const assertNotDeleted = async () => {
            const deletion = await retryAsync(async () => {
              const release = await this.journalReads.acquire({ signal: this.signal });
              try {
                assertCurrent();
                return await readAgentDeletionJournalStatusInWorker(agentId, { env }, this.signal);
              } finally {
                release?.();
              }
            }, capacityRetry);
            assertCurrent();
            if (deletion !== "absent") {
              throw new AgentDatabaseAdmissionError(createAgentDatabaseDeletionRefusal(refusal));
            }
          };
          assertCurrent();
          for (const result of results) {
            if (result.status === "rejected") {
              throw result.reason;
            }
            const inspection = result.value;
            const inspectionRefusal = inspection.agentRefusals?.[0];
            if (inspectionRefusal) {
              throw new AgentDatabaseAdmissionError(inspectionRefusal);
            }
            if (
              inspection.incompatible.length ||
              inspection.indeterminate.length ||
              inspection.pendingMigrations?.length
            ) {
              throw new Error(
                inspection.indeterminate.map((entry) => entry.reason).join("; ") ||
                  `Agent ${agentId} database requires Doctor before preparation`,
              );
            }
          }
          const canReadBeforeOpen = inspections.every(({ target }, index) => {
            const result = results[index];
            return (
              result?.status === "fulfilled" &&
              includesOpenClawAgentDatabasePath(result.value.readReadyAgentPaths ?? [], target.path)
            );
          });
          phase("readiness");
          await racePromiseWithAbortSignal(activation.preparationReady, this.signal);
          assertCurrent();
          if (canReadBeforeOpen) {
            integrity = prepareAgentDatabaseStartupVerification(
              { agentId, paths, env, signal: this.signal },
              activation,
              this.verifying,
            );
          }
          const preparationOptions = { env, assertCurrent, signal: this.signal };
          await withSqliteReadOnlyWorkerScope(
            async () => {
              await assertNotDeleted();
              await preparePendingAgentDatabase(refusal, preparationOptions, async () => {
                await using prepared = new AsyncDisposableStack();
                const input = { agentId, paths, env, signal: this.signal, assertCurrent, phase };
                const publish = async (ifMissing = false) => {
                  if (ifMissing) {
                    publicationComplete = createDeferredCore();
                  }
                  phase("publication-wait");
                  const previous = this.publication;
                  this.publication = publicationComplete.promise;
                  try {
                    await racePromiseWithAbortSignal(previous, this.signal);
                    assertCurrent();
                    this.publishingAgentId = agentId;
                    for (let attempt = 1; ; attempt++) {
                      try {
                        const withdraw = await activation.publishAgent({ ...input, ifMissing });
                        preparation.withdraw = withdraw || preparation.withdraw;
                        break;
                      } catch (error) {
                        const superseded =
                          error instanceof AgentDatabaseStartupSupersededError ||
                          error instanceof AgentDatabaseSchemaAdmissionChangedError;
                        if (
                          (!superseded && !capacityRetry.shouldRetry(error)) ||
                          attempt >= capacityRetry.attempts
                        ) {
                          throw superseded
                            ? new AgentDatabaseStartupPublicationError(error)
                            : error;
                        }
                        log.warn("agent database startup publication interrupted; retrying", {
                          agentId,
                          attempt,
                        });
                        await capacityRetry.sleep(capacityRetry.minDelayMs * 2 ** (attempt - 1));
                        await assertNotDeleted();
                      }
                    }
                    phase("publication");
                    await assertNotDeleted();
                    if (activation.captureReadAdmission && !revokeReadAdmission) {
                      revokeReadAdmission = publishPendingAgentDatabaseReadAdmission(refusal, {
                        env,
                        paths: canReadBeforeOpen
                          ? results.flatMap((result) =>
                              result.status === "fulfilled"
                                ? (result.value.readReadyAgentPaths ?? [])
                                : [],
                            )
                          : paths,
                        assertCurrent: activation.captureReadAdmission({
                          ...input,
                          assertCurrent: assertLifetimeCurrent,
                        }),
                      });
                      releasePublication();
                      recovery.readReady = undefined;
                      readReady.resolve();
                    } else if (ifMissing) {
                      releasePublication();
                    }
                  } catch (error) {
                    if (!this.stopped) {
                      failPendingAgentDatabase(refusal, error, { env });
                    }
                    releasePublication();
                    throw error;
                  }
                };
                if (canReadBeforeOpen && activation.captureReadAdmission) {
                  await preparePendingAgentDatabaseRead(refusal, { env, assertCurrent }, publish);
                  log.info("agent database reads ready while writable inspection continues", {
                    agentId,
                    ...recoveryTiming(recovery),
                  });
                  runInDetachedAsyncContext(() =>
                    sessionChanges.emit({ all: true, scope: { agentId, topology: true } }),
                  );
                }
                const retryPreparation = async (run: () => Promise<void>) => {
                  let preparationAttempts = 0;
                  await retryAsync(
                    async () => {
                      if (preparationAttempts++ > 0) {
                        await assertNotDeleted();
                      }
                      assertCurrent();
                      await run();
                    },
                    {
                      ...capacityRetry,
                      onRetry: ({ attempt, err }) => {
                        const reason = isSqliteLockError(err) ? "locked" : "capacity reached";
                        log.warn(`agent database startup ${reason}; retrying preparation`, {
                          agentId,
                          phase: recovery.phase,
                          attempt,
                        });
                      },
                    },
                  );
                };
                await retryPreparation(async () => {
                  phase("open-wait");
                  const release = await this.opening.acquire({ signal: this.signal });
                  try {
                    assertCurrent();
                    phase("open");
                    const opened = await activation.openAgent(input);
                    if (opened) {
                      prepared.defer(() =>
                        racePromiseWithAbortSignal(
                          Promise.resolve(opened[Symbol.asyncDispose]()),
                          this.signal,
                        ),
                      );
                    }
                  } finally {
                    release?.();
                  }
                });
                await retryPreparation(async () => {
                  phase("migration-wait");
                  const releaseMigration = await this.migrating.acquire({ signal: this.signal });
                  try {
                    assertCurrent();
                    phase("migration");
                    const migrated = await startupAdmission.run(this, () =>
                      activation.migrateAgent(input),
                    );
                    preparation.maintenance = migrated ? migrated.maintain : undefined;
                    preparation.recoverInputs = migrated ? migrated.recoverInputs : undefined;
                    if (preparation.recoverInputs) {
                      this.observation.registerInputRecovery(agentId, {
                        sessions: preparation.recoverInputs.sessions,
                        prioritize: preparation.recoverInputs.prioritize,
                        deferred: preparation.recoverInputs.deferred,
                        completion: inputReady.promise,
                      });
                    }
                  } finally {
                    releaseMigration?.();
                  }
                });
                if (!revokeReadAdmission) {
                  await publish();
                } else {
                  await assertNotDeleted();
                  await publish(true);
                }
              });
            },
            { signal: this.signal, deadlineOwnedByCaller: true },
          );
          log.info("agent database recovered after background inspection and preparation", {
            agentId,
            paths,
            ...recoveryTiming(recovery),
          });
          preparedSuccessfully = true;
        } catch (error) {
          if (!this.stopped) {
            const reason = formatErrorMessage(error);
            failPendingAgentDatabase(refusal, error, { env });
            if (this.pending.get(agentId) === recovery) {
              preparation.withdraw?.();
            }
            log.warn("agent database remains degraded", {
              agentId,
              paths,
              reason,
              repairHint: readAgentDatabaseAdmissionRefusal(agentId, { env })?.repairHint,
              ...recoveryTiming(recovery),
            });
          }
        } finally {
          if (!preparedSuccessfully) {
            integrity?.revoke();
          }
          revokeReadAdmission?.();
          releasePublication();
          readReady.resolve();
          completion.resolve();
          if (
            !preparation.recoverInputs ||
            this.stopped ||
            readAgentDatabaseAdmissionRefusal(agentId, { env })
          ) {
            finishInputs();
          }
        }
        if (preparedSuccessfully && integrity) {
          this.track(runInDetachedAsyncContext(integrity.verify));
        }
        try {
          if (!readAgentDatabaseAdmissionRefusal(agentId, { env }) && !this.stopped) {
            if (preparation.recoverInputs) {
              phase("input-recovery");
              await preparation.recoverInputs.run();
            }
          }
        } catch (error) {
          if (!this.stopped) {
            log.warn("agent restart input recovery failed", {
              agentId,
              reason: formatErrorMessage(error),
            });
          }
        } finally {
          preparation.recoverInputs = undefined;
          finishInputs();
        }
        if (!readAgentDatabaseAdmissionRefusal(agentId, { env }) && !this.stopped) {
          try {
            await preparation.maintenance?.();
          } catch (error) {
            if (!this.stopped) {
              log.warn("agent database background maintenance failed", {
                agentId,
                reason: formatErrorMessage(error),
              });
            }
          }
        }
      });
      this.track(work);
    }
    return refusals;
  }

  adopt(): { stop: () => Promise<void> } {
    this.signal.throwIfAborted();
    if (this.adopted) {
      throw new Error("Agent database startup admission already belongs to a Gateway");
    }
    this.adopted = true;
    return { stop: () => this.stop() };
  }

  activate(activation: Activation): void {
    if (!this.adopted || this.stopped || this.activated) {
      return;
    }
    this.activated = true;
    this.activation.resolve(activation);
  }

  async releaseStartup(): Promise<void> {
    if (!this.adopted) {
      await this.stop();
    }
  }

  stop(): Promise<void> {
    return (this.stopping ??= (async () => {
      this.stopped = true;
      clearInterval(this.progressTimer);
      this.preparedSchemaHeaders = undefined;
      this.controller.abort(new Error("Gateway stopped during agent database inspection"));
      this.activation.resolve(undefined);
      while (this.work.size > 0) {
        await Promise.allSettled(this.work);
      }
    })());
  }
}

export function getAgentDatabaseStartupAdmission(): AgentDatabaseStartupAdmission | undefined {
  const scope = startupAdmission.getStore();
  return scope?.isStopped ? undefined : scope;
}

export async function withAgentDatabaseStartupAdmission<T>(
  run: (admission: AgentDatabaseStartupAdmission) => Promise<T>,
  options: { deferInspections?: boolean; requiredAgentId?: string } = {},
): Promise<T> {
  const admission =
    getAgentDatabaseStartupAdmission() ??
    new AgentDatabaseStartupAdmission(options.deferInspections, options.requiredAgentId);
  try {
    return await startupAdmission.run(admission, () =>
      withAgentDatabasePreparationContext(
        () => admission.observation,
        () => withStateStartupVerification(() => run(admission)),
      ),
    );
  } finally {
    await admission.releaseStartup();
  }
}
