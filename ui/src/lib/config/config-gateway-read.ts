import { err as failure, ok, type Result } from "@openclaw/normalization-core/result";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ConfigSnapshot } from "../../api/types.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { isGatewayAccessDeniedError } from "../gateway-errors.ts";
import { configMutationFailure } from "./config-mutation-error.ts";
import {
  beginConfigRead,
  currentConfigConnectionEpoch,
  currentConfigRead,
  isCurrentConfigConnection,
  isCurrentRequest,
  type ConfigRead,
  type ConfigReadResult,
  type LoadConfigOptions,
  type RuntimeConfigState,
} from "./config-state-model.ts";

export type ConfigSnapshotLoadOptions = LoadConfigOptions & {
  background?: boolean;
  beforeApplySnapshot?: () => void;
  onReadFailure?: () => boolean;
  snapshotOwner: {
    hasUnacknowledgedDraftWrite: () => boolean;
    applySnapshot: (snapshot: ConfigSnapshot, options?: LoadConfigOptions) => void;
  };
};

const CONFIG_READ_RETRY_DELAY_MS = 5_000;
const failedReads = new WeakMap<
  RuntimeConfigState,
  { connectionEpoch: number; at: number; denied: boolean }
>();

function canStartConfigRead(state: RuntimeConfigState): boolean {
  const client = state.client;
  return Boolean(client && state.connected && hasOperatorReadAccess(client.auth));
}

export function canEnsureConfigRead(state: RuntimeConfigState): boolean {
  if (!canStartConfigRead(state)) {
    return false;
  }
  const failed = failedReads.get(state);
  return (
    !failed ||
    failed.connectionEpoch !== currentConfigConnectionEpoch(state) ||
    (!failed.denied && Date.now() - failed.at >= CONFIG_READ_RETRY_DELAY_MS)
  );
}

function startConfigLoad(
  state: RuntimeConfigState,
  options: ConfigSnapshotLoadOptions,
  isCurrentLoad: () => boolean = () => true,
): ConfigRead | null {
  const client = state.client;
  if (!client || !canStartConfigRead(state)) {
    return null;
  }
  const read = beginConfigRead(state, client);
  void readConfig(state, read, options, isCurrentLoad).then((result) => {
    if (currentConfigRead(state) === read) {
      state.configReadFailed = !result.ok;
      if (!options.background) {
        if (result.ok) {
          failedReads.delete(state);
        } else {
          failedReads.set(state, {
            connectionEpoch: read.connectionEpoch,
            at: Date.now(),
            denied: result.denied === true,
          });
        }
      }
    }
    read.completion.resolve(result);
  });
  return read;
}

export function loadConfigSnapshot(
  state: RuntimeConfigState,
  options: ConfigSnapshotLoadOptions,
  isCurrentLoad: () => boolean = () => true,
): Promise<boolean> {
  const read = startConfigLoad(state, options, isCurrentLoad);
  return read ? read.completion.promise.then((result) => result.ok) : Promise.resolve(false);
}

export async function refreshConfigSnapshotAfterMutation(
  state: RuntimeConfigState,
  options: ConfigSnapshotLoadOptions,
): Promise<Result<void, string>> {
  let read = startConfigLoad(state, options);
  if (!read) {
    return failure("Configuration is unavailable; reconnect and try again.");
  }
  const { client, connectionEpoch } = read;
  while (true) {
    const result = await read.settled;
    if (!isCurrentConfigConnection(state, client, connectionEpoch)) {
      return failure("Connection changed before the configuration update was refreshed.");
    }
    const latest = currentConfigRead(state);
    if (!latest) {
      return failure("The configuration refresh was superseded by a configuration write.");
    }
    if (latest === read) {
      return result;
    }
    read = latest;
  }
}

async function readConfig(
  state: RuntimeConfigState,
  { client, connectionEpoch, version }: ConfigRead,
  options: ConfigSnapshotLoadOptions,
  isCurrentLoad: () => boolean,
): Promise<ConfigReadResult> {
  const isCurrent = () =>
    isCurrentLoad() && isCurrentRequest(state, version, client, connectionEpoch);
  if (!options.background) {
    state.configLoading = true;
  }
  if (
    !options.snapshotOwner.hasUnacknowledgedDraftWrite() &&
    state.configAutoSaveStatus !== "conflict" &&
    state.configAutoSaveStatus !== "rejected" &&
    state.configAutoSaveStatus !== "deferred" &&
    (!options.background || state.configAutoSaveStatus !== "error")
  ) {
    state.lastError = null;
    state.chatError = null;
  }
  try {
    const res = await client.request<ConfigSnapshot>("config.get", {});
    if (!isCurrent()) {
      return failure("The configuration refresh was superseded.");
    }
    state.configValid = typeof res.valid === "boolean" ? res.valid : null;
    state.configIssues = Array.isArray(res.issues) ? res.issues : [];
    if (res.writeError) {
      const outcome = configMutationFailure(state, new GatewayRequestError(res.writeError));
      state.lastError = outcome.message;
      state.configAutoSaveStatus = "error";
      options.onReadFailure?.();
      return failure(outcome.message);
    }
    if (state.configRecoveryError !== null && (!res.exists || !res.valid)) {
      return failure(state.configRecoveryError);
    }
    options.beforeApplySnapshot?.();
    if (!isCurrent()) {
      return failure("The configuration refresh was superseded.");
    }
    options.snapshotOwner.applySnapshot(res, options);
    if (
      !options.background &&
      !state.configFormDirty &&
      state.configAutoSaveStatus !== "deferred" &&
      !options.snapshotOwner.hasUnacknowledgedDraftWrite()
    ) {
      if (
        state.configAutoSaveStatus === "error" ||
        state.configAutoSaveStatus === "conflict" ||
        state.configAutoSaveStatus === "rejected"
      ) {
        state.configAutoSaveStatus = "idle";
      }
      state.lastError = null;
    }
    return ok(undefined);
  } catch (error) {
    if (!isCurrent()) {
      return failure("The configuration refresh was superseded.");
    }
    const outcome = configMutationFailure(state, error);
    if (!options.onReadFailure?.()) {
      state.lastError = outcome.message;
      if (
        state.configAutoSaveStatus === "rejected" ||
        options.snapshotOwner.hasUnacknowledgedDraftWrite()
      ) {
        state.configAutoSaveStatus = "error";
      }
    }
    return {
      ...failure(outcome.message),
      ...(isGatewayAccessDeniedError(error) ? { denied: true } : {}),
    };
  } finally {
    if (isCurrentRequest(state, version, client, connectionEpoch)) {
      state.configLoading = false;
    }
  }
}
