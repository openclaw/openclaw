import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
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
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { resetSandboxWorkspaceRuntimeAdmissions } from "./registry-currentness.js";
import { withSandboxRegistryPublication } from "./registry-publication.js";
import type { SandboxRegistryCleanupOperations } from "./registry.kernel.js";
import type { SandboxRegistryEntry } from "./registry.types.js";
import { attachSharedWorkspaceProgressReporter } from "./shared-workspace-progress.js";

const lifetimes = new Map<string, ReturnType<typeof createLifetime>>();
const HOUSEKEEPING_INTERVAL_MS = 5 * 60 * 1000;
const log = createSubsystemLogger("sandbox");

export type SandboxPruneCursor = {
  afterContainerName?: string;
  afterSharedWorkspaceRoot?: string;
  afterRetainedWorkspaceRuntime?: string;
  dockerCleanupDeferred?: boolean;
};
type Housekeeping = (cursor: SandboxPruneCursor) => Promise<void>;
type ReleaseTrial = Awaited<
  ReturnType<typeof import("../../infra/update-release-trial-migration.js").pendingReleaseTrial>
>;

type RuntimeUseTarget =
  | { scopeKey: string; workspaceDir?: string }
  | { scopeKey?: string; workspaceDir: string };
type RuntimeSlot = {
  reservations: number;
  active: number;
  pruning?: Promise<void>;
  idle?: Deferred;
};

function createLifetime({ admission }: OpenClawStateWorkerContext) {
  const key = admission.identity.canonicalPath;
  const work = new GatewayRetainedWorkScope();
  const slots = new Map<string, RuntimeSlot>();
  const pruneCursor: SandboxPruneCursor = {};
  let housekeeping: Promise<void> | undefined;
  let updateValidation = false;
  let releaseTrial: { controller: AbortController; committed: Promise<void> } | undefined;
  const cancelReleaseTrial = () => {
    releaseTrial?.controller.abort();
    releaseTrial = undefined;
  };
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
    retainGateway(updateCanary: boolean) {
      const gateway = work.retainGateway();
      updateValidation ||= updateCanary;
      const beginClose = () => {
        gateway.beginClose();
        if (work.isClosing) {
          cancelReleaseTrial();
          updateValidation = false;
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
    async pendingWorkspaceActivation(): Promise<ReleaseTrial | "validation"> {
      const { pendingReleaseTrial } = await import("../../infra/update-release-trial-migration.js");
      if (updateValidation) {
        return "validation";
      }
      if (work.isClosing) {
        throw new Error("Sandbox registry admission is closed");
      }
      if (!releaseTrial) {
        const controller = new AbortController();
        const registration = pendingReleaseTrial(controller.signal);
        if (!registration) {
          return undefined;
        }
        const committed = registration.then((trial) => trial.committed);
        releaseTrial = { controller, committed };
        void committed
          .then(
            () => true,
            () => false,
          )
          .then((settled) => {
            if (releaseTrial?.controller === controller) {
              releaseTrial = undefined;
              if (settled && work.hasGateways && !work.isClosing) {
                housekeepingRequested = true;
                void (housekeeping ?? Promise.resolve()).then(tickHousekeeping, tickHousekeeping);
              }
            }
          });
      }
      return { committed: releaseTrial.committed };
    },
    run<T>(run: () => Promise<T>): Promise<T> {
      if (work.isClosing && !isAsyncWorkScopeActiveHere(work.scope)) {
        return Promise.reject(new Error("Sandbox registry admission is closed"));
      }
      return work.scope.track(run);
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
    cancelReleaseTrial();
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

export function pendingSandboxWorkspaceActivation(context: OpenClawStateWorkerContext) {
  context.admission.assertCurrent();
  return lifetime(context).pendingWorkspaceActivation();
}

export async function waitForSandboxWorkspaceActivation(
  context: OpenClawStateWorkerContext,
  signal?: AbortSignal,
): Promise<void> {
  const pending = await pendingSandboxWorkspaceActivation(context);
  if (pending === "validation") {
    throw new Error("Sandbox workspace preparation is unavailable during update validation");
  }
  if (pending) {
    await racePromiseWithAbortSignal(pending.committed, signal);
  }
  signal?.throwIfAborted();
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
  resetSandboxWorkspaceRuntimeAdmissions(context);
  const owner = lifetime(context);
  const gateway = owner.retainGateway(updateCanary);
  const detachProgress = attachSharedWorkspaceProgressReporter(context, () =>
    import("../../infra/update-run-trial.js").then(({ createSandboxWorkspaceUpdateReporter }) =>
      createSandboxWorkspaceUpdateReporter(context),
    ),
  );
  owner.startHousekeeping(
    async (cursor) =>
      (await import("./prune.js")).runSandboxPrune(() => context.admission.assertCurrent(), cursor),
    (error) => log.error(`Sandbox recovery failed: ${String(error)}`),
  );
  return {
    beginClose: gateway.beginClose,
    drain: async () => {
      try {
        await gateway.drain();
      } finally {
        detachProgress();
      }
    },
  };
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
