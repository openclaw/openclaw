export { MatrixClient } from "./src/matrix/sdk.js";
export { SqliteBackedMatrixSyncStore } from "./src/matrix/client/file-sync-store.js";
export {
  openMatrixIdbSnapshotStoreOptions,
  openMatrixRecoveryKeyStoreOptions,
} from "./src/matrix/crypto-state-store.js";
export {
  normalizeMatrixStorageMetadata,
  openMatrixStorageMetaStoreOptions,
} from "./src/matrix/client/storage-metadata.js";
export type { MatrixStorageMetadata } from "./src/matrix/client/storage-metadata.js";
export type {
  EncryptedFile,
  MatrixDeviceVerificationStatus,
  MatrixOwnDeviceDeleteResult,
  MatrixOwnDeviceInfo,
  MatrixOwnDeviceVerificationStatus,
  MatrixRecoveryKeyVerificationResult,
  MatrixRawEvent,
  MatrixRoomKeyBackupResetResult,
  MatrixRoomKeyBackupRestoreResult,
  MatrixRoomKeyBackupStatus,
  MatrixVerificationBootstrapResult,
  MessageEventContent,
} from "./src/matrix/sdk.js";
export type {
  MatrixVerificationMethod,
  MatrixVerificationSummary,
} from "./src/matrix/sdk/verification-manager.js";
export { resolveMatrixMonitorAccessState } from "./src/matrix/monitor/access-state.js";
export { setMatrixRuntime } from "./src/runtime.js";
export { createMatrixRecoveryTestFixture } from "./src/matrix/recovery.test-support.js";
