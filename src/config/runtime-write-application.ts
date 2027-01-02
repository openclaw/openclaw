import { isDeepStrictEqual } from "node:util";
import { createDeferredCore } from "../shared/deferred.js";
import type { ConfigWriteOptions } from "./io.types.js";
import { createMergePatch, mergePatchConflicts } from "./merge-patch.js";
import { resolveConfigSecretRef } from "./resolution-facts.js";
import {
  getRuntimeConfigSnapshot,
  getRuntimeConfigSnapshotMetadata,
  hashRuntimeConfigValue,
  notifyRuntimeConfigWriteListeners,
  type ConfigWriteAfterWrite,
  type RuntimeConfigWritePreparedCandidate,
  type RuntimeConfigSnapshotRefreshOptions,
} from "./runtime-snapshot.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.js";
import { coerceSecretRef } from "./types.secrets.js";

type DeferredApplication = { status: "deferred"; reason: string; appliesWhen: string };

export type RuntimeConfigWriteApplicationStatus =
  | "applied"
  | "applied-restart-required"
  | "restart-pending"
  | "source-accepted-reload-off"
  | "superseded"
  | "failed"
  | "stopped"
  | "unclaimed"
  | DeferredApplication;

type GatewayCredential = "token" | "password";
export type RuntimeConfigWriteInput = {
  sourceConfig: OpenClawConfig;
  auth?: { key: GatewayCredential; startup: boolean };
};

export type RuntimeConfigActivationIssue = "startup-auth-override" | "unconfirmed";
export type RuntimeConfigWriteFeedback =
  | RuntimeConfigWriteApplicationStatus
  | RuntimeConfigActivationIssue;

function credentialInput(config: OpenClawConfig, key: GatewayCredential) {
  const value = config.gateway?.auth?.[key];
  const defaults = config.secrets?.defaults;
  return typeof value === "string"
    ? (resolveConfigSecretRef({
        config,
        path: `gateway.auth.${key}`,
        value,
        defaults,
        includeResolved: true,
      }) ?? value)
    : (coerceSecretRef(value, defaults) ?? value);
}

function comparableConfig(config: OpenClawConfig): OpenClawConfig {
  const auth = config.gateway?.auth;
  if (!auth) {
    return config;
  }
  const token = credentialInput(config, "token");
  const password = credentialInput(config, "password");
  return token === auth.token && password === auth.password
    ? config
    : { ...config, gateway: { ...config.gateway, auth: { ...auth, token, password } } };
}

export type RuntimeConfigWriteApplicationClaim = {
  verifiedSshDestinations?: RuntimeConfigSnapshotRefreshOptions["verifiedSshDestinations"];
  settle: (status: RuntimeConfigWriteApplicationStatus, input?: RuntimeConfigWriteInput) => void;
  allowSourceAcceptance?: boolean;
  acknowledgeDeferred?: (status: DeferredApplication) => void;
  isCarriedBy?: (config: OpenClawConfig) => boolean;
  prepare?: (assertCurrent: () => void) => Promise<void>;
  requireImmediateApplication?: boolean;
  runTransaction?: <T>(run: () => Promise<T>) => Promise<T>;
};

type RuntimeConfigWriteApplication = {
  result: Promise<RuntimeConfigWriteApplicationStatus>;
  readonly claimed: boolean;
  readonly activationIssue: RuntimeConfigActivationIssue | undefined;
  claim: () => RuntimeConfigWriteApplicationClaim | null;
  recordConfigChange: (previous: OpenClawConfig, written: OpenClawConfig) => void;
};

const runtimeConfigWriteApplications = new WeakMap<object, RuntimeConfigWriteApplication>();

export function createRuntimeConfigWriteApplication(
  runTransaction?: <T>(run: () => Promise<T>) => Promise<T>,
  options: Pick<
    RuntimeConfigWriteApplicationClaim,
    "prepare" | "requireImmediateApplication" | "allowSourceAcceptance"
  > & {
    allowDeferredAcknowledgement?: boolean;
  } = {},
): RuntimeConfigWriteApplication {
  const { allowDeferredAcknowledgement, ...activation } = options;
  let claimed = false;
  let settled = false;
  let activationIssue: RuntimeConfigActivationIssue | undefined;
  let checkInput:
    | ((input: RuntimeConfigWriteInput) => RuntimeConfigActivationIssue | undefined)
    | undefined;
  let isCarriedBy: RuntimeConfigWriteApplicationClaim["isCarriedBy"];
  const result = createDeferredCore<RuntimeConfigWriteApplicationStatus>();
  return {
    result: result.promise,
    get activationIssue() {
      return activationIssue;
    },
    get claimed() {
      return claimed;
    },
    recordConfigChange: (previous, written) => {
      if (!activation.prepare && !activation.requireImmediateApplication) {
        const before = comparableConfig(previous);
        const saved = comparableConfig(written);
        const patch = createMergePatch(before, saved);
        const credentials = (["token", "password"] as const).filter(
          (key) =>
            saved.gateway?.auth?.[key] !== undefined &&
            !isDeepStrictEqual(before.gateway?.auth?.[key], saved.gateway.auth[key]),
        );
        const matches = (config: OpenClawConfig, key: GatewayCredential) =>
          isDeepStrictEqual(saved.gateway?.auth?.[key], config.gateway?.auth?.[key]);
        isCarriedBy = (config) => {
          const source = comparableConfig(config);
          return (
            !settled &&
            !mergePatchConflicts(saved, source, patch) &&
            credentials.every((key) => matches(source, key))
          );
        };
        checkInput = ({ sourceConfig, auth }) => {
          const input = comparableConfig(sourceConfig);
          if (auth?.startup && credentials.includes(auth.key) && !matches(input, auth.key)) {
            return "startup-auth-override";
          }
          if (credentials.some((key) => auth?.key !== key || !matches(input, key))) {
            return "unconfirmed";
          }
          return mergePatchConflicts(saved, input, patch) ? "unconfirmed" : undefined;
        };
      }
    },
    claim: () => {
      if (claimed) {
        return null;
      }
      claimed = true;
      let acknowledged = false;
      const acknowledge = (status: RuntimeConfigWriteApplicationStatus) => {
        if (acknowledged) {
          return;
        }
        acknowledged = true;
        delete claim.runTransaction;
        delete claim.acknowledgeDeferred;
        result.resolve(status);
      };
      const claim: RuntimeConfigWriteApplicationClaim = {
        ...(allowDeferredAcknowledgement ? { acknowledgeDeferred: acknowledge } : {}),
        settle: (status, input) => {
          if (
            !acknowledged &&
            input &&
            (status === "applied" ||
              status === "applied-restart-required" ||
              status === "restart-pending")
          ) {
            activationIssue = checkInput?.(input);
          }
          settled = true;
          acknowledge(status);
        },
        ...(runTransaction ? { runTransaction } : {}),
        ...activation,
        ...(isCarriedBy ? { isCarriedBy } : {}),
      };
      return claim;
    },
  };
}

export function attachRuntimeConfigWriteApplication<T extends object>(
  target: T,
  application: RuntimeConfigWriteApplication | undefined,
): T {
  if (application) {
    runtimeConfigWriteApplications.set(target, application);
  }
  return target;
}

export function copyRuntimeConfigWriteApplication<T extends object>(
  source: object | undefined,
  target: T,
): T {
  return attachRuntimeConfigWriteApplication(
    target,
    source ? runtimeConfigWriteApplications.get(source) : undefined,
  );
}

export function getRuntimeConfigWriteApplication(
  target: object,
): RuntimeConfigWriteApplication | undefined {
  return runtimeConfigWriteApplications.get(target);
}

export function publishRuntimeConfigWrite(params: {
  configPath: string;
  snapshot: ConfigFileSnapshot;
  sourceConfig: OpenClawConfig;
  previousSourceConfig: OpenClawConfig;
  writtenSourceConfig: OpenClawConfig;
  runtimeConfig: OpenClawConfig;
  persistedHash: string;
  deferRuntimeActivation: boolean;
  preparedCandidates: ReadonlyMap<symbol, RuntimeConfigWritePreparedCandidate>;
  writeOptions?: ConfigWriteOptions;
  afterWrite?: ConfigWriteAfterWrite;
}): void {
  const runtimeConfig = params.deferRuntimeActivation
    ? params.runtimeConfig
    : getRuntimeConfigSnapshot();
  if (!runtimeConfig) {
    return;
  }
  const application = params.writeOptions && getRuntimeConfigWriteApplication(params.writeOptions);
  const afterWrite = params.afterWrite ?? params.writeOptions?.afterWrite;
  const refresh = params.writeOptions?.runtimeRefresh;
  if (
    (!afterWrite || afterWrite.mode === "auto") &&
    !refresh?.includeAuthStoreRefs &&
    !refresh?.requireImmediateApplication
  ) {
    application?.recordConfigChange(params.previousSourceConfig, params.writtenSourceConfig);
  }
  const preparedCandidatesByOwner = new Map(
    [...params.preparedCandidates].map(([ownerId, candidate]) => [
      ownerId,
      {
        ...candidate,
        runtimeConfig:
          candidate.reapplyRuntimeOverlays?.(params.runtimeConfig) ?? candidate.runtimeConfig,
        compareConfig:
          candidate.reapplyCompareOverlays?.(params.sourceConfig) ?? candidate.compareConfig,
      },
    ]),
  );
  const publishedMetadata = getRuntimeConfigSnapshotMetadata();
  const metadata =
    runtimeConfig === getRuntimeConfigSnapshot() && publishedMetadata
      ? publishedMetadata
      : {
          revision: publishedMetadata?.revision ?? 0,
          fingerprint: hashRuntimeConfigValue(runtimeConfig),
          sourceFingerprint: hashRuntimeConfigValue(params.sourceConfig),
        };
  const runtimeRefresh = { ...params.writeOptions?.runtimeRefresh };
  delete runtimeRefresh.assertPreflightCurrent;
  delete runtimeRefresh.prepareSecrets;
  notifyRuntimeConfigWriteListeners(
    copyRuntimeConfigWriteApplication(params.writeOptions, {
      configPath: params.configPath,
      snapshot: params.snapshot,
      sourceConfig: params.sourceConfig,
      runtimeConfig,
      persistedHash: params.persistedHash,
      revision: metadata.revision,
      fingerprint: metadata.fingerprint,
      sourceFingerprint: metadata.sourceFingerprint,
      afterWrite: params.afterWrite ?? params.writeOptions?.afterWrite,
      ...(params.writeOptions?.runtimeRefresh ? { runtimeRefresh } : {}),
      ...(preparedCandidatesByOwner.size > 0 ? { preparedCandidatesByOwner } : {}),
    }),
  );
}
