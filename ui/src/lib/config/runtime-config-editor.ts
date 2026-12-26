import { createDeferredCore } from "../../../../src/shared/deferred.js";
import { registerListener } from "../../../../src/shared/listeners.js";
import { registerControlUiReloadGuard } from "../../app/document-reload-guard.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { registerSettingsSidebarEnglish } from "../../i18n/locales/en-settings-sidebar.ts";
import { formatUiError } from "../format-error.ts";
import { listen } from "../reactive/listener.ts";
import { showToast } from "../toast.ts";
import { createAppliedConfigRefreshOwner } from "./applied-refresh.ts";
import { applyConfigSnapshot, clearConfigDraftTracking } from "./config-draft-model.ts";
import {
  loadConfig,
  loadConfigSchema,
  lookupConfigSchemaPath,
  openConfigFile,
  type ConfigWriteCoordinator,
  type ConfigWriteCoordinatorContext,
  type ConfigMethod,
} from "./config-gateway-operations.ts";
import { canEnsureConfigRead } from "./config-gateway-read.ts";
import { createConfigSavedNotice } from "./config-saved-notice.ts";
import {
  agentConfigEntry,
  clearConfigRequestVersions,
  type createInitialConfigState,
  currentConfigConnectionEpoch,
  currentConfigRead,
  isCurrentConfigConnection,
  type RuntimeConfigGateway,
  type ConfigReadResult,
  type RuntimeConfigState,
} from "./config-state-model.ts";
import { createConfigWriteCoordinator } from "./config-write-coordinator.ts";

registerSettingsSidebarEnglish();

export function createRuntimeConfigEditor(
  state: ReturnType<typeof createInitialConfigState>,
  gateway: RuntimeConfigGateway,
  canCallConfigMethod: (
    method: ConfigMethod,
    options?: { requireAdvertisement?: boolean },
  ) => boolean,
  bootstrap?: {
    current: () => Record<string, unknown> | null;
    subscribe: (listener: () => void) => () => void;
    scheduleBackground?: (task: () => Promise<void>) => Promise<void>;
  },
  initialRead?: Promise<unknown>,
) {
  if (state.configSnapshot) {
    applyConfigSnapshot(state, state.configSnapshot);
  }
  const canReload = () =>
    !state.configFormDirty &&
    !state.configSaving &&
    !state.configApplying &&
    !writes.hasUnacknowledgedDraftWrite();
  const stopReloadGuard = registerControlUiReloadGuard(canReload, () =>
    showToast({ severity: "error", message: t("configView.reloadBlocked") }),
  );
  const stopBeforeUnload =
    typeof window === "undefined"
      ? undefined
      : listen(window, "beforeunload", (event) => {
          if (!canReload()) {
            event.preventDefault();
            event.returnValue = "";
          }
        });
  const listeners = new Set<(state: RuntimeConfigState) => void>();
  const loads = new Map<"config" | "schema", Promise<unknown>>();
  let schemaRead: Promise<ConfigReadResult> | null = null;
  let schemaDemand: RuntimeConfigState["client"] | "admitted" = null;
  let explicitSchemaDemand = false;
  let schemaReadIsExplicit = false;
  let failedAutomaticSchemaEpoch: number | null = null;
  let disposed = false;

  const publish = () => {
    if (disposed) {
      return;
    }
    if (
      !schemaRead &&
      (schemaDemand === "admitted" || (schemaDemand && schemaDemand === state.client)) &&
      canLoadConfigSchema()
    ) {
      if (explicitSchemaDemand) {
        void loadSchema(true);
      } else if (failedAutomaticSchemaEpoch !== currentConfigConnectionEpoch(state)) {
        void scheduleSchemaRefresh(schemaRead);
      }
    }
    savedNotice.sync();
    for (const listener of listeners) {
      listener(state);
    }
  };
  const savedNotice = createConfigSavedNotice(state, publish);
  const stopBootstrap = bootstrap?.subscribe(publish);
  const run = async <T>(task: () => Promise<T>, loadKey?: "config" | "schema"): Promise<T> => {
    let result: Promise<T> | undefined;
    try {
      result = task();
      if (loadKey) {
        loads.set(loadKey, result);
      }
      publish();
      return await result;
    } finally {
      try {
        publish();
      } finally {
        if (loadKey && loads.get(loadKey) === result) {
          loads.delete(loadKey);
        }
      }
    }
  };
  const mutate = (task: () => void) => {
    task();
    publish();
  };
  const loadConfigOnce = (task: () => Promise<unknown>) =>
    loads.get("config") ?? run(task, "config");
  const loadSchema = (explicit = false) => {
    if (explicit) {
      explicitSchemaDemand = false;
      failedAutomaticSchemaEpoch = null;
    }
    if (canLoadConfigSchema()) {
      schemaDemand = "admitted";
    }
    if (loads.has("schema") && schemaRead) {
      schemaReadIsExplicit ||= explicit;
      return schemaRead;
    }
    schemaReadIsExplicit = explicit;
    return run(() => (schemaRead = loadConfigSchema(state)), "schema");
  };

  const queuedAutomatic = new Map<
    "applied" | "schema",
    {
      client: NonNullable<RuntimeConfigState["client"]>;
      epoch: number;
      token: unknown;
      guards: Array<() => boolean>;
      promise: Promise<void>;
    }
  >();
  const scheduleAutomatic = (
    key: "applied" | "schema",
    token: unknown,
    guard: () => boolean,
    task: () => Promise<void>,
  ): Promise<void> => {
    const client = state.client;
    const epoch = currentConfigConnectionEpoch(state);
    if (!client) {
      return Promise.resolve();
    }
    const previous = queuedAutomatic.get(key);
    if (previous?.client === client && previous.epoch === epoch && previous.token === token) {
      previous.guards.push(guard);
      return previous.promise;
    }
    const completion = createDeferredCore();
    const queued = { client, epoch, token, guards: [guard], promise: completion.promise };
    queuedAutomatic.set(key, queued);
    const isCurrent = () =>
      !disposed &&
      isCurrentConfigConnection(state, client, epoch) &&
      canLoadConfigSchema() &&
      hasOperatorReadAccess(client.auth) &&
      queued.guards.some((check) => check());
    const runAutomatic = async () => {
      if (queuedAutomatic.get(key) === queued) {
        queuedAutomatic.delete(key);
      }
      if (isCurrent()) {
        await task();
      }
    };
    const failed = (error: unknown) => {
      if (isCurrent()) {
        if (key === "schema") {
          failedAutomaticSchemaEpoch = epoch;
        }
        state.lastError = formatUiError(error);
        publish();
      }
      completion.resolve();
    };
    try {
      const scheduled = bootstrap?.scheduleBackground?.(runAutomatic) ?? runAutomatic();
      void scheduled.then(completion.resolve, failed).finally(() => {
        if (queuedAutomatic.get(key) === queued) {
          queuedAutomatic.delete(key);
        }
      });
    } catch (error) {
      if (queuedAutomatic.get(key) === queued) {
        queuedAutomatic.delete(key);
      }
      failed(error);
    }
    return completion.promise;
  };
  const scheduleSchemaRefresh = (previous: Promise<ConfigReadResult> | null) =>
    scheduleAutomatic(
      "schema",
      previous,
      () => schemaRead === previous,
      async () => {
        await loadSchema();
      },
    );

  const appliedRefresh = createAppliedConfigRefreshOwner({
    shouldRefresh: () =>
      !disposed &&
      state.connected &&
      state.configNeedsApply &&
      state.configSnapshot?.appliedConfigHash !== undefined,
    refresh: (isCurrent) => {
      const active = loads.get("config");
      if (active) {
        return active;
      }
      const read = currentConfigRead(state);
      const snapshot = state.configSnapshot;
      return scheduleAutomatic(
        "applied",
        isCurrent,
        () =>
          isCurrent() &&
          state.configNeedsApply &&
          currentConfigRead(state) === read &&
          state.configSnapshot === snapshot,
        async () => {
          await loadConfigOnce(() =>
            loadConfig(state, { background: true, draftWrites: writes }, isCurrent),
          );
        },
      );
    },
  });
  const refreshConnectionState: ConfigWriteCoordinatorContext["refreshConnectionState"] = (
    options,
  ) => {
    const epoch = currentConfigConnectionEpoch(state);
    const pendingSchema = loads.get("schema");
    const previousSchema = schemaRead;
    const config = run(() => loadConfig(state, { ...options, draftWrites: writes }), "config");
    if ((state.configSchemaVersion !== null || pendingSchema) && canLoadConfigSchema()) {
      void config.then(async () => {
        await pendingSchema;
        if (currentConfigConnectionEpoch(state) === epoch && schemaRead === previousSchema) {
          void scheduleSchemaRefresh(previousSchema);
        }
      });
    }
    return config;
  };

  const writes: ConfigWriteCoordinator = createConfigWriteCoordinator({
    state,
    gateway,
    publish,
    run,
    mutate,
    resetLoads: () => {
      const pendingExplicitSchema = loads.has("schema") && schemaReadIsExplicit;
      if (
        (gateway.snapshot.phase === "connected" && !canLoadConfigSchema()) ||
        (schemaDemand !== "admitted" && (schemaDemand !== state.client || !canLoadConfigSchema()))
      ) {
        schemaDemand = null;
      }
      explicitSchemaDemand =
        schemaDemand !== null && (explicitSchemaDemand || pendingExplicitSchema);
      failedAutomaticSchemaEpoch = null;
      loads.clear();
      schemaRead = null;
    },
    resetConfigLoad: () => {
      loads.delete("config");
    },
    refreshConnectionState,
    scheduleBackground: bootstrap?.scheduleBackground,
    canCallConfigMethod,
    appliedRefresh,
    isDisposed: () => disposed,
  });

  const canLoadConfigSchema = () => {
    const snapshot = gateway.snapshot;
    if (!snapshot.client || snapshot.phase !== "connected") {
      return false;
    }
    return hasOperatorReadAccess(snapshot.hello?.auth ?? null);
  };
  if (initialRead) {
    void run(() => initialRead, "config");
  }
  return {
    snapshotOwner: writes,
    get state() {
      return state;
    },
    get schemaRead() {
      return schemaRead;
    },
    get canSet() {
      return canCallConfigMethod("config.set");
    },
    get canApply() {
      return canCallConfigMethod("config.apply");
    },
    get canPatch() {
      return canCallConfigMethod("config.patch");
    },
    get canOpenFile() {
      return canCallConfigMethod("config.openFile", { requireAdvertisement: false });
    },
    ensureLoaded: async () => {
      if (!state.configSnapshot && (loads.has("config") || canEnsureConfigRead(state))) {
        await loadConfigOnce(() => loadConfig(state, { draftWrites: writes }));
      }
      appliedRefresh.reconcile();
    },
    ensureSchemaLoaded: async () => {
      if (!state.configSchema || !schemaRead) {
        if (canLoadConfigSchema()) {
          return loadSchema(true);
        }
        if (!state.connected && schemaDemand !== "admitted") {
          schemaDemand = state.client;
        }
        if (!state.connected && schemaDemand !== null) {
          explicitSchemaDemand = true;
        }
      }
      return { ok: true as const, value: undefined };
    },
    refresh: async (options?: { background?: boolean }) => {
      appliedRefresh.cancel();
      try {
        await run(() => loadConfig(state, { ...options, draftWrites: writes }), "config");
      } finally {
        appliedRefresh.reconcile();
      }
    },
    refreshSchema: () => loadSchema(true),
    patchForm: writes.patchForm,
    removeFormValue: writes.removeFormValue,
    setRaw: writes.setRaw,
    discardDraft: writes.discardDraft,
    discardFormValue: writes.discardFormValue,
    setWritesSuspended: writes.setWritesSuspended,
    waitForPendingWrites: writes.waitForPendingWrites,
    flushFormChanges: writes.flushFormChanges,
    save: writes.save,
    get retryBlockedByGateway() {
      return writes.retryBlockedByGateway;
    },
    retry: writes.retry,
    apply: writes.apply,
    openFile: () =>
      canCallConfigMethod("config.openFile", { requireAdvertisement: false })
        ? run(() => openConfigFile(state))
        : Promise.resolve(),
    agentEntry: (agentId: string, options?: { ensure?: boolean }) =>
      agentConfigEntry(state, agentId, options),
    stageDefaultAgent: writes.stageDefaultAgent,
    patch: writes.patch,
    patchFromSnapshot: writes.patchFromSnapshot,
    runExternalMutation: writes.runExternalMutation,
    lookupSchemaPath: (path: string) => run(() => lookupConfigSchemaPath(state, path)),
    subscribe(listener: (state: RuntimeConfigState) => void) {
      return registerListener(listeners, listener);
    },
    dispose() {
      stopBootstrap?.();
      stopReloadGuard();
      stopBeforeUnload?.();
      savedNotice.dispose();
      disposed = true;
      writes.dispose();
      listeners.clear();
      clearConfigRequestVersions(state);
      clearConfigDraftTracking(state);
    },
  };
}

export type RuntimeConfigEditor = ReturnType<typeof createRuntimeConfigEditor>;
