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
import { parseJson5Text } from "../json5-runtime.ts";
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
import {
  loadConfigSnapshot,
  refreshConfigSnapshotAfterMutation,
  type ConfigSnapshotLoadOptions,
} from "./config-gateway-read.ts";
import {
  configMutationFailure,
  isDefinitiveConfigMutationRejection,
} from "./config-mutation-error.ts";
import {
  currentConfigConnectionEpoch,
  isCurrentConfigConnection,
  markConfigAwaitingApply,
  resolveEditableSnapshotConfig,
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
    state.configDraftBaseHash = state.configSnapshot?.hash ?? state.configDraftBaseHash;
    publish();
  }
  reconcileAppliedRefresh();
}

export type ConfigPatchOptions = {
  raw: string | Record<string, unknown>;
  note: string;
  replacePaths?: string[];
  canDispatch?: () => boolean;
  onValidationRejected?: () => void;
  reportStartRefusal?: () => boolean;
};

export type ConfigPatchLifecycle = {
  onDispatched?: () => void;
  isSuperseded?: () => boolean;
};

const configPatchLifecycles = new WeakMap<ConfigPatchOptions, ConfigPatchLifecycle>();

export function attachConfigPatchLifecycle<T extends ConfigPatchOptions>(
  options: T,
  lifecycle: ConfigPatchLifecycle,
): T {
  configPatchLifecycles.set(options, lifecycle);
  return options;
}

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
      reason: "conflict" | "deferred" | "error" | "rejected" | "suspended" | "unavailable";
      error: string;
      reported?: boolean;
    };

export type RuntimeConfigExternalMutationOptions<T = unknown> = {
  waitForWritesResumed?: boolean;
  canDispatch?: () => boolean;
  dispatchError?: string;
  shouldRefresh?: (value: T) => boolean;
  configWriteAck?: (value: T) => ConfigPatchAck;
  saveStatus?: ConfigExternalSaveStatus;
};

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

export type ConfigFieldFailureReporter = (
  reason: "unconfirmed" | "rejected" | "deferred" | "discard-read-failed",
) => boolean;

export type ConfigWriteCoordinator = {
  hasUnacknowledgedDraftWrite: () => boolean;
  applySnapshot: (snapshot: ConfigSnapshot, options?: LoadConfigOptions) => void;
  patchForm: (path: Array<string | number>, value: unknown) => void;
  removeFormValue: (path: Array<string | number>) => void;
  setRaw: (value: string) => void;
  discardDraft: (options?: { reloadOnly?: boolean }) => Promise<void>;
  discardFormValue: (
    path: Array<string | number>,
    reportFailure?: ConfigFieldFailureReporter,
  ) => Promise<boolean>;
  setWritesSuspended: (suspended: boolean, refreshAdmission?: () => Promise<void>) => void;
  waitForPendingWrites: () => Promise<void>;
  flushFormChanges: (reportFailure?: ConfigFieldFailureReporter) => Promise<boolean>;
  save: (options?: { canDispatch?: () => boolean }) => Promise<boolean>;
  readonly retryBlockedByGateway: boolean;
  retry: () => Promise<boolean>;
  apply: () => Promise<boolean>;
  stageDefaultAgent: (agentId: string) => boolean;
  patch: (options: ConfigPatchOptions, onFailureReported?: () => void) => Promise<boolean>;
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
  scheduleBackground?: (task: () => Promise<void>) => Promise<void>;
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

type ConfigLoadOptions = Omit<ConfigSnapshotLoadOptions, "snapshotOwner"> & {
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
  rejected?: true;
};
export type ConfigSubmissionObserver = (submission: ConfigSubmission) => void;

function isDeferredApplication(details: Record<string, unknown>): boolean {
  return isRecord(details.application) && details.application.status === "deferred";
}

function persistedConfigReceipt(error: unknown): { ack: ConfigWriteAck; deferred: boolean } | null {
  return error instanceof GatewayRequestError &&
    isGatewayProtocolResponseError(error) &&
    error.gatewayCode === ErrorCodes.UNAVAILABLE &&
    isRecord(error.details) &&
    error.details.publication !== "partial" &&
    error.details.publication !== "complete" &&
    isConfigWriteAck(error.details.persistedConfig)
    ? {
        ack: error.details.persistedConfig,
        deferred: isDeferredApplication(error.details),
      }
    : null;
}

function formatConfigDraftMutationError(error: unknown, submittedRaw: string | null): string {
  const formatted = formatUiError(error);
  let message = error instanceof GatewayRequestError ? `${error.name}: ${formatted}` : formatted;
  if (!submittedRaw || !(error instanceof GatewayRequestError) || !isRecord(error.details)) {
    return message;
  }
  const issues = error.details.issues;
  if (!Array.isArray(issues)) {
    return message;
  }
  const summaryPrefix = `${error.name}: invalid config: `;
  if (!message.startsWith(summaryPrefix)) {
    return message;
  }
  let submittedForm: unknown;
  try {
    submittedForm = parseJson5Text(submittedRaw);
  } catch {
    return message;
  }
  if (!isRecord(submittedForm)) {
    return message;
  }
  let offset = summaryPrefix.length;
  for (const issue of issues) {
    if (
      !isRecord(issue) ||
      typeof issue.path !== "string" ||
      typeof issue.message !== "string" ||
      !message.startsWith(`${issue.path}: ${issue.message}`, offset)
    ) {
      break;
    }
    const displayPath = formatConfigIssuePathFromDraft(issue.path, submittedForm);
    if (displayPath !== issue.path) {
      message = `${message.slice(0, offset)}${displayPath}${message.slice(offset + issue.path.length)}`;
    }
    offset += displayPath.length + 2 + issue.message.length;
    if (!message.startsWith("; ", offset)) {
      break;
    }
    offset += 2;
  }
  return message;
}

function formatConfigIssuePathFromDraft(path: string, draft: unknown): string {
  const segments = path.split(".");

  const visit = (value: unknown, offset: number): string[] => {
    if (offset === segments.length) {
      return [""];
    }
    const segment = segments[offset];
    if (segment === undefined) {
      return [];
    }
    if (Array.isArray(value)) {
      const index = Number(segment);
      if (!/^\d+$/u.test(segment) || !Number.isSafeInteger(index) || !Object.hasOwn(value, index)) {
        return [segments.slice(offset).join(".")];
      }
      return visit(value[index], offset + 1).map((tail) =>
        tail ? `#${index + 1}.${tail}` : `#${index + 1}`,
      );
    }
    if (!isRecord(value)) {
      return [segments.slice(offset).join(".")];
    }

    const matches = Object.keys(value).flatMap((key) => {
      const keySegments = key.split(".");
      if (
        keySegments.length > segments.length - offset ||
        !keySegments.every((keySegment, index) => keySegment === segments[offset + index])
      ) {
        return [];
      }
      return visit(value[key], offset + keySegments.length).map((tail) =>
        tail ? `${key}.${tail}` : key,
      );
    });
    return matches.length > 0 ? matches : [segments.slice(offset).join(".")];
  };

  const displayPaths = new Set(visit(draft, 0));
  return displayPaths.size === 1 ? (displayPaths.values().next().value ?? path) : path;
}

export async function submitConfigDraft(
  state: RuntimeConfigState,
  mode: "auto" | "save" | "apply",
  onSubmitted: ConfigSubmissionObserver | undefined,
  canDispatch: () => boolean,
  reportFailure?: ConfigFieldFailureReporter,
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
  if (busyKey) {
    state[busyKey] = true;
    state.lastError = null;
    state.chatError = null;
  }
  let submittedFormRaw: string | null = null;
  let submission: ConfigSubmission | null = null;
  try {
    if (state.configRawOriginalParsePending) {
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
    submission = { ...submitted, ack: null };
    onSubmitted?.(submission);
    const ack = await client.request<ConfigWriteAck>(
      mode === "apply" ? "config.apply" : "config.set",
      { raw, baseHash, ...(mode === "apply" ? { sessionKey: state.applySessionKey } : {}) },
    );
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
      }
      const outcome = configMutationFailure(
        state,
        err,
        formatConfigDraftMutationError(err, submittedFormRaw),
      );
      const rejected = isDefinitiveConfigMutationRejection(err);
      if (submission && state.configRecoveryError === null && rejected) {
        onSubmitted?.({ ...submission, rejected: true });
        reportFailure?.("rejected");
      }
      const unconfirmed =
        submission !== null &&
        !rejected &&
        !persisted &&
        outcome.status === "error" &&
        state.configRecoveryError === null;
      if (unconfirmed && reportFailure?.("unconfirmed")) {
        state.lastError = null;
        state.configAutoSaveStatus = "unconfirmed";
      } else {
        state.lastError = outcome.message;
        state.configAutoSaveStatus = persisted?.deferred ? "deferred" : outcome.status;
        if (submission && persisted?.deferred) {
          reportFailure?.("deferred");
        }
      }
    }
    return false;
  } finally {
    if (busyKey && isCurrent()) {
      state[busyKey] = false;
    }
  }
}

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
): Promise<
  "saved" | "failed" | "reported-failure" | "start-refusal-handled" | "superseded-failure"
> {
  const client = state.client;
  const currentSnapshot = state.configSnapshot;
  if (!client || !state.connected || !currentSnapshot) {
    return "failed";
  }
  const connectionEpoch = currentConfigConnectionEpoch(state);
  const baseHash = currentSnapshot.hash;
  const currentConfig = resolveEditableSnapshotConfig(currentSnapshot);
  if (!baseHash || !currentConfig) {
    state.lastError = "Config hash missing; refresh and retry.";
    state.configAutoSaveStatus = "conflict";
    return "reported-failure";
  }
  if (options.canDispatch && !options.canDispatch()) {
    return "failed";
  }
  const draftStatus = state.configFormDirty ? state.configAutoSaveStatus : "idle";
  const previousStatus = state.configAutoSaveStatus;
  const previousError = state.lastError;
  const submitted = {
    operation: "independent" as const,
    raw: state.configRawOriginal,
    form: state.configFormOriginal,
    independentSnapshot: currentSnapshot,
  };
  state.configAutoSaveStatus = "saving";
  state.lastError = null;
  state.chatError = null;
  const lifecycle = configPatchLifecycles.get(options);
  try {
    const ack = await client.request<ConfigPatchAck>(
      "config.patch",
      {
        baseHash,
        raw: typeof options.raw === "string" ? options.raw : JSON.stringify(options.raw),
        sessionKey: state.applySessionKey,
        note: options.note,
        ...(options.replacePaths?.length ? { replacePaths: options.replacePaths } : {}),
      },
      lifecycle?.onDispatched ? { onSent: () => lifecycle.onDispatched?.() } : undefined,
    );
    const receipt = {
      config: ack.noop === true ? currentConfig : ack.config,
      hash: ack.noop === true ? baseHash : ack.hash,
    };
    onSubmitted({ ...submitted, ack: receipt });
    if (!isCurrentConfigConnection(state, client, connectionEpoch)) {
      return "failed";
    }
    const adoptedStatus = adoptConfigWriteAck(state, submitted, receipt, {
      raw: ack.noop === true ? currentSnapshot.raw : undefined,
    });
    if (ack.noop !== true) {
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
    return "saved";
  } catch (err) {
    if (isCurrentConfigConnection(state, client, connectionEpoch)) {
      const persisted = persistedConfigReceipt(err);
      if (
        options.reportStartRefusal &&
        !persisted &&
        isGatewayProtocolResponseError(err) &&
        err.gatewayCode === ErrorCodes.UNAVAILABLE &&
        err.retryable &&
        err.responsePayload === undefined &&
        isRecord(err.details) &&
        err.details.reason === "request-start-timeout" &&
        err.details.publication === undefined &&
        options.reportStartRefusal()
      ) {
        if (state.configAutoSaveStatus === "saving") {
          state.configAutoSaveStatus = previousStatus;
          state.lastError ??= previousError;
        }
        return "start-refusal-handled";
      }
      if (persisted) {
        onSubmitted({ ...submitted, ack: persisted.ack });
        const adoptedStatus = adoptConfigWriteAck(state, submitted, persisted.ack);
        state.configNeedsApply = true;
        if (adoptedStatus === "conflict") {
          return "reported-failure";
        }
      }
      const hasPublicationOutcome =
        err instanceof GatewayRequestError &&
        isRecord(err.details) &&
        (err.details.publication === "partial" || err.details.publication === "complete");
      const outcome = configMutationFailure(state, err);
      if (
        !persisted &&
        !hasPublicationOutcome &&
        state.configRecoveryError === null &&
        outcome.status !== "conflict" &&
        lifecycle?.isSuperseded?.()
      ) {
        if (outcome.status === "rejected") {
          options.onValidationRejected?.();
        }
        state.configAutoSaveStatus = "saving";
        return "superseded-failure";
      }
      state.lastError = outcome.message;
      state.configAutoSaveStatus = persisted?.deferred ? "deferred" : outcome.status;
      if (outcome.status === "rejected") {
        options.onValidationRejected?.();
      }
      return "reported-failure";
    }
    return "failed";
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
