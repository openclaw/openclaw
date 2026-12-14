import { materializeErrorStack } from "openclaw/plugin-sdk/error-runtime";
import type { SqliteBackedMatrixSyncStore } from "../client/file-sync-store.js";
import type { MatrixCryptoStoreOwnership } from "./crypto-store-ownership.js";

export async function closeMatrixCryptoStores(
  closeRecoveryKeys: () => Promise<void>,
  releaseOwnership: () => Promise<void>,
  teardownComplete: boolean,
): Promise<void> {
  const recovery = await Promise.allSettled([closeRecoveryKeys()]);
  const release = teardownComplete ? await Promise.allSettled([releaseOwnership()]) : [];
  const failures = [...recovery, ...release]
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (failures.length > 1) {
    throw new AggregateError(failures, "Failed to close Matrix crypto stores");
  }
  if (failures.length === 1) {
    throw failures[0];
  }
}

export async function persistMatrixFinalState(params: {
  encryptionEnabled: boolean;
  cryptoInitialized: boolean;
  ownership: MatrixCryptoStoreOwnership | null;
  snapshotPath?: string;
  persistSnapshot: () => Promise<void>;
  syncStore?: SqliteBackedMatrixSyncStore;
}): Promise<void> {
  if (params.cryptoInitialized) {
    if (params.snapshotPath && !params.ownership) {
      throw new Error("Refusing Matrix crypto snapshot publication without ownership");
    }
    await params.persistSnapshot();
  }
  if (!params.encryptionEnabled || params.cryptoInitialized) {
    params.syncStore?.markCleanShutdown();
  }
  await params.syncStore?.flush();
  if (params.cryptoInitialized) {
    await params.ownership?.sealSafeState();
  }
}

export function createMatrixCryptoInitializationGate() {
  let pending: Promise<void> | null = null;
  let failure: { error: unknown } | null = null;
  return {
    get pending(): Promise<void> | null {
      return pending;
    },
    get failure(): { error: unknown } | null {
      return failure;
    },
    recordFailure(error: unknown): void {
      materializeErrorStack(error);
      failure = { error };
    },
    async run(initialize: () => Promise<void>, abortSignal?: AbortSignal): Promise<void> {
      if (failure) {
        throw new Error(
          "Matrix crypto initialization failed; restart this process before retrying",
          {
            cause: failure.error,
          },
        );
      }
      if (pending) {
        await pending;
        abortSignal?.throwIfAborted();
        return;
      }
      const task = initialize();
      pending = task;
      try {
        await task;
      } finally {
        pending = null;
      }
    },
  };
}

export async function runMatrixClientShutdown(params: {
  persist: boolean;
  quiesceSync: () => Promise<void>;
  discardSync: () => void;
  stop: (persist: boolean) => Promise<void>;
  closeStores: () => Promise<void>;
}): Promise<void> {
  const failures: unknown[] = [];
  let persist = params.persist;
  try {
    try {
      await params.quiesceSync();
    } catch (error) {
      if (persist) {
        failures.push(error);
      }
      persist = false;
    }
    if (!persist) {
      params.discardSync();
    }
    await params.stop(persist);
  } catch (error) {
    failures.push(error);
    params.discardSync();
  } finally {
    try {
      await params.closeStores();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "Failed to shut down Matrix client generation");
  }
}

export function createMatrixSdkStopGate() {
  let stopped = false;
  let failure: { error: unknown } | null = null;
  return {
    get stopped(): boolean {
      return stopped || failure !== null;
    },
    stop(stopSdk: () => void): void {
      if (stopped) {
        return;
      }
      if (failure) {
        throw failure.error;
      }
      try {
        stopSdk();
        stopped = true;
      } catch (error) {
        materializeErrorStack(error);
        failure = { error };
        throw error;
      }
    },
  };
}
