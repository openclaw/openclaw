import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { isMainThread } from "node:worker_threads";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { captureRuntimeWorkerGenerationContext } from "../../infra/runtime-worker-generation.js";
import {
  assertExistingDatabaseIdentity,
  type DatabasePathIdentity,
} from "../../infra/sqlite-worker-identity.js";
import { getChildLogger } from "../../logging/logger.js";
import {
  GatewayDrainingError,
  getGatewayRestartDrainSignal,
  isGatewayRestartDrainError,
} from "../../process/gateway-work-admission.js";
import { observeSessionControllerProtectionReleases } from "../../sessions/session-controller.lifecycle.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "../../state/agent-database-admission-error.js";
import { captureAgentDatabaseAdmission } from "../../state/agent-database-admission.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import {
  isIncognitoOpenClawAgentSqlitePath,
  resolveOpenClawAgentSqlitePath,
} from "../../state/openclaw-agent-db.js";
import type { AgentDatabaseExecutionFileIdentity } from "../../state/openclaw-agent-execution-contract.js";
import {
  captureOpenClawAgentDatabaseExecutionAsync,
  supportsOpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution.js";
import {
  captureOpenClawDatabaseMaintenanceResource,
  getOpenClawDatabaseMaintenanceScope,
} from "../../state/openclaw-state-db-async-lifecycle.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { resolveStateDir } from "../state-dir.js";
import { readPreparedSessionEntryPublicationSource } from "./session-accessor.sqlite-entry-cache-publication-state.js";
import type {
  SqliteSessionReclamationPlan,
  SqliteSessionReclamationResult,
} from "./session-accessor.sqlite-lifecycle-types.js";
import {
  SESSION_ENTRY_MAINTENANCE_INTERVAL_MS,
  canDeferMaintenance,
  capturePendingSessionMaintenanceAgeChanges,
  logProtectedMaintenanceOverflow,
  observeSessionEntryMaintenanceAgeChanges,
  restartSessionMaintenanceAgeScan,
  updateSessionEntryMaintenanceAgeFact,
  type SessionEntryMaintenanceAgeFact,
} from "./session-accessor.sqlite-maintenance-age.js";
import {
  finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort,
  readSessionEntryMaintenanceAgeAfterWriterRelease,
  releaseSessionEntryMaintenanceExecution,
  type SessionEntryMaintenanceState,
} from "./session-accessor.sqlite-maintenance.js";
import { runSqliteSessionReclamation } from "./session-accessor.sqlite-reclamation-run.js";
import { SqliteReclamationInputsChangedError } from "./session-accessor.sqlite-reclamation-worker-diagnostics.js";
import { resolveSessionReclamationDatabaseOptions } from "./session-accessor.sqlite-reclamation.js";
import {
  toDatabaseOptions,
  type ResolvedSqliteReadScope,
} from "./session-accessor.sqlite-scope.js";
import { SqliteMutationWorkerRetiredError } from "./session-accessor.sqlite-worker-request.js";
import { assertMaintenancePreservationCompatible } from "./store-maintenance-preserve-snapshot.js";
import { prepareSessionMaintenancePreservation } from "./store-maintenance-preserve.js";
import { resolveMaintenanceConfig } from "./store-maintenance-runtime.js";
import {
  normalizeResolvedMaintenanceConfigInput,
  shouldRunSessionEntryMaintenance,
  shouldPreserveMaintenanceEntry,
  type ResolvedSessionMaintenanceConfigInput,
} from "./store-maintenance.js";

type SessionEntryMaintenanceRequest = {
  activeSessionKey: string;
  archiveDirectory: string;
  maintenanceConfig?: ResolvedSessionMaintenanceConfigInput;
  scope: Pick<ResolvedSqliteReadScope, "agentId" | "databaseAgentId" | "env" | "path">;
  skipMaintenance?: boolean;
  source?: AgentDatabaseExecutionFileIdentity;
  storePath: string;
};
type SessionEntryMaintenanceOwner = SessionEntryMaintenanceRequest &
  SessionEntryMaintenanceState & {
    key: string;
    storePaths: Set<string>;
    registerPaths(databasePath: string, storePath: string): void;
  };

const maintenanceByStore = new Map<string, SessionEntryMaintenanceOwner>();
const MAINTENANCE_WRITE_QUIET_MS = 1_000;
const MAX_MAINTENANCE_REJECTIONS = 3;
const MAX_AUTOMATIC_CAP_ENTRIES = 64;

/** Coalesce automatic logical maintenance outside ordinary entry-write latency. */
export function kickSessionEntryMaintenanceAfterWrite(
  params: SessionEntryMaintenanceRequest,
): void {
  const databasePath = resolveOpenClawAgentSqlitePath(toDatabaseOptions(params.scope));
  const key = params.source
    ? `file:${params.source.physicalIdentity}:${params.source.birthtime ?? ""}`
    : databasePath;
  const owner = maintenanceByStore.get(key);
  if (getGatewayRestartDrainSignal().aborted) {
    if (owner) {
      retireMaintenanceOwner(databasePath, owner);
    }
    return;
  }
  if (params.skipMaintenance) {
    return;
  }
  if (owner) {
    owner.activeSessionKeys.add(params.activeSessionKey);
    owner.registerPaths(databasePath, params.storePath);
    owner.maintenanceConfig = params.maintenanceConfig;
    owner.generation += 1;
    const maintenance = resolveOwnerMaintenance(owner);
    const fact = owner.ageFact;
    if (
      !owner.running &&
      fact &&
      canDeferMaintenance(fact, maintenance, owner.noCandidates) &&
      Date.now() < Math.min(fact.next.at, fact.recheckAt)
    ) {
      // Acknowledged activity cannot require a scan before this conservative deadline.
      owner.activeSessionKeys.clear();
      const nextAt = Math.min(fact.next.at, fact.recheckAt);
      if (nextAt - Date.now() < (owner.timerDeadlineMonotonicMs ?? Infinity) - performance.now()) {
        scheduleMaintenanceAt(databasePath, owner, nextAt);
      }
      return;
    }
    if (!owner.running) {
      if (owner.retryDelayMs !== undefined) {
        if (owner.rejections >= MAX_MAINTENANCE_REJECTIONS) {
          owner.rejections = 0;
        }
        scheduleMaintenanceAfterWriteQuiet(databasePath, owner);
      } else {
        scheduleImmediateMaintenance(databasePath, owner);
      }
    }
    return;
  }
  const env = cloneEnvWithPlatformSemantics(params.scope.env ?? process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const scope = { ...params.scope, env, path: databasePath };
  const options = toDatabaseOptions(scope);
  const assertAdmitted = captureAgentDatabaseAdmission(options.agentId, { env });
  const identity: DatabasePathIdentity | undefined = params.source && {
    key: `file:${params.source.physicalIdentity}`,
    canonicalPath: params.source.nativeLocation,
    birthtime: params.source.birthtime,
  };
  if (!identity && !isIncognitoOpenClawAgentSqlitePath(databasePath, options)) {
    return;
  }
  const storePaths = new Set<string>();
  const resourcePaths = new Set<string>();
  const maintenanceScope = getOpenClawDatabaseMaintenanceScope();
  const unregister: Array<() => void> = [];
  const created: SessionEntryMaintenanceOwner = {
    ...params,
    key,
    storePaths,
    registerPaths(path, storePath) {
      registerResourcePath(path);
      if (!storePaths.has(storePath)) {
        unregister.push(
          observeSessionControllerProtectionReleases(storePath, onProtectionReleased),
        );
        storePaths.add(storePath);
      }
    },
    scope,
    activeSessionKeys: new Set([params.activeSessionKey]),
    ageChanges: new Map(),
    readCustody: identity
      ? [
          {
            sourcePath: databasePath,
            candidates: [{ path: databasePath, physicalPath: identity.canonicalPath, identity }],
          },
        ]
      : undefined,
    captureExecution: async () =>
      isMainThread && supportsOpenClawAgentDatabaseExecution(options) && identity
        ? captureOpenClawAgentDatabaseExecutionAsync(options, {
            expectedIdentity: {
              kind: "file",
              physicalIdentity: identity.key.slice(5),
              birthtime: identity.birthtime,
              nativeLocation: identity.canonicalPath,
            },
          })
        : undefined,
    runInRuntimeGeneration: captureRuntimeWorkerGenerationContext(),
    assertCurrent: () => {
      assertAdmitted();
      created.execution?.assertCurrent();
      if (identity && (!isMainThread || !supportsOpenClawAgentDatabaseExecution(options))) {
        assertExistingDatabaseIdentity(databasePath, identity.key, identity.birthtime);
      }
    },
    generation: 1,
    running: false,
    rejections: 0,
  };
  maintenanceByStore.set(key, created);
  function registerResourcePath(resourcePath: string) {
    if (resourcePaths.has(resourcePath)) {
      return;
    }
    const unregisterResource = registerOpenClawAgentDatabaseAsyncResource({
      agentId: options.agentId,
      path: resourcePath,
      revoke: () => retireMaintenanceOwner(databasePath, created),
      close: async () => {
        retireMaintenanceOwner(databasePath, created);
        await created.retirement;
      },
    });
    unregister.push(unregisterResource);
    if (maintenanceScope) {
      created.maintenanceResource ??= captureOpenClawDatabaseMaintenanceResource(
        unregisterResource,
        maintenanceScope,
      );
    }
    resourcePaths.add(resourcePath);
  }
  function onProtectionReleased() {
    if (
      created.noCandidates ||
      (!created.running &&
        created.ageFact?.entryCount !== undefined &&
        !shouldRunSessionEntryMaintenance({
          entryCount: created.ageFact.entryCount,
          maxEntries: resolveOwnerMaintenance(created).maxEntries,
        }))
    ) {
      return;
    }
    if (!isMaintenanceOwnerCurrent(created)) {
      return;
    }
    created.generation += 1;
    created.rejections = 0;
    if (!created.running) {
      // Replace an age deadline, but keep an already coalesced quiet-window retry.
      if (created.retryDelayMs === undefined) {
        clearTimeout(created.timer);
        created.timer = undefined;
      }
      scheduleMaintenanceAfterWriteQuiet(databasePath, created);
    }
  }
  created.unregisterClose = () => unregister.forEach((release) => release());
  try {
    const drainListener = addAbortListener(getGatewayRestartDrainSignal(), () =>
      retireMaintenanceOwner(databasePath, created),
    );
    unregister.push(() => drainListener[Symbol.dispose]());
    created.registerPaths(databasePath, params.storePath);
    if (identity) {
      registerResourcePath(identity.canonicalPath);
      unregister.push(
        observeSessionEntryMaintenanceAgeChanges(identity.key.slice(5), (change) => {
          const previousFact = created.ageFact;
          created.ageFact = updateSessionEntryMaintenanceAgeFact(created.ageFact, change);
          const invalidated = previousFact !== undefined && created.ageFact === undefined;
          if (!created.ageFact) {
            created.noCandidates = false;
          }
          const previous = created.ageChanges.get(change.sessionKey);
          created.ageChanges.set(change.sessionKey, {
            ...change,
            previousEntry: previous ? previous.previousEntry : change.previousEntry,
          });
          const preserved =
            change.entry.preserved ??
            shouldPreserveMaintenanceEntry({
              key: change.sessionKey,
              entry: change.entry,
              preserveRecentMs: null,
            });
          const protectionReleased = change.previousEntry?.preserved && !preserved;
          if (!change.previousEntry || invalidated || protectionReleased) {
            const fact = created.ageFact;
            const resume =
              !created.running &&
              (invalidated ||
                (fact && Date.now() >= Math.min(fact.next.at, fact.recheckAt)) ||
                ((!created.noCandidates || !preserved) &&
                  fact?.entryCount !== undefined &&
                  shouldRunSessionEntryMaintenance({
                    entryCount: fact.entryCount,
                    maxEntries: fact.maintenance.maxEntries,
                  })));
            if (!preserved) {
              created.noCandidates = false;
            }
            if (resume) {
              if (created.retryDelayMs !== undefined) {
                if (created.rejections >= MAX_MAINTENANCE_REJECTIONS) {
                  created.rejections = 0;
                }
                scheduleMaintenanceAfterWriteQuiet(databasePath, created);
              } else {
                scheduleImmediateMaintenance(databasePath, created);
              }
            } else if (!created.running && fact && created.retryDelayMs === undefined) {
              scheduleMaintenanceAt(databasePath, created, Math.min(fact.next.at, fact.recheckAt));
            }
          }
        }),
      );
      unregister.push(
        sessionChanges.subscribeFacts((change) => {
          if (
            change.factsInvalidated !== true &&
            !("facts" in change && change.facts?.kind === "removed")
          ) {
            return;
          }
          const source = readPreparedSessionEntryPublicationSource(change);
          const storePath =
            "all" in change
              ? typeof change.scope === "object"
                ? change.scope.storePath
                : undefined
              : change.storePath;
          if (
            source.identity !== identity.key.slice(5) &&
            (!storePath || !resourcePaths.has(storePath))
          ) {
            return;
          }
          created.ageFact = undefined;
          created.noCandidates = false;
          created.generation += 1;
          if (!created.running) {
            scheduleImmediateMaintenance(databasePath, created);
          }
        }),
      );
    }
  } catch (error) {
    retireMaintenanceOwner(databasePath, created);
    throw error;
  }
  scheduleImmediateMaintenance(databasePath, created);
}

function resolveOwnerMaintenance(owner: SessionEntryMaintenanceOwner) {
  return owner.maintenanceConfig
    ? normalizeResolvedMaintenanceConfigInput(owner.maintenanceConfig)
    : resolveMaintenanceConfig();
}

function isMaintenanceOwnerCurrent(owner: SessionEntryMaintenanceOwner): boolean {
  if (getGatewayRestartDrainSignal().aborted || maintenanceByStore.get(owner.key) !== owner) {
    return false;
  }
  try {
    owner.maintenanceResource?.assertCurrent();
    owner.assertCurrent();
    return true;
  } catch {
    // Retired admission or a replaced pathname cannot authorize discretionary maintenance.
    return false;
  }
}

function retireMaintenanceOwner(databasePath: string, owner: SessionEntryMaintenanceOwner): void {
  if (owner.retirement) {
    return;
  }
  clearImmediate(owner.immediate);
  clearTimeout(owner.timer);
  if (maintenanceByStore.get(owner.key) === owner) {
    maintenanceByStore.delete(owner.key);
  }
  releaseSessionEntryMaintenanceExecution(databasePath, owner);
  // Keep close custody through finalization, including gaps between Worker requests.
  owner.retirement = (async () => {
    await owner.active;
    await owner.release;
    owner.unregisterClose?.();
  })();
  void owner.retirement.catch((error: unknown) =>
    getChildLogger({ subsystem: "session-sqlite" }).warn(
      "SQLite automatic maintenance could not retire",
      { error: formatErrorMessage(error, { includeCode: true }), path: databasePath },
    ),
  );
}

function scheduleImmediateMaintenance(
  databasePath: string,
  owner: SessionEntryMaintenanceOwner,
): void {
  clearTimeout(owner.timer);
  owner.timer = undefined;
  owner.retryDelayMs = undefined;
  owner.timerDeadlineMonotonicMs = undefined;
  owner.running = true;
  // Database maintenance outlives the writer's turn and carries its own admission.
  owner.immediate = runInDetachedAsyncContext(() =>
    setImmediate(() => {
      owner.immediate = undefined;
      startPendingMaintenance(databasePath, owner);
    }),
  );
}

function scheduleMaintenanceAt(
  databasePath: string,
  owner: SessionEntryMaintenanceOwner,
  nextAt: number,
): void {
  // Bound relative delays: Node clamps overflowed timeouts to 1 ms.
  const delayMs = Math.max(1, Math.min(SESSION_ENTRY_MAINTENANCE_INTERVAL_MS, nextAt - Date.now()));
  clearTimeout(owner.timer);
  owner.retryDelayMs = undefined;
  owner.running = false;
  owner.timerDeadlineMonotonicMs = performance.now() + delayMs;
  owner.timer = runInDetachedAsyncContext(() =>
    setTimeout(() => startPendingMaintenance(databasePath, owner), delayMs),
  );
  owner.timer.unref();
}

function scheduleMaintenanceAfterWriteQuiet(
  databasePath: string,
  owner: SessionEntryMaintenanceOwner,
): void {
  owner.running = false;
  if (owner.timer) {
    // Coalesce writes without letting sustained activity postpone this retry indefinitely.
    return;
  }
  owner.retryDelayMs = MAINTENANCE_WRITE_QUIET_MS * 2 ** Math.max(0, owner.rejections - 1);
  owner.timerDeadlineMonotonicMs = performance.now() + owner.retryDelayMs;
  owner.timer = runInDetachedAsyncContext(() =>
    setTimeout(() => startPendingMaintenance(databasePath, owner), owner.retryDelayMs),
  );
  owner.timer.unref();
}

function startPendingMaintenance(databasePath: string, owner: SessionEntryMaintenanceOwner): void {
  owner.timer = undefined;
  owner.retryDelayMs = undefined;
  owner.running = true;
  owner.timerDeadlineMonotonicMs = undefined;
  // Publish the join before a pass can synchronously retire itself.
  owner.active = Promise.resolve().then(async () => {
    if (!isMaintenanceOwnerCurrent(owner)) {
      return retireMaintenanceOwner(databasePath, owner);
    }
    // Keep command cleanup custody while automatic work uses the runtime worker path.
    const run = () =>
      owner.runInRuntimeGeneration(() => runPendingMaintenance(databasePath, owner));
    await (owner.maintenanceResource ? owner.maintenanceResource.runWorker(run) : run());
  });
}

async function runPendingMaintenance(
  databasePath: string,
  owner: SessionEntryMaintenanceOwner,
): Promise<void> {
  const isCurrent = () => isMaintenanceOwnerCurrent(owner);
  const hasCurrentNoCandidates = () =>
    owner.noCandidates === true &&
    owner.ageFact?.entryCount !== undefined &&
    isDeepStrictEqual(owner.ageFact.maintenance, resolveOwnerMaintenance(owner));
  const installAgeFact = (fact: SessionEntryMaintenanceAgeFact | undefined) => {
    owner.ageFact = fact;
    for (const change of owner.ageChanges.values()) {
      owner.ageFact = updateSessionEntryMaintenanceAgeFact(owner.ageFact, change);
    }
  };
  if (!isCurrent()) {
    return retireMaintenanceOwner(databasePath, owner);
  }
  const generation = owner.generation;
  const activeSessionKeys = new Set(owner.activeSessionKeys);
  owner.activeSessionKeys.clear();
  let nextMaintenanceAt: number | undefined = Infinity;
  let planningChanged = false;
  let finalized = false;
  let failed = false;
  let preservation: Awaited<ReturnType<typeof prepareSessionMaintenancePreservation>> | undefined;
  try {
    owner.execution ??= await owner.captureExecution();
    const maintenance = resolveOwnerMaintenance(owner);
    if (maintenance.mode === "warn") {
      return retireMaintenanceOwner(databasePath, owner);
    }
    const assertInputsCurrent = () => {
      if (!isCurrent()) {
        if (getGatewayRestartDrainSignal().aborted) {
          throw new GatewayDrainingError();
        }
        planningChanged = true;
        throw new SqliteReclamationInputsChangedError("SQLite automatic maintenance owner retired");
      }
    };
    const prepared = await prepareSessionMaintenancePreservation(
      owner.storePath,
      owner.scope,
      owner.storePaths,
    );
    preservation = prepared;
    assertInputsCurrent();
    const capturePreservation: typeof prepared.capture = (operation) => {
      try {
        return prepared.capture(operation);
      } catch (error) {
        planningChanged = true;
        throw error;
      }
    };
    const captureProtection = () => {
      owner.activeSessionKeys.forEach((key) => activeSessionKeys.add(key));
      return { activeSessionKeys: [...activeSessionKeys], preservation: capturePreservation() };
    };
    // A running pass keeps its captured policy; configuration changes apply to the next pass.
    const operation: Extract<SqliteSessionReclamationPlan, { kind: "maintenance-plan" }> & {
      input: { activeSessionKeys: string[] };
    } = {
      databaseOptions: resolveSessionReclamationDatabaseOptions(toDatabaseOptions(owner.scope)),
      kind: "maintenance-plan",
      materializedPlans: [],
      input: {
        ...captureProtection(),
        archiveDirectory: owner.archiveDirectory,
        maintenance,
        maxCapEntries: MAX_AUTOMATIC_CAP_ENTRIES,
        maxAgeEntries: MAX_AUTOMATIC_CAP_ENTRIES,
        storePath: owner.storePath,
      },
    };
    let noFinalization = true;
    let verifiedNextAt: number | undefined;
    // Physical close can retire the owner while archive finalization settles.
    while (isCurrent()) {
      operation.input.ageContinuation =
        restartSessionMaintenanceAgeScan(operation.input.ageContinuation, owner.ageChanges) ??
        operation.input.ageContinuation;
      const plannedChanges = capturePendingSessionMaintenanceAgeChanges(owner.ageChanges);
      operation.ageChanges = plannedChanges.changes;
      let planningConsumed = false;
      const consumePlanning = (completed: SqliteSessionReclamationResult) => {
        if (completed.kind !== "maintenance-plan") {
          return;
        }
        assertInputsCurrent();
        plannedChanges.acknowledge();
        installAgeFact(completed.ageFact);
        const plan = completed.value;
        owner.noCandidates =
          plan.archived === 0 &&
          plan.entryRemovals.length === 0 &&
          plan.stateDeletePlans.length === 0 &&
          plan.durableNoCandidates === true &&
          owner.generation === generation &&
          owner.ageChanges.size === 0 &&
          owner.ageFact?.entryCount !== undefined &&
          isDeepStrictEqual(owner.ageFact.maintenance, resolveOwnerMaintenance(owner));
        planningConsumed = true;
      };
      const result = await runSqliteSessionReclamation({
        diagnostics: { kind: "maintenance-plan" },
        retainedExecution: owner.execution,
        readCustody: owner.readCustody,
        assertCommitAllowed: assertInputsCurrent,
        // Consume the committed worker proof under FIFO; later observers retain invalidation ownership.
        onWorkerResult: consumePlanning,
        assertMaintenanceCommitAllowed(plans, retained) {
          assertInputsCurrent();
          try {
            // A late kick can protect an ancestor; the next writer refresh resolves that ancestry.
            if ([...owner.activeSessionKeys].some((key) => !activeSessionKeys.has(key))) {
              throw new SqliteReclamationInputsChangedError(
                "SQLite maintenance active keys changed",
              );
            }
            assertMaintenancePreservationCompatible(
              operation.input.preservation,
              capturePreservation(retained),
              plans,
            );
          } catch (error) {
            planningChanged = true;
            throw error;
          }
        },
        refreshMaintenanceProtection: () => {
          // Preparation can yield to foreground writes; commit checks only affected protection.
          assertInputsCurrent();
          return captureProtection();
        },
        plan: operation,
      });
      if (!planningConsumed) {
        // Doctor/native execution has no worker publication; its generation guard stays conservative.
        consumePlanning(result);
      }

      if (result.kind === "maintenance-plan-stale") {
        planningChanged = true;
        throw new SqliteReclamationInputsChangedError(
          "SQLite maintenance snapshot changed before commit",
        );
      }
      const plan = result.value;
      const noChanges = plan.archived === 0 && plan.entryRemovals.length === 0;
      noFinalization = noChanges && plan.stateDeletePlans.length === 0;
      verifiedNextAt = noChanges ? result.nextAt : undefined;
      const completed = noFinalization
        ? undefined
        : await finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort(
            owner.scope,
            [plan],
            {
              isCurrent,
              retainedExecution: owner.execution,
              readCustody: owner.readCustody,
            },
          );
      finalized = true;
      const ageContinuation =
        plan.ageContinuation ??
        restartSessionMaintenanceAgeScan(operation.input.ageContinuation, owner.ageChanges);
      if (ageContinuation) {
        // Protected or malformed rows still advance the scan. Every page releases FIFO.
        Object.assign(operation.input, { ageContinuation }, captureProtection());
        continue;
      }
      if (
        !completed?.capped ||
        (owner.ageFact?.entryCount !== undefined &&
          owner.ageFact.entryCount <= maintenance.maxEntries)
      ) {
        break;
      }
      // Each settled operation releases FIFO; finish this cap even below its high-water trigger.
      operation.input.forceMaintenance = true;
      Object.assign(operation.input, captureProtection());
    }
    // A deadline-probe retry cannot restore a completed pass's write protection.
    activeSessionKeys.clear();
    if (isCurrent() && owner.generation === generation) {
      nextMaintenanceAt = verifiedNextAt;
      if (!noFinalization) {
        const age = await readSessionEntryMaintenanceAgeAfterWriterRelease({
          databaseOptions: operation.databaseOptions,
          maintenance,
          ageChanges: owner.ageChanges,
          assertCurrent: assertInputsCurrent,
          retainedExecution: owner.execution,
          readCustody: owner.readCustody,
        });
        if (age.kind === "maintenance-plan-stale") {
          planningChanged = true;
          throw new SqliteReclamationInputsChangedError(
            "SQLite automatic maintenance age fact changed after no-op planning",
          );
        }
        installAgeFact(age.ageFact);
        nextMaintenanceAt = age.nextAt;
      }
      if (owner.ageChanges.size > 0 && !hasCurrentNoCandidates()) {
        planningChanged = true;
        throw new SqliteReclamationInputsChangedError(
          "SQLite automatic maintenance activity changed during age publication",
        );
      }
      logProtectedMaintenanceOverflow(databasePath, owner.ageFact, maintenance);
    }
    owner.rejections = 0;
    if (noFinalization && !owner.ageFact && isCurrent()) {
      // Unknown writes invalidate age facts; their due deadline must retain the quiet window.
      scheduleMaintenanceAfterWriteQuiet(databasePath, owner);
      return;
    }
    if (
      operation.input.activeSessionKeys.length > 0 &&
      !hasCurrentNoCandidates() &&
      (owner.ageFact?.entryCount === undefined ||
        shouldRunSessionEntryMaintenance({
          entryCount: owner.ageFact.entryCount,
          maxEntries: maintenance.maxEntries,
        })) &&
      isCurrent()
    ) {
      // An age-only read can omit the count; reconsider released write protection once.
      scheduleMaintenanceAfterWriteQuiet(databasePath, owner);
      return;
    }
  } catch (error) {
    failed = true;
    const log = getChildLogger({ subsystem: "session-sqlite" });
    const details = { error: formatErrorMessage(error, { includeCode: true }), path: databasePath };
    owner.noCandidates = false;
    if (planningChanged && isCurrent()) {
      if (finalized && owner.generation !== generation) {
        owner.rejections = 0;
        scheduleMaintenanceAfterWriteQuiet(databasePath, owner);
        return;
      }
      activeSessionKeys.forEach((key) => owner.activeSessionKeys.add(key));
      owner.rejections += 1;
      owner.running = false;
      owner.retryDelayMs = MAINTENANCE_WRITE_QUIET_MS;
      if (owner.rejections >= MAX_MAINTENANCE_REJECTIONS) {
        log.warn("SQLite automatic session maintenance paused after repeated input changes", {
          ...details,
          rejections: owner.rejections,
        });
      } else {
        scheduleMaintenanceAfterWriteQuiet(databasePath, owner);
      }
      return;
    }
    // Retirement can refuse new admission or cancel a retained request; independent failures stay visible.
    if (
      !isGatewayRestartDrainError(error) &&
      !(planningChanged && getGatewayRestartDrainSignal().aborted) &&
      !(
        owner.retirement &&
        (error instanceof AgentDatabaseExecutionAdmissionClosedError ||
          error instanceof SqliteMutationWorkerRetiredError)
      )
    ) {
      log.warn("SQLite automatic session maintenance failed", details);
    }
  } finally {
    preservation?.dispose();
    releaseSessionEntryMaintenanceExecution(databasePath, owner);
  }
  // Writes during finalization also coalesce behind the next quiet window.
  if (!isCurrent()) {
    return retireMaintenanceOwner(databasePath, owner);
  }
  const fact = failed ? undefined : owner.ageFact;
  if (fact && canDeferMaintenance(fact, resolveOwnerMaintenance(owner), owner.noCandidates)) {
    owner.activeSessionKeys.clear();
    nextMaintenanceAt = Math.min(fact.next.at, fact.recheckAt);
  } else if (owner.generation !== generation || owner.ageChanges.size > 0) {
    scheduleMaintenanceAfterWriteQuiet(databasePath, owner);
    return;
  }
  if (nextMaintenanceAt === undefined) {
    retireMaintenanceOwner(databasePath, owner);
  } else {
    scheduleMaintenanceAt(databasePath, owner, nextMaintenanceAt);
  }
}
