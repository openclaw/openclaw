import {
  runOutsideRemoteModelCatalogSnapshot,
  withRemoteModelCatalogSnapshot,
} from "../model-catalog/remote-overlay.js";
import { runOutsidePluginInvocationScope } from "../plugins/plugin-instance-scope.js";
import { AsyncContext } from "../shared/async-context.js";
import type {
  PreparedModelRuntimeLease,
  PreparedModelRuntimePluginGeneration,
  PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.types.js";

type PreparedModelRuntimeGenerationScope = Readonly<{
  generation: PreparedModelRuntimePluginGeneration;
  borrowSnapshot?: () => PreparedModelRuntimeSnapshot | undefined;
}>;

const preparedModelRuntimePluginGenerationScope =
  new AsyncContext<PreparedModelRuntimeGenerationScope>(
    Symbol.for("openclaw.preparedModelRuntimePluginGenerationScope"),
  );

type BorrowedRuntimeSnapshot = { snapshot: PreparedModelRuntimeSnapshot | undefined };

function readBorrowedRuntimeSnapshot(this: BorrowedRuntimeSnapshot) {
  return this.snapshot;
}

export function createPreparedModelRuntimeSnapshotBorrow(snapshot: PreparedModelRuntimeSnapshot) {
  const borrowed: BorrowedRuntimeSnapshot = { snapshot };
  return {
    read: readBorrowedRuntimeSnapshot.bind(borrowed),
    close: () => {
      borrowed.snapshot = undefined;
    },
  };
}

export function scopePreparedModelRuntimeLease(lease: PreparedModelRuntimeLease) {
  const borrow = createPreparedModelRuntimeSnapshotBorrow(lease.snapshot);
  let disposal: Promise<void> | undefined;
  return {
    ...lease,
    [Symbol.asyncDispose]() {
      borrow.close();
      return (disposal ??= lease[Symbol.asyncDispose]());
    },
    run<T>(run: () => T): T {
      if (borrow.read() === undefined) {
        throw new Error("Captured reply runtime lease is closed");
      }
      return lease.run(() =>
        withPreparedModelRuntimePluginGenerationScope(lease.pluginGeneration, run, borrow.read),
      );
    },
  };
}

export function withPreparedModelRuntimePluginGenerationScope<T>(
  generation: PreparedModelRuntimePluginGeneration,
  run: () => T,
  borrowSnapshot?: () => PreparedModelRuntimeSnapshot | undefined,
): T {
  const inherited = preparedModelRuntimePluginGenerationScope.getStore();
  const borrow =
    borrowSnapshot ?? (inherited?.generation === generation ? inherited.borrowSnapshot : undefined);
  return withRemoteModelCatalogSnapshot(generation.remoteCatalog, () =>
    preparedModelRuntimePluginGenerationScope.run(
      { generation, ...(borrow ? { borrowSnapshot: borrow } : {}) },
      run,
    ),
  );
}

export function runOutsidePreparedModelRuntimePluginGenerationScope<T>(run: () => T): T {
  return runOutsideRemoteModelCatalogSnapshot(() =>
    preparedModelRuntimePluginGenerationScope.exit(() => runOutsidePluginInvocationScope(run)),
  );
}

export function getPreparedModelRuntimePluginGeneration():
  | PreparedModelRuntimePluginGeneration
  | undefined {
  return preparedModelRuntimePluginGenerationScope.getStore()?.generation;
}

export function getPreparedModelRuntimeBorrowedSnapshot(
  generation: PreparedModelRuntimePluginGeneration,
): PreparedModelRuntimeSnapshot | undefined {
  const current = preparedModelRuntimePluginGenerationScope.getStore();
  return current?.generation === generation ? current.borrowSnapshot?.() : undefined;
}
