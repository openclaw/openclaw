import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { FILE_LOCK_TIMEOUT_ERROR_CODE } from "openclaw/plugin-sdk/file-lock";
import {
  MATRIX_IDB_SNAPSHOT_FILENAME,
  readMatrixIdbSnapshotJson,
  type MatrixSnapshotStateAccess,
  type MatrixSnapshotStateReader,
} from "./crypto-state-store.js";
import {
  isMatrixCryptoStoreUnsafe,
  sealMatrixCryptoStoreRecovery,
  withMatrixCryptoStoreRecoveryLock,
} from "./sdk/crypto-store-ownership.js";
import { walkMatrixStateFiles } from "./state-layout-walk.js";

const MARKER_NAME = `${MATRIX_IDB_SNAPSHOT_FILENAME}.owner.poisoned`;

export async function listMatrixCryptoUnsafeState(
  stateDir: string,
  stateRuntime: MatrixSnapshotStateReader,
): Promise<string[]> {
  const { entries, failedDirs } = await walkMatrixStateFiles(
    stateDir,
    (name, depth) =>
      ((depth === 0 || depth === 4) && name === MARKER_NAME) ||
      (depth === 5 && name === "openclaw.sqlite"),
    [0, 4],
  );
  if (failedDirs.length > 0) {
    throw failedDirs[0]!.error;
  }
  const roots = new Set(
    entries.map((entry) =>
      path.basename(entry.path) === MARKER_NAME
        ? path.dirname(entry.path)
        : path.dirname(path.dirname(entry.path)),
    ),
  );
  const abandoned: string[] = [];
  for (const root of roots) {
    const snapshotPath = path.join(root, MATRIX_IDB_SNAPSHOT_FILENAME);
    try {
      const unsafe = await withMatrixCryptoStoreRecoveryLock(snapshotPath, () =>
        isMatrixCryptoStoreUnsafe(snapshotPath, stateRuntime),
      );
      if (unsafe) {
        abandoned.push(root);
      }
    } catch (error) {
      if (extractErrorCode(error) === FILE_LOCK_TIMEOUT_ERROR_CODE) {
        continue;
      }
      throw error;
    }
  }
  return abandoned.toSorted();
}

export async function recoverMatrixCryptoUnsafeState(params: {
  storageRootDir: string;
  acceptSnapshotRollback: boolean;
  stateRuntime: MatrixSnapshotStateAccess;
}): Promise<void> {
  if (!params.acceptSnapshotRollback) {
    throw new Error("Matrix crypto recovery requires explicit --accept-snapshot-rollback.");
  }
  const snapshotPath = path.join(params.storageRootDir, MATRIX_IDB_SNAPSHOT_FILENAME);
  await withMatrixCryptoStoreRecoveryLock(snapshotPath, async () => {
    try {
      await fs.access(path.join(params.storageRootDir, "state", "openclaw.sqlite"));
    } catch (error) {
      if (extractErrorCode(error) === "ENOENT") {
        throw new Error("Matrix crypto SQLite snapshot is absent; refusal remains in place.", {
          cause: error,
        });
      }
      throw error;
    }
    const snapshot = await readMatrixIdbSnapshotJson(params.storageRootDir, params.stateRuntime);
    if (!snapshot) {
      throw new Error(
        "Matrix crypto SQLite snapshot is absent or invalid; refusal remains in place.",
      );
    }
    const { validateMatrixIdbSnapshotJson } = await import("./sdk/idb-persistence.js");
    try {
      await validateMatrixIdbSnapshotJson(snapshot);
    } catch (error) {
      throw new Error(
        "Matrix crypto SQLite snapshot cannot be replayed; refusal remains in place.",
        {
          cause: error,
        },
      );
    }
    await sealMatrixCryptoStoreRecovery(snapshotPath, params.stateRuntime);
  });
}
