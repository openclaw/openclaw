import { ErrorCodes, isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err as failure, ok, type Result } from "@openclaw/normalization-core/result";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ConfigSchemaResponse, ConfigSnapshot } from "../../api/types.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { copyToClipboard } from "../clipboard.ts";
import { formatUiError, formatUiExternalText } from "../format-error.ts";
import { isGatewayAccessDeniedError } from "../gateway-errors.ts";
import { showToast } from "../toast.ts";
import type { AppliedConfigRefresh } from "./applied-refresh.ts";
import {
  adoptConfigWriteAck,
  isConfigWriteAck,
  comparableSnapshotRaw,
  configFormForSubmit,
  assertConfigDraftCurrent,
  type ConfigSubmittedDraft,
  applyConfigSnapshot,
  serializeFormForSubmit,
  type ConfigWriteAck,
  type ConfigPatchAck,
} from "./config-draft-model.ts";
import { loadConfigSnapshot, refreshConfigSnapshotAfterMutation } from "./config-gateway-read.ts";
import {
  configMutationFailure,
  isDefinitiveConfigMutationRejection,
} from "./config-mutation-error.ts";
import {
  currentConfigConnectionEpoch,
  isCurrentConfigConnection,
  markConfigAwaitingApply,
  resolveEditableSnapshotConfig,
  type ConfigAutoSaveStatus,
  type ConfigGatewayClient,
  type ConfigReadResult,
  type LoadConfigOptions,
  type RuntimeConfigState,
  type RuntimeConfigGateway,
} from "./config-state-model.ts";

export async function refreshDraft(
  state: RuntimeConfigState,
  refreshConnectionState: () => Promise<boolean>,
  publish: () => void,
  reconcileAppliedRefresh: () => void,
): Promise<void> {
  const previousRaw =
    state.configFormMode === "form" && state.configFormDirty
      ? comparableSnapshotRaw(state.configSnapshot)
      : null;
  const client = state.client;
  const epoch = currentConfigConnectionEpoch(state);
  const loaded = await refreshConnectionState();
  if (
    loaded &&
    client &&
    isCurrentConfigConnection(state, client, epoch) &&
    previousRaw !== null &&
    comparableSnapshotRaw(state.configSnapshot) === previousRaw
  ) {
    // Upgrade/restart may replace the public revision token without changing
    // the redacted base. A changed or unavailable base must still conflict.
    state.configDraftBaseHash = state.configSnapshot?.hash ?? state.configDraftBaseHash;
    publish();
  }
  reconcileAppliedRefresh();
}

export type ConfigPatchOptions = {
  raw: string | Record<string, unknown>;
  note: string;
  /** Array paths the caller intentionally shrinks; required by the gateway's destructive-array guard. */
  replacePaths?: string[];
  /** Caller-owned lifecycle/access guard, rechecked at the final dispatch boundary. */
  canDispatch?: () => boolean;
};

export type ConfigPatchBuildResult = { options: ConfigPatchOptions } | { error: string };
type ConfigPatchBuilder = (config: Readonly<Record<string, unknown>>) => ConfigPatchBuildResult;
export type RuntimeConfigExternalMutationResult<T> =
  | {
      ok: true;
      value: T;
      refresh: { ok: true } | { ok: false; error: string };
    }
  | {
      ok: false;
      /** `deferred`: saved, and the Gateway applies it once a busy plugin reload finishes. */
      reason: "conflict" | "deferred" | "error" | "rejected" | "suspended" | "unavailable";
      error: string;
      /** With `saveStatus`: whether the shared save status shows this failure. */
      reported?: boolean;
    };

export type RuntimeConfigExternalMutationOptions<T = unknown> = {
  waitForWritesResumed?: boolean;
  canDispatch?: () => boolean;
  dispatchError?: string;
  /** Refresh only responses that changed configuration, such as completed device authorization. */
  shouldRefresh?: (value: T) => boolean;
  /** Select the persisted receipt for independent config.set/config.patch writes. */
  configWriteAck?: (value: T) => ConfigPatchAck;
  /** Report this write through the shared save status, as an edit of its own. */
  saveStatus?: ConfigExternalSaveStatus;
};

/** The owner of the edit answers the status's Retry and Discard. */
export type ConfigExternalSaveStatus = {
  retry: () => Promise<unknown>;
  discard: () => void;
};

export type ConfigMethod =
  | "config.set"
  | "config.apply"
  | "config.patch"
  | "config.openFile"
  | "config.schema";

export type ConfigWriteCoordinator = {
  hasUnacknowledgedDraftWrite: () => boolean;
  applySnapshot: (snapshot: ConfigSnapshot, options?: LoadConfigOptions) => void;
  patchForm: (path: Array<string | number>, value: unknown) => void;
  removeFormValue: (path: Array<string | number>) => void;
  setRaw: (value: string) => void;
  discardDraft: (options?: { reloadOnly?: boolean }) => Promise<void>;
  discardFormValue: (path: Array<string | number>) => Promise<boolean>;
  setWritesSuspended: (suspended: boolean, refreshAdmission?: () => Promise<void>) => void;
  waitForPendingWrites: () => Promise<void>;
  flushFormChanges: () => Promise<boolean>;
  save: (options?: { canDispatch?: () => boolean }) => Promise<boolean>;
  retry: () => Promise<boolean>;
  apply: () => Promise<boolean>;
  stageDefaultAgent: (agentId: string) => boolean;
  patch: (options: ConfigPatchOptions) => Promise<boolean>;
  patchFromSnapshot: (build: ConfigPatchBuilder) => Promise<boolean>;
  runExternalMutation: <T>(
    task: (client: GatewayBrowserClient) => Promise<T>,
    options?: RuntimeConfigExternalMutationOptions<T>,
  ) => Promise<RuntimeConfigExternalMutationResult<T>>;
  dispose: () => void;
};

export type ConfigWriteCoordinatorContext = {
  state: RuntimeConfigState;
  gateway: RuntimeConfigGateway;
  publish: () => void;
  run: <T>(task: () => Promise<T>, loadKey?: "config" | "schema") => Promise<T>;
  mutate: (task: () => void) => void;
  resetLoads: () => void;
  resetConfigLoad: () => void;
  refreshConnectionState: (
    options?: Pick<
      ConfigLoadOptions,
      "background" | "beforeApplySnapshot" | "preservePendingChanges"
    >,
  ) => Promise<boolean>;
  canCallConfigMethod: (method: ConfigMethod) => boolean;
  appliedRefresh: AppliedConfigRefresh;
  isDisposed: () => boolean;
};

export async function executeConfigExternalMutation<T>(
  state: RuntimeConfigState,
  client: GatewayBrowserClient,
  connectionEpoch: number,
  task: (client: GatewayBrowserClient) => Promise<T>,
  options: RuntimeConfigExternalMutationOptions<T>,
  refresh: () => Promise<Result<void, string>>,
  onSubmitted: ConfigSubmissionObserver,
): Promise<RuntimeConfigExternalMutationResult<T>> {
  if (!isCurrentConfigConnection(state, client, connectionEpoch)) {
    return {
      ok: false,
      reason: "unavailable",
      error: "Connection changed before the configuration update started.",
    };
  }
  if (options.canDispatch && !options.canDispatch()) {
    return {
      ok: false,
      reason: "unavailable",
      error: options.dispatchError ?? "Access changed before the configuration update started.",
    };
  }
  const submitted = {
    operation: "independent" as const,
    raw: state.configFormDirty ? state.configRawOriginal : serializeFormForSubmit(state),
    form: state.configFormOriginal,
    independentSnapshot: state.configSnapshot,
  };
  let value: T;
  try {
    value = await task(client);
    if (options.saveStatus && isCurrentConfigConnection(state, client, connectionEpoch)) {
      // Whatever this write changed, the next read says whether it took effect.
      markConfigAwaitingApply(state);
    }
  } catch (error) {
    if (!isCurrentConfigConnection(state, client, connectionEpoch)) {
      return {
        ok: false,
        reason: "unavailable",
        error: "Connection changed before the configuration update completed.",
      };
    }
    const outcome = configMutationFailure(state, error);
    const deferred =
      outcome.status !== "conflict" &&
      error instanceof GatewayRequestError &&
      isRecord(error.details) &&
      isDeferredApplication(error.details);
    if (deferred) {
      // Saved but not applied: applied-revision polling retires the waiting status.
      state.configNeedsApply = true;
    }
    return {
      ok: false,
      reason:
        outcome.status === "conflict"
          ? "conflict"
          : deferred
            ? "deferred"
            : isDefinitiveConfigMutationRejection(error)
              ? "rejected"
              : "error",
      error: outcome.message,
    };
  }
  const refreshFailure = (error: string): RuntimeConfigExternalMutationResult<T> => ({
    ok: true,
    value,
    refresh: { ok: false, error },
  });
  try {
    const receipt = options.configWriteAck?.(value);
    if (receipt && receipt.noop !== true) {
      onSubmitted({ ...submitted, ack: receipt });
      if (isCurrentConfigConnection(state, client, connectionEpoch)) {
        adoptConfigWriteAck(state, submitted, receipt);
      }
    }
    if (!isCurrentConfigConnection(state, client, connectionEpoch)) {
      return refreshFailure("Connection changed before the configuration update was refreshed.");
    }
    if (receipt?.noop !== true && options.shouldRefresh && !options.shouldRefresh(value)) {
      return { ok: true, value, refresh: { ok: true } };
    }
    const refreshed = await refresh();
    if (!isCurrentConfigConnection(state, client, connectionEpoch)) {
      return refreshFailure("Connection changed before the configuration update was refreshed.");
    }
    if (!refreshed.ok) {
      return refreshFailure(refreshed.error);
    }
    if (
      receipt?.noop === true ||
      (!receipt && state.configFormMode === "form" && state.configFormDirty)
    ) {
      // Refresh-only mutations have no write receipt. Reconcile Form edits
      // against the admitted source; overlapping changes still conflict.
      const snapshot = state.configSnapshot;
      const config = resolveEditableSnapshotConfig(snapshot);
      if (!config || !snapshot?.hash) {
        throw new Error("Config hash missing; refresh and retry.");
      }
      adoptConfigWriteAck(
        state,
        {
          raw: state.configRawOriginal,
          form: state.configFormOriginal,
          independentSnapshot: snapshot,
        },
        { config, hash: snapshot.hash },
        { raw: snapshot.raw },
      );
    }
    return { ok: true, value, refresh: { ok: true } };
  } catch (error) {
    return refreshFailure(formatUiError(error));
  }
}

type ConfigLoadOptions = LoadConfigOptions & {
  background?: boolean;
  beforeApplySnapshot?: () => void;
  draftWrites?: Pick<ConfigWriteCoordinator, "hasUnacknowledgedDraftWrite" | "applySnapshot">;
};

export function loadConfig(
  state: RuntimeConfigState,
  options: ConfigLoadOptions = {},
  isCurrentLoad: () => boolean = () => true,
): Promise<boolean> {
  return loadConfigSnapshot(
    state,
    {
      ...options,
      snapshotOwner: options.draftWrites ?? {
        hasUnacknowledgedDraftWrite: () => false,
        applySnapshot: (snapshot, loadOptions) => applyConfigSnapshot(state, snapshot, loadOptions),
      },
    },
    isCurrentLoad,
  );
}

export function refreshConfigAfterMutation(
  state: RuntimeConfigState,
  options: ConfigLoadOptions,
): Promise<Result<void, string>> {
  return refreshConfigSnapshotAfterMutation(state, {
    ...options,
    snapshotOwner: options.draftWrites ?? {
      hasUnacknowledgedDraftWrite: () => false,
      applySnapshot: (snapshot, loadOptions) => applyConfigSnapshot(state, snapshot, loadOptions),
    },
  });
}

export async function loadConfigSchema(state: RuntimeConfigState): Promise<ConfigReadResult> {
  const client = state.client;
  if (
    !client ||
    !state.connected ||
    state.configSchemaLoading ||
    !hasOperatorReadAccess(client.auth)
  ) {
    return ok(undefined);
  }
  const connectionEpoch = currentConfigConnectionEpoch(state);
  state.configSchemaLoading = true;
  try {
    const res = await client.request<ConfigSchemaResponse>("config.schema", {});
    if (!isCurrentConfigConnection(state, client, connectionEpoch)) {
      return failure("The schema refresh was superseded.");
    }
    state.configSchema = res.schema ?? null;
    state.configUiHints = res.uiHints ?? {};
    state.configSchemaVersion = res.version ?? null;
    return ok(undefined);
  } catch (err) {
    const message = formatUiError(err);
    if (isCurrentConfigConnection(state, client, connectionEpoch)) {
      state.lastError = message;
      if (state.configAutoSaveStatus === "rejected") {
        state.configAutoSaveStatus = "error";
      }
    }
    return { ...failure(message), ...(isGatewayAccessDeniedError(err) ? { denied: true } : {}) };
  } finally {
    if (isCurrentConfigConnection(state, client, connectionEpoch)) {
      state.configSchemaLoading = false;
    }
  }
}

export type ConfigSubmission = ConfigSubmittedDraft & {
  operation: "save" | "apply" | "independent";
  ack: ConfigWriteAck | null;
  /** A terminal Gateway refusal, excluding uncertain publication or transport failure. */
  rejected?: true;
};
export type ConfigSubmissionObserver = (submission: ConfigSubmission) => void;

/**
 * How a saved write reached the running Gateway. A restart-required write is saved and needs
 * a Gateway restart to finish; deferred and unapplied writes stay saved but inactive.
 */
type PersistedConfigApplication =
  | { kind: "restart-required" }
  | { kind: "deferred"; message: string | null }
  | { kind: "unapplied"; message: string };

function persistedConfigApplication(application: unknown): PersistedConfigApplication | null {
  if (!isRecord(application)) {
    return null;
  }
  const { status, reason, appliesWhen } = application;
  if (status === "applied-restart-required" || status === "restart-pending") {
    return { kind: "restart-required" };
  }
  if (status === "deferred") {
    return {
      kind: "deferred",
      message:
        typeof reason === "string" && typeof appliesWhen === "string"
          ? `${reason} ${appliesWhen}`
          : null,
    };
  }
  return typeof status === "string"
    ? { kind: "unapplied", message: t("configView.savedNotApplied") }
    : null;
}

function isDeferredApplication(details: Record<string, unknown>): boolean {
  return isRecord(details.application) && details.application.status === "deferred";
}

function persistedConfigReceipt(
  error: unknown,
): { ack: ConfigWriteAck; application: PersistedConfigApplication | null } | null {
  return error instanceof GatewayRequestError &&
    isGatewayProtocolResponseError(error) &&
    error.gatewayCode === ErrorCodes.UNAVAILABLE &&
    isRecord(error.details) &&
    error.details.publication !== "partial" &&
    error.details.publication !== "complete" &&
    isConfigWriteAck(error.details.persistedConfig)
    ? {
        ack: error.details.persistedConfig,
        application: persistedConfigApplication(error.details.application),
      }
    : null;
}

/** A restart finishes this saved write, so it reports as saved rather than failed. */
function reportRestartRequiredWrite(state: RuntimeConfigState): true {
  state.lastError = null;
  state.configAutoSaveStatus = "restart-required";
  return true;
}

/** Reports a write failure, or a saved write the Gateway has not applied yet. */
function reportWriteFailure(
  state: RuntimeConfigState,
  application: PersistedConfigApplication | null | undefined,
  outcome: { status: ConfigAutoSaveStatus; message: string },
): void {
  state.lastError =
    (application?.kind !== "restart-required" && application?.message) || outcome.message;
  state.configAutoSaveStatus = application ? "deferred" : outcome.status;
}

export async function submitConfigDraft(
  state: RuntimeConfigState,
  mode: "auto" | "save" | "apply",
  onSubmitted: ConfigSubmissionObserver | undefined,
  canDispatch: () => boolean,
): Promise<boolean> {
  const client = state.client;
  const canSubmitDraft = () =>
    mode !== "auto" || (state.configFormDirty && state.configFormMode === "form");
  if (!client || !state.connected || !canSubmitDraft() || state.configRecoveryError !== null) {
    return false;
  }
  const connectionEpoch = currentConfigConnectionEpoch(state);
  const isCurrent = () => isCurrentConfigConnection(state, client, connectionEpoch);
  const busyKey = mode === "auto" ? null : mode === "apply" ? "configApplying" : "configSaving";
  // Manual writes claim busy before parsing; autosave leaves editors interactive.
  if (busyKey) {
    state[busyKey] = true;
    state.lastError = null;
    state.chatError = null;
  }
  let submittedFormRaw: string | null = null;
  let submission: ConfigSubmission | null = null;
  try {
    if (state.configRawOriginalParsePending) {
      // JSON5 originals load lazily; capture the submitted bytes only afterward.
      await state.configRawOriginalParsePending;
    }
    if (!isCurrent() || !canSubmitDraft()) {
      return false;
    }
    assertConfigDraftCurrent(state);
    const raw = serializeFormForSubmit(state);
    const submitted = {
      operation: mode === "apply" ? ("apply" as const) : ("save" as const),
      raw,
      form: configFormForSubmit(state),
      independentSnapshot: null,
    };
    submittedFormRaw = state.configFormMode === "form" ? raw : null;
    const baseHash = state.configDraftBaseHash ?? state.configSnapshot?.hash;
    if (!baseHash) {
      state.lastError = "Config hash missing; reload and retry.";
      state.configAutoSaveStatus = "error";
      return false;
    }
    if (!canDispatch()) {
      return false;
    }
    if (mode === "auto") {
      state.configAutoSaveStatus = "saving";
      state.lastError = null;
      state.chatError = null;
    }
    // Dispatch bytes let reconnect recognize a committed write whose ack was lost.
    submission = { ...submitted, ack: null };
    onSubmitted?.(submission);
    const ack = await client.request<ConfigWriteAck>(
      mode === "apply" ? "config.apply" : "config.set",
      { raw, baseHash, ...(mode === "apply" ? { sessionKey: state.applySessionKey } : {}) },
    );
    // Report before the epoch fence: teardown can flush against this flight's ack.
    onSubmitted?.({ ...submitted, ack });
    if (!isCurrent()) {
      return false;
    }
    adoptConfigWriteAck(state, submitted, ack);
    if (mode === "apply") {
      state.configNeedsApply = false;
    } else {
      markConfigAwaitingApply(state);
    }
    // Manual writes refresh resolved values and applied revision truth. Autosave
    // already has its authoritative hash and must not lock editors with a reload.
    if (mode !== "auto") {
      await loadConfig(state);
      if (!isCurrent()) {
        return false;
      }
    }
    if (mode !== "apply" && state.configAutoSaveStatus !== "conflict") {
      state.configAutoSaveStatus = state.configFormDirty ? "idle" : "saved";
      if (state.configAutoSaveStatus === "saved") {
        state.configSaveReceipts += 1;
      }
    }
    return true;
  } catch (err) {
    if (isCurrent()) {
      const persisted = persistedConfigReceipt(err);
      if (submission && persisted) {
        onSubmitted?.({ ...submission, ack: persisted.ack });
        const adoptedStatus = adoptConfigWriteAck(state, submission, persisted.ack);
        state.configNeedsApply = true;
        if (adoptedStatus === "conflict") {
          return false;
        }
        if (persisted.application?.kind === "restart-required") {
          return reportRestartRequiredWrite(state);
        }
      }
      const outcome = configMutationFailure(state, err, submittedFormRaw);
      // A response can follow persistence without completing runtime apply.
      // Only a pre-write refusal or confirmed rollback retires the receipt.
      if (
        submission &&
        state.configRecoveryError === null &&
        isDefinitiveConfigMutationRejection(err)
      ) {
        onSubmitted?.({ ...submission, rejected: true });
      }
      reportWriteFailure(state, persisted?.application, outcome);
    }
    return false;
  } finally {
    if (busyKey && isCurrent()) {
      state[busyKey] = false;
    }
  }
}

/**
 * Teardown flush after an in-flight save: submits the latest draft once,
 * replaying edits on that flight's canonical acknowledgement. Callers skip
 * the flush when no acknowledgement exists.
 */
export function teardownFlushConfigDraft(
  state: RuntimeConfigState,
  client: GatewayBrowserClient,
  submitted: ConfigSubmittedDraft,
  ack: ConfigWriteAck,
  canDispatch: () => boolean,
): void {
  adoptConfigWriteAck(state, submitted, ack);
  if (!canDispatch() || !state.configFormDirty) {
    return;
  }
  try {
    assertConfigDraftCurrent(state);
  } catch (error) {
    const outcome = configMutationFailure(state, error);
    state.lastError = outcome.message;
    state.configAutoSaveStatus = outcome.status;
    return;
  }
  const draft = {
    raw: serializeFormForSubmit(state),
    form: configFormForSubmit(state),
    independentSnapshot: null,
  };
  void client
    .request<ConfigWriteAck>("config.set", { raw: draft.raw, baseHash: ack.hash })
    .then((receipt) => adoptConfigWriteAck(state, draft, receipt))
    .catch(() => undefined);
}

export async function patchConfig(
  state: RuntimeConfigState,
  options: ConfigPatchOptions,
  onSubmitted: ConfigSubmissionObserver,
): Promise<boolean> {
  const client = state.client;
  const currentSnapshot = state.configSnapshot;
  if (!client || !state.connected || !currentSnapshot) {
    return false;
  }
  const connectionEpoch = currentConfigConnectionEpoch(state);
  const baseHash = currentSnapshot.hash;
  const currentConfig = resolveEditableSnapshotConfig(currentSnapshot);
  if (!baseHash || !currentConfig) {
    state.lastError = "Config hash missing; refresh and retry.";
    state.configAutoSaveStatus = "conflict";
    return false;
  }
  if (options.canDispatch && !options.canDispatch()) {
    return false;
  }
  const draftStatus = state.configFormDirty ? state.configAutoSaveStatus : "idle";
  const submitted = {
    operation: "independent" as const,
    raw: state.configRawOriginal,
    form: state.configFormOriginal,
    independentSnapshot: currentSnapshot,
  };
  state.configAutoSaveStatus = "saving";
  state.lastError = null;
  state.chatError = null;
  try {
    const ack = await client.request<ConfigPatchAck>("config.patch", {
      baseHash,
      raw: typeof options.raw === "string" ? options.raw : JSON.stringify(options.raw),
      sessionKey: state.applySessionKey,
      note: options.note,
      ...(options.replacePaths?.length ? { replacePaths: options.replacePaths } : {}),
    });
    const receipt = {
      config: ack.noop === true ? currentConfig : ack.config,
      hash: ack.noop === true ? baseHash : ack.hash,
    };
    onSubmitted({ ...submitted, ack: receipt });
    if (!isCurrentConfigConnection(state, client, connectionEpoch)) {
      return false;
    }
    const adoptedStatus = adoptConfigWriteAck(state, submitted, receipt, {
      raw: ack.noop === true ? currentSnapshot.raw : undefined,
    });
    if (ack.noop !== true) {
      // The commit is authoritative; polling config.get reconciles applied truth.
      markConfigAwaitingApply(state);
    }
    state.configAutoSaveStatus =
      adoptedStatus === "conflict"
        ? "conflict"
        : state.configFormDirty && draftStatus === "paused"
          ? "paused"
          : state.configFormDirty
            ? "idle"
            : "saved";
    if (state.configAutoSaveStatus === "saved") {
      state.configSaveReceipts += 1;
    }
    return true;
  } catch (err) {
    if (isCurrentConfigConnection(state, client, connectionEpoch)) {
      const persisted = persistedConfigReceipt(err);
      if (persisted) {
        // This negative response confirms persistence, not runtime application.
        onSubmitted({ ...submitted, ack: persisted.ack });
        const adoptedStatus = adoptConfigWriteAck(state, submitted, persisted.ack);
        state.configNeedsApply = true;
        if (adoptedStatus === "conflict") {
          return false;
        }
      }
      if (persisted?.application?.kind === "restart-required") {
        return reportRestartRequiredWrite(state);
      }
      reportWriteFailure(state, persisted?.application, configMutationFailure(state, err));
    }
    return false;
  }
}

export async function lookupConfigSchemaPath(
  state: { client: ConfigGatewayClient | null; connected: boolean },
  path: string,
): Promise<unknown> {
  const client = state.client;
  if (!client || !state.connected) {
    return null;
  }
  const connectionEpoch = currentConfigConnectionEpoch(state);
  try {
    const result = await client.request("config.schema.lookup", { path });
    return isCurrentConfigConnection(state, client, connectionEpoch) ? result : null;
  } catch (error) {
    if (!isCurrentConfigConnection(state, client, connectionEpoch)) {
      return null;
    }
    throw error;
  }
}

export async function openConfigFile(state: RuntimeConfigState): Promise<void> {
  const client = state.client;
  if (!client || !state.connected) {
    return;
  }
  const connectionEpoch = currentConfigConnectionEpoch(state);
  const isCurrent = () => isCurrentConfigConnection(state, client, connectionEpoch);
  if (state.configAutoSaveStatus !== "rejected") {
    state.lastError = null;
  }
  state.chatError = null;
  const publishFailure = async (error: string, path?: string | null) => {
    if (!isCurrent()) {
      return;
    }
    let message = error;
    if (path) {
      message += (await copyToClipboard(path))
        ? `\n\n${t("configView.filePathCopied", { path })}`
        : `\n\n${t("configView.filePath", { path })}`;
    }
    if (isCurrent()) {
      state.lastError = formatUiExternalText(message);
      if (state.configAutoSaveStatus === "rejected") {
        state.configAutoSaveStatus = "error";
      }
      showToast({ severity: "error", message: state.lastError });
    }
  };
  try {
    const res = await client.request<{ ok: boolean; path?: string; error?: string }>(
      "config.openFile",
      {},
    );
    if (!isCurrent()) {
      return;
    }
    if (!res.ok) {
      await publishFailure(
        formatUiExternalText(res.error, t("configView.fileOpenFailed")),
        res.path || state.configSnapshot?.path,
      );
      return;
    }
    showToast({ severity: "success", message: t("configView.fileOpenedOnGateway") });
  } catch (err) {
    await publishFailure(formatUiError(err), state.configSnapshot?.path);
  }
}
