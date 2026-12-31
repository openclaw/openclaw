import type { Stats } from "node:fs";
import type { DirectoryIdentity } from "@openclaw/fs-safe/advanced";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { hasErrnoCode } from "../../infra/errno.js";
import type { Root } from "../../infra/fs-safe.js";
import { LruCache } from "../../infra/lru-cache.js";
import { throwSqliteLifecycleErrors } from "../../infra/sqlite-lifecycle-errors.js";
import type { SqliteWorkerCommand } from "../../infra/sqlite-worker-contract.js";
import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getSpawnBroker, runWithSpawnBroker } from "../../process/spawn-broker/context.js";
import {
  GatewayRetainedWorkScope,
  isAsyncWorkScopeActiveHere,
} from "../../shared/async-work-scope.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { registerOpenClawStatePathAsyncResource } from "../../state/openclaw-state-db-cache.js";
import {
  captureOpenClawStateReadWorkerContext,
  captureOpenClawStateWorkerContext,
} from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import type { SandboxWorkspaceAdmissionConfig } from "./config.js";
import type { SandboxContainerEngine } from "./container-engine.js";
import { withSandboxRegistryPublication } from "./registry-publication.js";
import type { SandboxRegistryCleanupOperations } from "./registry.kernel.js";
import type { SandboxRegistryEntry } from "./registry.types.js";

const lifetimes = new Map<string, ReturnType<typeof createLifetime>>();
const HOUSEKEEPING_INTERVAL_MS = 5 * 60 * 1000;
const log = createSubsystemLogger("sandbox");

export type SandboxPruneCursor = { afterContainerName?: string; dockerCleanupDeferred?: boolean };
type Housekeeping = (cursor: SandboxPruneCursor) => Promise<void>;

type RuntimeUseTarget =
  | { scopeKey: string; workspaceDir?: string }
  | { scopeKey?: string; workspaceDir: string };
type RuntimeSlot = {
  reservations: number;
  active: number;
  pruning?: Promise<void>;
  idle?: Deferred;
};
type EngineId = SandboxContainerEngine["id"];
export type WorkspaceAdmissionCheck = EngineId | `additional:${EngineId}` | "shared";
type WorkspaceAdmission = "private" | "shared" | "maintenance";
export type SandboxWorkspaceFileRoot = { root: Root; identity: DirectoryIdentity };
export type SandboxWorkspaceOwnership = {
  workspace: Pick<Stats, "uid" | "gid">;
  root: Pick<Stats, "uid" | "gid">;
};
type PreparedDirectory = {
  geometry: string;
  identity: DirectoryIdentity;
  fileRoot?: Root;
  ownership?: SandboxWorkspaceOwnership;
};

function workspaceSelectionKey(config: SandboxWorkspaceAdmissionConfig): string {
  return JSON.stringify([
    config.containerPrefix,
    config.browserPrefix,
    config.published && [config.published.containerPrefix, config.published.browserPrefix],
    process.env.DOCKER_HOST,
    process.env.DOCKER_CONTEXT,
    process.env.DOCKER_CONFIG,
    process.env.DOCKER_TLS_VERIFY,
    process.env.DOCKER_CERT_PATH,
    process.env.CONTAINER_HOST,
    process.env.CONTAINER_CONNECTION,
    process.env.CONTAINER_SSHKEY,
    process.env.CONTAINERS_CONF,
    process.env.CONTAINERS_STORAGE_CONF,
    process.env.XDG_RUNTIME_DIR,
  ]);
}

function createLifetime({ admission }: OpenClawStateWorkerContext) {
  const key = admission.identity.canonicalPath;
  const work = new GatewayRetainedWorkScope();
  const slots = new Map<string, RuntimeSlot>();
  const pruneCursor: SandboxPruneCursor = {};
  let workspaceChecks = new Set<WorkspaceAdmissionCheck>();
  let workspaceDirectories: LruCache<PreparedDirectory> | undefined;
  let workspaceInventoryComplete = false;
  let workspaceSelection: { key: string; publishedKey: string; pending: number } | undefined;
  let workspaceAdditionalSelection: string | undefined;
  let workspaceCheck:
    | {
        checks: readonly WorkspaceAdmissionCheck[];
        selectionSignal: AbortSignal;
        callerOwned: boolean;
        privatePrune: Promise<true | { error: unknown } | undefined>;
        result: Promise<{ error: unknown } | undefined>;
        assertCurrent: () => void;
      }
    | undefined;
  let workspaceController = new AbortController();
  let updateCanary = false;
  const resetWorkspaceSelection = (preserveCompleted = false) => {
    workspaceController.abort();
    workspaceController = new AbortController();
    if (!preserveCompleted) {
      workspaceChecks = new Set();
      workspaceDirectories = undefined;
      workspaceInventoryComplete = false;
      workspaceAdditionalSelection = undefined;
    }
    workspaceSelection = undefined;
  };
  let housekeeping: Promise<void> | undefined;
  let housekeepingRequested = false;
  let lastHousekeepingAtMs = -Infinity;
  let recurringHousekeeping: { run: Housekeeping; onError: (error: unknown) => void } | undefined;
  let housekeepingTimer: ReturnType<typeof setInterval> | undefined;
  const stopHousekeepingTimer = () => {
    clearInterval(housekeepingTimer);
    housekeepingTimer = undefined;
  };
  const tickHousekeeping = () => {
    const recurring = recurringHousekeeping;
    if (!recurring || (work.isClosing && !isAsyncWorkScopeActiveHere(work.scope)) || housekeeping) {
      return;
    }
    void owner.maybeRunHousekeeping(recurring.run).catch(recurring.onError);
  };
  const armHousekeepingTimer = () => {
    if (recurringHousekeeping && !housekeepingTimer && !work.isClosing) {
      housekeepingTimer = runInDetachedAsyncContext(() =>
        setInterval(tickHousekeeping, HOUSEKEEPING_INTERVAL_MS),
      );
      housekeepingTimer.unref();
    }
  };
  const selectSlots = (target: RuntimeUseTarget) => {
    const keys = target.scopeKey === undefined ? [] : [`scope:${target.scopeKey}`];
    if (target.workspaceDir !== undefined) {
      keys.push(`workspace:${target.workspaceDir}`);
    }
    return keys.map((slotKey) => {
      let slot = slots.get(slotKey);
      if (!slot) {
        slot = { reservations: 0, active: 0 };
        slots.set(slotKey, slot);
      }
      return { slotKey, slot };
    });
  };
  const forgetUnused = (selected: ReturnType<typeof selectSlots>) => {
    for (const { slotKey, slot } of selected) {
      if (!slot.reservations && !slot.pruning) {
        slots.delete(slotKey);
      }
    }
  };
  const owner = {
    retainGateway(validation: boolean) {
      if (!work.hasGateways) {
        resetWorkspaceSelection();
      }
      updateCanary ||= validation;
      const gateway = work.retainGateway();
      const beginClose = () => {
        gateway.beginClose();
        if (work.isClosing) {
          resetWorkspaceSelection();
          updateCanary = false;
          stopHousekeepingTimer();
          recurringHousekeeping = undefined;
        }
      };
      return {
        beginClose,
        drain: () => {
          beginClose();
          return gateway.drain();
        },
      };
    },
    run<T>(run: () => Promise<T>): Promise<T> {
      if (work.isClosing && !isAsyncWorkScopeActiveHere(work.scope)) {
        return Promise.reject(new Error("Sandbox registry admission is closed"));
      }
      return work.scope.track(run);
    },
    preparedDirectories() {
      return work.hasGateways && !work.isClosing
        ? (workspaceDirectories ??= new LruCache<PreparedDirectory>(256))
        : undefined;
    },
    async prepareWorkspaces(
      config: SandboxWorkspaceAdmissionConfig,
      assertCurrent: () => void,
      signal?: AbortSignal,
      purpose: WorkspaceAdmission = "shared",
    ): Promise<boolean | "pending"> {
      assertCurrent();
      const maintenance = purpose === "maintenance";
      if (updateCanary) {
        if (maintenance) {
          return false;
        }
        throw new Error("Sandbox workspaces are unavailable during update validation");
      }
      const engines = config.published
        ? [...new Set([...config.engines, ...config.published.engines])]
        : config.engines;
      const checks: WorkspaceAdmissionCheck[] = config.published
        ? [
            ...config.published.engines,
            ...config.engines.map((engine): WorkspaceAdmissionCheck => `additional:${engine}`),
          ]
        : [...config.engines];
      if (purpose !== "private") {
        checks.push("shared");
      }
      const selection = workspaceSelectionKey(config);
      const verified = () =>
        workspaceInventoryComplete && checks.every((check) => workspaceChecks.has(check));
      const readiness = (): true | "pending" => (workspaceChecks.has("shared") ? true : "pending");
      if (workspaceSelection?.key !== selection) {
        const publishedKey = config.published ? workspaceSelectionKey(config.published) : selection;
        if (
          config.published &&
          workspaceSelection?.key === publishedKey &&
          (workspaceSelection.pending > 0 ||
            workspaceCheck?.selectionSignal === workspaceController.signal)
        ) {
          throw new DOMException("This operation was aborted", "AbortError");
        }
        const samePublished = workspaceSelection?.publishedKey === publishedKey;
        if (
          samePublished &&
          (!config.published || workspaceAdditionalSelection === selection) &&
          verified()
        ) {
          return readiness();
        }
        resetWorkspaceSelection(samePublished && !workspaceCheck);
        if (config.published && workspaceAdditionalSelection !== selection) {
          workspaceChecks.delete("additional:docker");
          workspaceChecks.delete("additional:podman");
          workspaceAdditionalSelection = selection;
        }
        workspaceSelection = { key: selection, publishedKey, pending: 0 };
      }
      const selectionSignal = workspaceController.signal;
      if (verified()) {
        return readiness();
      }
      const selected = workspaceSelection;
      selected.pending++;
      using pending = {
        [Symbol.dispose]() {
          selected.pending--;
        },
      };
      void pending;
      for (;;) {
        selectionSignal.throwIfAborted();
        if (verified()) {
          return readiness();
        }
        if (workspaceCheck && workspaceCheck.selectionSignal !== selectionSignal) {
          await racePromiseWithAbortSignal(
            workspaceCheck.result.catch(() => undefined),
            signal,
          );
          assertCurrent();
          admission.assertCurrent();
          continue;
        }
        const startedCheck = !workspaceCheck;
        if (!workspaceCheck) {
          const gatewayOwned = work.hasGateways;
          const privatePrune = createDeferredCore<true | { error: unknown } | undefined>();
          const checkSignal =
            signal && !gatewayOwned ? AbortSignal.any([selectionSignal, signal]) : selectionSignal;
          const assertCheckCurrent = () => {
            checkSignal.throwIfAborted();
            admission.assertCurrent();
            if (!gatewayOwned) {
              assertCurrent();
            }
          };
          const check = async () => {
            const { pendingReleaseTrial } =
              await import("../../infra/update-release-trial-migration.js");
            const trial = await pendingReleaseTrial(checkSignal);
            if (trial) {
              await racePromiseWithAbortSignal(trial.committed, checkSignal);
            }
            assertCheckCurrent();
            const { retireLegacySharedSandboxes } =
              await import("./shared-workspace-retirement.js");
            let scopedFailure: Awaited<ReturnType<typeof retireLegacySharedSandboxes>>;
            try {
              scopedFailure = await retireLegacySharedSandboxes(
                config,
                engines,
                assertCheckCurrent,
                checkSignal,
                () => privatePrune.resolve(undefined),
              );
            } catch (error) {
              assertCheckCurrent();
              workspaceChecks.clear();
              workspaceInventoryComplete = false;
              if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
                throw error;
              }
              const { SandboxWorkspaceRecoveryError } = await import("./provisioning-error.js");
              assertCheckCurrent();
              return {
                error:
                  error instanceof SandboxWorkspaceRecoveryError
                    ? error
                    : new SandboxWorkspaceRecoveryError(error),
              };
            }
            assertCheckCurrent();
            for (const completed of checks) {
              workspaceChecks.add(completed);
            }
            workspaceChecks.add("shared");
            if (scopedFailure) {
              for (const failed of scopedFailure.checks) {
                workspaceChecks.delete(failed);
              }
            }
            workspaceInventoryComplete = true;
            return scopedFailure;
          };
          const broker = getSpawnBroker();
          const result = (
            gatewayOwned
              ? runInDetachedAsyncContext(() => runWithSpawnBroker(broker, () => owner.run(check)))
              : owner.run(check)
          ).finally(() => {
            workspaceCheck = undefined;
          });
          workspaceCheck = {
            checks: [...checks],
            selectionSignal,
            callerOwned: !gatewayOwned,
            privatePrune: privatePrune.promise,
            result,
            assertCurrent: assertCheckCurrent,
          };
          void result.then(
            (failure) => {
              privatePrune.resolve(failure ? undefined : true);
            },
            (error: unknown) => privatePrune.resolve({ error }),
          );
        }
        if (maintenance && work.hasGateways) {
          const check = workspaceCheck;
          const progress = await racePromiseWithAbortSignal(check.privatePrune, signal);
          assertCurrent();
          check.assertCurrent();
          if (progress === true) {
            continue;
          }
          if (progress) {
            throw progress.error;
          }
          return "pending";
        }
        const check = workspaceCheck;
        let failure: { error: unknown } | undefined;
        try {
          failure = await racePromiseWithAbortSignal(check.result, signal);
        } catch (error) {
          signal?.throwIfAborted();
          assertCurrent();
          const ownerRequired = hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED");
          if (
            !ownerRequired &&
            !startedCheck &&
            check.callerOwned &&
            workspaceSelection?.key === selection
          ) {
            admission.assertCurrent();
            continue;
          }
          check.assertCurrent();
          if (maintenance || ownerRequired) {
            throw error;
          }
          const { SandboxWorkspaceRecoveryError } = await import("./provisioning-error.js");
          signal?.throwIfAborted();
          assertCurrent();
          check.assertCurrent();
          throw error instanceof SandboxWorkspaceRecoveryError
            ? error
            : new SandboxWorkspaceRecoveryError(error);
        }
        assertCurrent();
        if (failure) {
          if (verified()) {
            return readiness();
          }
          if (check.checks.some((required) => !checks.includes(required))) {
            continue;
          }
          if (maintenance) {
            return "pending";
          }
          throw failure.error;
        }
      }
    },
    async acquire(target: RuntimeUseTarget): Promise<Disposable> {
      if (work.isClosing) {
        throw new Error("Sandbox registry admission is closed");
      }
      const selected = selectSlots(target);
      for (const { slot } of selected) {
        slot.reservations++;
      }
      let active = false;
      let released = false;
      const release = () => {
        if (released) {
          return;
        }
        released = true;
        for (const { slot } of selected) {
          slot.reservations--;
          if (active) {
            slot.active--;
          }
          if (!slot.reservations) {
            slot.idle?.resolve();
            slot.idle = undefined;
          }
        }
        forgetUnused(selected);
      };
      try {
        const pending = selected.flatMap(({ slot }) => (slot.pruning ? [slot.pruning] : []));
        if (pending.length) {
          await Promise.all(pending);
        }
        if (work.isClosing) {
          throw new Error("Sandbox registry admission is closed");
        }
        for (const { slot } of selected) {
          slot.active++;
        }
        active = true;
        return { [Symbol.dispose]: release };
      } catch (error) {
        release();
        throw error;
      }
    },
    prune(
      target: RuntimeUseTarget,
      run: (assertCurrent: () => void) => Promise<void>,
      waitForIdle = false,
      signal?: AbortSignal,
    ): Promise<void> {
      signal?.throwIfAborted();
      const selected = selectSlots(target);
      if (selected.some(({ slot }) => slot.reservations > 0 || slot.pruning !== undefined)) {
        const pending = waitForIdle
          ? selected.flatMap(({ slot }) => [
              ...(slot.reservations > 0 ? [(slot.idle ??= createDeferredCore()).promise] : []),
              ...(slot.pruning ? [slot.pruning] : []),
            ])
          : [];
        forgetUnused(selected);
        return pending.length
          ? racePromiseWithAbortSignal(Promise.all(pending), signal).then(() =>
              owner.prune(target, run, waitForIdle, signal),
            )
          : Promise.resolve();
      }
      const pending = createDeferredCore();
      for (const { slot } of selected) {
        slot.pruning = pending.promise;
      }
      const assertCurrent = () => {
        if (selected.some(({ slot }) => slot.active || slot.pruning !== pending.promise)) {
          throw new Error("Sandbox runtime is held by an admitted turn");
        }
      };
      return owner
        .run(() => run(assertCurrent))
        .finally(() => {
          for (const { slot } of selected) {
            slot.pruning = undefined;
          }
          forgetUnused(selected);
          pending.resolve();
        });
    },
    maybeRunHousekeeping(run: Housekeeping): Promise<void> {
      if (housekeeping) {
        return housekeeping;
      }
      if (work.isClosing && !isAsyncWorkScopeActiveHere(work.scope)) {
        return Promise.reject(new Error("Sandbox registry admission is closed"));
      }
      const now = Date.now();
      if (!housekeepingRequested && now - lastHousekeepingAtMs < HOUSEKEEPING_INTERVAL_MS) {
        return Promise.resolve();
      }
      lastHousekeepingAtMs = now;
      const broker = getSpawnBroker();
      housekeeping = runInDetachedAsyncContext(() =>
        runWithSpawnBroker(broker, () =>
          work.scope.track(async () => {
            do {
              housekeepingRequested = false;
              await run(pruneCursor);
            } while (housekeepingRequested);
          }),
        ),
      ).finally(() => {
        housekeeping = undefined;
      });
      return housekeeping;
    },
    startHousekeeping(run: Housekeeping, onError: (error: unknown) => void, request = false): void {
      if (work.isClosing && !isAsyncWorkScopeActiveHere(work.scope)) {
        throw new Error("Sandbox registry admission is closed");
      }
      if (!recurringHousekeeping) {
        const broker = getSpawnBroker();
        recurringHousekeeping = {
          run: (cursor) => runWithSpawnBroker(broker, () => run(cursor)),
          onError,
        };
        armHousekeepingTimer();
      }
      housekeepingRequested ||= request;
      tickHousekeeping();
    },
  };
  const unregister = registerOpenClawStatePathAsyncResource(admission, async () => {
    resetWorkspaceSelection();
    stopHousekeepingTimer();
    await work.beginDrainAll();
    if (work.hasGateways) {
      work.reopen();
      armHousekeepingTimer();
    } else {
      recurringHousekeeping = undefined;
      lifetimes.delete(key);
      unregister();
    }
  });
  return owner;
}

function lifetime(context: OpenClawStateWorkerContext) {
  const key = context.admission.identity.canonicalPath;
  let owner = lifetimes.get(key);
  if (!owner) {
    owner = createLifetime(context);
    lifetimes.set(key, owner);
  }
  return owner;
}

export function withSandboxRegistrySettlement<T>(
  context: OpenClawStateWorkerContext,
  run: () => Promise<T>,
): Promise<T> {
  context.admission.assertCurrent();
  return lifetime(context).run(run);
}

export function prepareSandboxRegistryClose(updateCanary = false) {
  const context = captureOpenClawStateWorkerContext();
  const owner = lifetime(context);
  const gateway = owner.retainGateway(updateCanary);
  owner.startHousekeeping(
    async (cursor) =>
      (await import("./prune.js")).runSandboxPrune(() => context.admission.assertCurrent(), cursor),
    (error) => log.error(`Sandbox recovery failed: ${String(error)}`),
  );
  return gateway;
}

export function prepareSandboxWorkspaceAdmission(
  config: SandboxWorkspaceAdmissionConfig,
  assertCurrent: () => void,
  signal?: AbortSignal,
  purpose: WorkspaceAdmission = "shared",
): Promise<boolean | "pending"> {
  const context = captureOpenClawStateReadWorkerContext();
  context.admission.assertCurrent();
  return lifetime(context).prepareWorkspaces(config, assertCurrent, signal, purpose);
}

export function getSandboxWorkspaceDirectoryCache() {
  if (lifetimes.size === 0) {
    return undefined;
  }
  const context = captureOpenClawStateReadWorkerContext();
  context.admission.assertCurrent();
  return lifetimes.get(context.admission.identity.canonicalPath)?.preparedDirectories();
}

export async function acquireSandboxRuntimeUse(
  target: RuntimeUseTarget,
  context = captureOpenClawStateWorkerContext(),
): Promise<Disposable> {
  context.admission.assertCurrent();
  const use = await lifetime(context).acquire(target);
  try {
    context.admission.assertCurrent();
    return use;
  } catch (error) {
    use[Symbol.dispose]();
    throw error;
  }
}

export function withSandboxRuntimePrune(
  entry: Pick<SandboxRegistryEntry, "sessionKey" | "workspaceDir">,
  run: (assertPruneCurrent: () => void) => Promise<void>,
  context = captureOpenClawStateWorkerContext(),
  waitForIdle = false,
  signal?: AbortSignal,
): Promise<void> {
  context.admission.assertCurrent();
  return lifetime(context).prune(
    { scopeKey: entry.sessionKey, workspaceDir: entry.workspaceDir },
    run,
    waitForIdle,
    signal,
  );
}

export function maybeRunSandboxRegistryHousekeeping(
  run: Housekeeping,
  context = captureOpenClawStateWorkerContext(),
): Promise<void> {
  context.admission.assertCurrent();
  return lifetime(context).maybeRunHousekeeping(run);
}

export function startSandboxRegistryHousekeeping(
  run: Housekeeping,
  onError: (error: unknown) => void,
  context = captureOpenClawStateWorkerContext(),
  request = false,
): void {
  context.admission.assertCurrent();
  lifetime(context).startHousekeeping(run, onError, request);
}

export async function settleSandboxRegistryWrite(
  context: OpenClawStateWorkerContext,
  identity: DatabasePathIdentity,
  command: SqliteWorkerCommand<SandboxRegistryCleanupOperations>,
  guard?: WorkspaceStateGuard,
): Promise<void> {
  const { openOpenClawStateWorkerCleanupStore } =
    await import("../../state/openclaw-state-worker-store.js");
  const { createSqliteWorkerWriteAdmission, runSqliteWorkerStoreOperation } =
    await import("../../infra/sqlite-worker-store.js");
  const cleanupContext = {
    environment: context.environment,
    existingSchemaPath: context.existingSchemaPath,
    stateIntegrity: context.stateIntegrity,
  };
  let active = true;
  const assertOwned = () => {
    if (!active) {
      throw new Error("Sandbox registry operation has settled");
    }
    guard?.assertHost?.();
  };
  guard?.beforeLegacyApply?.();
  const store = await openOpenClawStateWorkerCleanupStore(
    context.admission.databasePath,
    cleanupContext,
    assertOwned,
    identity,
    context.maintenanceScope,
    { waitForAcceptedOperations: command.type === "sandboxRegistry.releaseLock" },
  );
  if (!store) {
    throw new Error("Sandbox registry settlement lost its original shared database");
  }
  const errors: unknown[] = [];
  try {
    const admission = createSqliteWorkerWriteAdmission(assertOwned, [
      context.admission.databasePath,
    ]);
    await runSqliteWorkerStoreOperation(
      store,
      (scope) => scope.execute(command),
      cleanupContext,
      assertOwned,
      command.type === "sandboxRegistry.finishRemoval"
        ? withSandboxRegistryPublication(admission, () => identity.key, assertOwned)
        : admission,
    );
  } catch (error) {
    errors.push(error);
  }
  try {
    await store.close();
  } catch (error) {
    errors.push(error);
  } finally {
    active = false;
  }
  throwSqliteLifecycleErrors(errors, "Sandbox registry settlement and worker cleanup failed");
}
