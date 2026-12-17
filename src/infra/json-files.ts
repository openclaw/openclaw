import { writeTextAtomic as writeFsSafeTextAtomic } from "@openclaw/fs-safe/atomic";
import {
  tryReadJsonSync,
  writeJson as writeFsSafeJson,
  writeJsonSync as writeFsSafeJsonSync,
} from "@openclaw/fs-safe/json";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";

export {
  JsonFileReadError,
  readJson,
  readJsonIfExists,
  readJsonIfExists as readDurableJsonFile,
  readJsonSync,
  readRootJsonObjectSync,
  tryReadJson,
  tryReadJson as readJsonFile,
  tryReadJsonSync,
} from "@openclaw/fs-safe/json";

export const writeJson: typeof writeFsSafeJson = async (filePath, value, options) =>
  writeFsSafeJson(filePath, value, {
    ...options,
    allowDrvfsRenameRecovery: options?.allowDrvfsRenameRecovery ?? true,
  });

export { writeJson as writeJsonAtomic };

export const writeJsonSync: typeof writeFsSafeJsonSync = (filePath, value, options) =>
  writeFsSafeJsonSync(filePath, value, {
    ...options,
    allowDrvfsRenameRecovery: options?.allowDrvfsRenameRecovery ?? true,
  });

export { createAsyncLock } from "@openclaw/fs-safe/advanced";

export function tryReadJsonObjectSync(filePath: string): Record<string, unknown> | null {
  return asNullableRecord(tryReadJsonSync(filePath));
}

export const writeTextAtomic: typeof writeFsSafeTextAtomic = async (filePath, content, options) => {
  await writeFsSafeTextAtomic(filePath, content, {
    mode: options?.mode,
    dirMode: options?.dirMode,
    trailingNewline: options?.trailingNewline,
    durable: options?.durable,
    beforeRename: options?.beforeRename || undefined,
    tempPrefix: options?.tempPrefix || undefined,
    allowDrvfsRenameRecovery: options?.allowDrvfsRenameRecovery ?? true,
  });
};
