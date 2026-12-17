import type { PinnedDispatcherPolicy } from "openclaw/plugin-sdk/ssrf-dispatcher";
import type { SsrFPolicy } from "openclaw/plugin-sdk/ssrf-runtime";

export type MatrixResolvedConfig = {
  homeserver: string;
  userId: string;
  accessToken?: string;
  deviceId?: string;
  password?: string;
  deviceName?: string;
  initialSyncLimit?: number;
  encryption?: boolean;
  allowPrivateNetwork?: boolean;
  ssrfPolicy?: SsrFPolicy;
  dispatcherPolicy?: PinnedDispatcherPolicy;
};

export type MatrixAuth = MatrixResolvedConfig & {
  accountId: string;
  accessToken: string;
};

export type MatrixStoragePaths = {
  rootDir: string;
  storagePath: string;
  recoveryKeyPath: string;
  idbSnapshotPath: string;
  accountKey: string;
  tokenHash: string;
};
