import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PreparedSecretsRuntimeSnapshot } from "../secrets/runtime-state.js";

export type RuntimeSecretsActivationParams = {
  assertCurrent?: () => void;
  reason: "startup" | "reload" | "restart-check";
  activate: boolean;
  publishFailureAsDegraded?: boolean;
  canPublishFailureAsDegraded?: () => boolean;
  env?: NodeJS.ProcessEnv;
  includeAuthStoreRefs?: boolean;
  runtimeSourceConfig?: OpenClawConfig;
  deferStatePublication?: boolean;
  forceColdRefKeys?: ReadonlySet<string>;
};

export type ActivateRuntimeSecrets = ((
  config: OpenClawConfig,
  params: RuntimeSecretsActivationParams,
) => Promise<PreparedSecretsRuntimeSnapshot>) & {
  activatePreparedSnapshot: (
    snapshot: PreparedSecretsRuntimeSnapshot,
    params: RuntimeSecretsActivationParams,
  ) => Promise<PreparedSecretsRuntimeSnapshot>;
  activatePreparedSnapshotIfCurrent: (
    snapshot: PreparedSecretsRuntimeSnapshot,
    expectedRevision: number,
    params: RuntimeSecretsActivationParams,
    onActivated?: (
      restore: ActivateRuntimeSecrets["restoreSnapshotIfCurrent"],
    ) => void | Promise<void>,
    canActivate?: () => boolean,
    checkpoint?: () => Promise<void>,
  ) => Promise<PreparedSecretsRuntimeSnapshot | null>;
  restoreSnapshotIfCurrent: (
    snapshot: PreparedSecretsRuntimeSnapshot | null,
    expectedRevision: number,
    ownedSnapshot: PreparedSecretsRuntimeSnapshot,
    options?: { onActivated?: () => void; runtimeSourceConfig?: OpenClawConfig },
  ) => Promise<boolean>;
  publishStateTransition: (
    snapshot: PreparedSecretsRuntimeSnapshot,
    options?: { sourceOnly?: boolean; expectedRevision?: number },
  ) => void;
};
