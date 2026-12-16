import { serialize } from "node:v8";
import { expectDefined } from "@openclaw/normalization-core";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createKeyedFifoLeaseRegistry } from "../shared/keyed-fifo-lease.js";
import {
  registerOpenClawStateDatabaseAsyncResource,
  registerOpenClawStateDatabaseLifecycleListener,
} from "../state/openclaw-state-db-cache.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import type { BoundWebPushSubscription } from "./push-web-store.records.js";
import { SQLITE_WORKER_MAX_REQUESTS_PER_WORKER } from "./sqlite-worker-broker.js";
import { SQLITE_WORKER_MAX_MESSAGE_BYTES, SqliteWorkerError } from "./sqlite-worker-contract.js";
import type { DatabasePathIdentity } from "./sqlite-worker-identity.js";

type PendingOperation = { context: OpenClawStateWorkerContext; settled: Promise<void> };
type BindingPublication = {
  current: Map<string, BoundWebPushSubscription>;
  complete: boolean;
  pendingWrites: number;
  snapshot?: Promise<WebPushEventBindings>;
  writing?: Promise<void>;
};

export type WebPushEventBindings = {
  subscriptions: readonly BoundWebPushSubscription[];
  withCurrent: <T>(
    prepare: (() => Promise<void>) | undefined,
    start: (subscriptions: readonly BoundWebPushSubscription[]) => T,
  ) => Promise<T>;
};

const MAX_WEB_PUSH_RETAINED_BYTES = 64 * 1024 * 1024;

const leases = createKeyedFifoLeaseRegistry(Symbol.for("openclaw.webPushStoreLeases"));
const admissions = resolveGlobalSingleton(Symbol.for("openclaw.webPushStoreAdmissions"), () => {
  const state = {
    count: 0,
    bytes: 0,
    pending: new Set<PendingOperation>(),
    publications: new Map<string, BindingPublication>(),
  };
  registerOpenClawStateDatabaseLifecycleListener((event) => {
    if (event.kind !== "opened") {
      state.publications.delete(event.identity?.canonicalPath ?? event.path);
    }
  });
  registerOpenClawStateDatabaseAsyncResource({
    async close(identity?: DatabasePathIdentity) {
      await Promise.all(
        [...state.pending]
          .filter(
            (operation) => !identity || operation.context.admission.identity.key === identity.key,
          )
          .map((operation) => operation.settled),
      );
    },
  });
  return state;
});

async function runAdmittedScope<T>(
  context: OpenClawStateWorkerContext,
  input: unknown,
  operation: (releaseBudget: () => void) => Promise<T>,
  options?: { onAdmitted?: () => void; eventRead?: true },
): Promise<T> {
  context.admission.assertCurrent();
  const eventRead = options?.eventRead === true;
  const bytes = eventRead ? 0 : serialize(input).byteLength;
  if (
    !eventRead &&
    (bytes > SQLITE_WORKER_MAX_MESSAGE_BYTES ||
      admissions.count >= SQLITE_WORKER_MAX_REQUESTS_PER_WORKER ||
      admissions.bytes + bytes > MAX_WEB_PUSH_RETAINED_BYTES)
  ) {
    throw new SqliteWorkerError("Web Push storage admission capacity reached", "overloaded");
  }
  const { identity } = context.admission;
  const lease = expectDefined(
    leases.reserve([identity.key, `path:${identity.canonicalPath}`]),
    "Web Push storage identity lease",
  );
  const settled = createDeferredCore();
  const pending = { context, settled: settled.promise };
  admissions.pending.add(pending);
  admissions.count += eventRead ? 0 : 1;
  admissions.bytes += bytes;
  let budgetHeld = !eventRead;
  const releaseBudget = () => {
    if (budgetHeld) {
      budgetHeld = false;
      admissions.count -= 1;
      admissions.bytes -= bytes;
    }
  };
  try {
    options?.onAdmitted?.();
    await lease.wait();
    context.admission.assertCurrent();
    return await operation(releaseBudget);
  } finally {
    releaseBudget();
    lease.release();
    admissions.pending.delete(pending);
    settled.resolve();
  }
}

function runScope<T>(
  context: OpenClawStateWorkerContext,
  input: unknown,
  operation: (releaseBudget: () => void) => Promise<T>,
  options?: Parameters<typeof runAdmittedScope>[3],
): Promise<T> {
  const run = () => runAdmittedScope(context, input, operation, options);
  const maintenance = context.maintenanceScope;
  return maintenance ? maintenance.run(() => maintenance.track(run())) : run();
}

function sameBinding(a: BoundWebPushSubscription, b: BoundWebPushSubscription): boolean {
  return (
    a.subscriptionId === b.subscriptionId &&
    a.deviceId === b.deviceId &&
    a.userProfileId === b.userProfileId
  );
}

export function readWebPushEventBindings(
  admission: OpenClawStateWorkerContext["admission"],
  captureContext: () => OpenClawStateWorkerContext,
  read: (context: OpenClawStateWorkerContext) => Promise<BoundWebPushSubscription[]>,
  mayNotify: (subscription: BoundWebPushSubscription) => boolean,
): Promise<WebPushEventBindings | undefined> {
  admission.assertCurrent();
  const key = admission.identity.canonicalPath;
  let state = admissions.publications.get(key);
  if (!state) {
    state = { current: new Map(), complete: false, pendingWrites: 0 };
    admissions.publications.set(key, state);
  }
  const publication = state;
  if (!publication.snapshot) {
    if (publication.complete && publication.pendingWrites === 0) {
      let matches = false;
      for (const subscription of publication.current.values()) {
        if (mayNotify(subscription)) {
          matches = true;
          break;
        }
      }
      if (!matches) {
        return Promise.resolve(undefined);
      }
    }
    const context = captureContext();
    const snapshot: Promise<WebPushEventBindings> = runScope(
      context,
      undefined,
      async () => {
        const subscriptions = await read(context);
        context.admission.assertCurrent();
        publication.current = new Map(subscriptions.map((row) => [row.endpoint, row]));
        publication.complete = true;
        return {
          subscriptions,
          withCurrent: async (prepare, start) => {
            for (;;) {
              if (prepare) {
                await prepare();
              }
              if (!publication.writing) {
                break;
              }
              await publication.writing;
            }
            context.admission.assertCurrent();
            if (admissions.publications.get(key) !== publication) {
              return start([]);
            }
            if (publication.snapshot === snapshot) {
              return start(subscriptions);
            }
            return start(
              subscriptions.flatMap((row) => {
                const current = publication.current.get(row.endpoint);
                return current && sameBinding(row, current) ? [current] : [];
              }),
            );
          },
        } satisfies WebPushEventBindings;
      },
      { eventRead: true },
    );
    publication.snapshot = snapshot;
    void snapshot.catch(() => {
      if (publication.snapshot === snapshot) {
        publication.snapshot = undefined;
      }
    });
  }
  return publication.snapshot.then((snapshot) =>
    snapshot.subscriptions.some(mayNotify) ? snapshot : undefined,
  );
}

export function runWebPushStoreMutation<T>(
  context: OpenClawStateWorkerContext,
  input: unknown,
  endpoint: string,
  operation: () => Promise<T>,
  publish: (
    previous: BoundWebPushSubscription | undefined,
    result: T,
    complete: boolean,
  ) => BoundWebPushSubscription | undefined,
): Promise<T> {
  const key = context.admission.identity.canonicalPath;
  let admitted: BindingPublication | undefined;
  return runScope(
    context,
    input,
    async () => {
      const publication = admissions.publications.get(key);
      if (!publication) {
        return operation();
      }
      const settled = createDeferredCore();
      publication.writing = settled.promise;
      try {
        const result = await operation();
        const current = publish(publication.current.get(endpoint), result, publication.complete);
        if (current) {
          publication.current.set(endpoint, current);
        } else {
          publication.current.delete(endpoint);
        }
        return result;
      } catch (error) {
        publication.current.delete(endpoint);
        publication.complete = false;
        throw error;
      } finally {
        publication.writing = undefined;
        settled.resolve();
      }
    },
    {
      onAdmitted: () => {
        admitted = admissions.publications.get(key);
        if (admitted) {
          admitted.snapshot = undefined;
          admitted.pendingWrites++;
        }
      },
    },
  ).finally(() => {
    if (admitted) {
      admitted.pendingWrites--;
    }
  });
}

export type WebPushSnapshotAction<T> = { start: () => T | Promise<T> };

/** Finish policy preparation and start the effect before allowing the next binding mutation. */
export async function useWebPushStoreSnapshot<Snapshot, T>(
  context: OpenClawStateWorkerContext,
  input: unknown,
  read: () => Promise<Snapshot>,
  prepare: (
    snapshot: Snapshot,
    assertCurrent: () => void,
  ) => WebPushSnapshotAction<T> | undefined | Promise<WebPushSnapshotAction<T> | undefined>,
): Promise<T | undefined> {
  const begun = await runScope(context, input, async (releaseBudget) => {
    const snapshot = await read();
    const prepared = prepare(snapshot, () => context.admission.assertCurrent());
    const action = prepared instanceof Promise ? await prepared : prepared;
    context.admission.assertCurrent();
    // The read is settled. A synchronous start may enqueue its own subsequent write.
    releaseBudget();
    return { value: action?.start() };
  });
  // Provider completion must not hold the binding lease or delay browser registration.
  return begun.value;
}
