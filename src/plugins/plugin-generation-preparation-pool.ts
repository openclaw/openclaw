import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import type { RetainedNativeWorkerSource } from "../infra/worker-native-lifecycle.js";
import { resolveWorkerPoolSize } from "../infra/worker-pool-sizing.js";
import { createOwnedWorkerTaskPool } from "../infra/worker-task-pool.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createPluginCaptureOwner } from "./plugin-capture-native-resource.client.js";
import type { createPluginGenerationNativeRoots } from "./plugin-generation-native-roots.js";
import type {
  GenerationWorkerInput,
  GenerationWorkerReply,
} from "./plugin-generation-worker-contract.js";
import { resolvePluginPreparationExecArgv } from "./plugin-preparation-exec-argv.js";

type PreparationPool = Awaited<ReturnType<typeof createPreparationPool>>;
type PreparationSlot = {
  assigned: number;
  pool?: PreparationPool;
  preparing?: Promise<PreparationPool>;
};
type PreparationOwner = {
  closing: boolean;
  clients: Set<() => Promise<void>>;
  nextCaptureId: number;
  slots: PreparationSlot[];
  captureSlots: Map<number, PreparationSlot>;
};

export async function createPreparationPool(nativeSource: RetainedNativeWorkerSource) {
  const clients = new Map<
    number,
    {
      service(): void;
      releaseRoot(): Promise<void>;
      registerNativeRoot: ReturnType<typeof createPluginGenerationNativeRoots>["allocate"];
      retainNativeRoot: ReturnType<typeof createPluginGenerationNativeRoots>["retainByDirectory"];
    }
  >();
  const captures = await createPluginCaptureOwner(nativeSource, {
    native(captureId, root) {
      const client = clients.get(captureId);
      if (!client) {
        throw new Error("Plugin capture host has closed");
      }
      return client.registerNativeRoot(root);
    },
  });
  const workerUrl = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.pluginGenerationPreparation);
  const pool = createOwnedWorkerTaskPool<GenerationWorkerInput, GenerationWorkerReply>(
    {
      workerUrl,
      maxWorkers: 1,
      idleTimeoutMs: 0,
      restartOnError: false,
      prepareWorker: () => ({
        options: { execArgv: resolvePluginPreparationExecArgv(workerUrl) },
        releaseResources: async () => {
          void pool.close(new Error("Plugin preparation worker has closed")).catch(() => {});
          const outcomes = await Promise.allSettled(
            [...clients.values()].map((client) => client.releaseRoot()),
          );
          throwSettledAggregate(outcomes, "Plugin preparation roots failed to close");
          await captures.close();
        },
      }),
    },
    { retainedTransport: true, nativeSource, nativeResource: captures.descriptor },
  );
  type Task = ReturnType<typeof pool.startTask>;
  const tasks = new Set<Task>();
  const releases = new WeakMap<Task, ReturnType<Task["release"]>>();
  const release = (task: Task) => {
    let released = releases.get(task);
    if (!released) {
      released = task.release();
      releases.set(task, released);
      void released.result.finally(() => tasks.delete(task)).catch(() => {});
    }
    return released;
  };
  return {
    pool,
    captures,
    clients,
    get retired() {
      return pool.isClosed;
    },
    startTask(...args: Parameters<typeof pool.startTask>) {
      const task = pool.startTask(args[0], { ...args[1], timeoutFrom: "dispatch" });
      tasks.add(task);
      void task.result
        .then(
          () => release(task).result,
          () => release(task).result,
        )
        .catch(() => {});
      return task;
    },
    release,
    service() {
      for (const client of clients.values()) {
        client.service();
      }
      for (const task of tasks) {
        task.service();
        if (task.read().status !== "pending") {
          const released = release(task);
          released.service();
          if (released.read().status !== "pending") {
            tasks.delete(task);
          }
        }
      }
    },
  };
}
const preparationOwners = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginPreparationOwners"),
  () => new WeakMap<RetainedNativeWorkerSource, PreparationOwner>(),
);

export function preparationOwnerFor(source: RetainedNativeWorkerSource): PreparationOwner {
  let owner = preparationOwners.get(source);
  if (!owner) {
    owner = {
      closing: false,
      clients: new Set(),
      nextCaptureId: 0,
      slots: Array.from({ length: resolveWorkerPoolSize("compute") }, () => ({ assigned: 0 })),
      captureSlots: new Map(),
    };
    preparationOwners.set(source, owner);
    const retained = owner;
    source.retain(owner, async () => {
      retained.closing = true;
      const shared = await Promise.all(
        retained.slots.map((slot) => slot.preparing ?? Promise.resolve(slot.pool)),
      );
      const outcomes = await Promise.allSettled([...retained.clients].map((close) => close()));
      throwSettledAggregate(outcomes, "Plugin preparation workers failed to close");
      for (const pool of shared) {
        await pool?.pool.close();
        await pool?.captures.close();
      }
    });
  }
  if (owner.closing) {
    throw new Error("Plugin preparation owner is closing");
  }
  return owner;
}

export function livePreparationPools(owner: PreparationOwner): PreparationPool[] {
  return owner.slots.flatMap((slot) => (slot.pool && !slot.pool.retired ? [slot.pool] : []));
}

export async function acquirePreparationPool(
  owner: PreparationOwner,
  nativeSource: RetainedNativeWorkerSource,
  captureId: number,
  sourceCustodyId?: number,
) {
  const slot =
    (sourceCustodyId === undefined ? undefined : owner.captureSlots.get(sourceCustodyId)) ??
    owner.slots.reduce((best, candidate) =>
      candidate.assigned < best.assigned ? candidate : best,
    );
  slot.assigned++;
  owner.captureSlots.set(captureId, slot);
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      slot.assigned--;
      owner.captureSlots.delete(captureId);
    }
  };
  try {
    const pool =
      slot.pool && !slot.pool.retired
        ? slot.pool
        : await (slot.preparing ??= createPreparationPool(nativeSource)
            .then((prepared) => (slot.pool = prepared))
            .finally(() => {
              slot.preparing = undefined;
            }));
    return {
      pool,
      async release() {
        release();
        if (!pool.clients.size) {
          if (slot.pool === pool) {
            slot.pool = undefined;
          }
          await pool.pool.close();
        }
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
