export type { FileLockHandle, FileLockOptions } from "../plugin-sdk/file-lock.js";
export {
  acquireFileLock,
  drainFileLockStateForTest,
  FILE_LOCK_TIMEOUT_ERROR_CODE,
  withFileLock,
} from "../plugin-sdk/file-lock.js";
