import { createDeferredCore } from "../../../../src/shared/deferred.js";
import { registerListener } from "../../../../src/shared/listeners.js";
import type { ConfigSnapshot } from "../../api/types.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { subscribeGatewayReconnect } from "../../app/page-gateway.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../format-error.ts";
import { canCallGatewayMethod } from "../gateway-methods.ts";
import { createAppliedConfigRefreshOwner } from "./applied-refresh.ts";
import type { ConfigMethod } from "./config-gateway-operations.ts";
import { canEnsureConfigRead, loadConfigSnapshot } from "./config-gateway-read.ts";
import {
  agentConfigEntry,
  clearConfigRequestVersions,
  createInitialConfigState,
  currentConfigConnectionEpoch,
  currentConfigRead,
  invalidateConfigConnection,
  setConfigSnapshot,
  type RuntimeConfigGateway,
  type ConfigReadResult,
  type RuntimeConfigState,
} from "./config-state-model.ts";
import type { RuntimeConfigEditor } from "./runtime-config-editor.ts";

type OptionalRuntimeConfigCapabilityKey = "canSet" | "canApply" | "canPatch" | "canOpenFile";
export type RuntimeConfigCapability = Omit<
  RuntimeConfigEditor,
  OptionalRuntimeConfigCapabilityKey | "snapshotOwner" | "ensureSchemaLoaded"
> &
  Partial<Pick<RuntimeConfigEditor, OptionalRuntimeConfigCapabilityKey>> & {
    ensureDisplayLoaded: (options?: { background?: boolean }) => Promise<void>;
    refreshDisplay: (options?: { background?: boolean }) => Promise<void>;
    ensureSchemaLoaded: () => Promise<void>;
  };

export function createRuntimeConfigCapability(
  gateway: RuntimeConfigGateway,
  bootstrap?: {
    current: () => Record<string, unknown> | null;
    subscribe: (listener: () => void) => () => void;
    scheduleBackground?: (task: () => Promise<void>) => Promise<void>;
  },
): RuntimeConfigCapability {
  const state = createInitialConfigState(gateway.snapshot, bootstrap?.current);
  const listeners = new Set<(state: RuntimeConfigState) => void>();
  let editor: RuntimeConfigEditor | null = null;
  let activation: Promise<RuntimeConfigEditor | null> | null = null;
  let disposed = false;
  let pendingSchema: Promise<ConfigReadResult> | null = null;
  let suspension: Parameters<RuntimeConfigEditor["setWritesSuspended"]> = [false];
  let stopEditor: (() => void) | undefined;
  let updateEditorConnection: ((snapshot: RuntimeConfigGateway["snapshot"]) => void) | undefined;
  let displayRead: Promise<boolean> | null = null;
  let queuedDisplayRead: {
    client: RuntimeConfigState["client"];
    epoch: number;
    force: boolean;
    invalidatedAt?: { read: ReturnType<typeof currentConfigRead> };
    isCurrent?: () => boolean;
    promise: Promise<void>;
  } | null = null;
  const publish = () => {
    if (!disposed) {
      for (const listener of listeners) {
        listener(state);
      }
    }
  };
  const displaySnapshotOwner = {
    hasUnacknowledgedDraftWrite: () => editor?.snapshotOwner.hasUnacknowledgedDraftWrite() ?? false,
    applySnapshot: (snapshot: ConfigSnapshot) => {
      if (editor) {
        editor.snapshotOwner.applySnapshot(snapshot);
        return;
      }
      setConfigSnapshot(state, snapshot);
      if (snapshot.appliedConfigHash !== undefined) {
        const revision = snapshot.configRevisionHash ?? snapshot.hash ?? null;
        state.configNeedsApply = revision !== snapshot.appliedConfigHash;
      }
    },
  };
  const displayRefresh = createAppliedConfigRefreshOwner({
    shouldRefresh: () =>
      !disposed &&
      !activation &&
      !editor &&
      state.connected &&
      state.configNeedsApply &&
      state.configSnapshot?.appliedConfigHash !== undefined,
    refresh: (isCurrent) =>
      displayRead ?? scheduleDisplayRead({ force: true, background: true, isCurrent }),
  });
  async function runDisplayRead(
    options: { background?: boolean } = {},
    isCurrent?: () => boolean,
  ): Promise<boolean> {
    const result = loadConfigSnapshot(
      state,
      { ...options, snapshotOwner: displaySnapshotOwner },
      isCurrent,
    );
    displayRead = result;
    try {
      publish();
      return await result;
    } finally {
      try {
        publish();
      } finally {
        if (displayRead === result) {
          displayRead = null;
        }
      }
    }
  }
  function scheduleDisplayRead(options: {
    force?: boolean;
    background?: boolean;
    invalidated?: boolean;
    isCurrent?: () => boolean;
  }): Promise<void> {
    const client = state.client;
    const epoch = currentConfigConnectionEpoch(state);
    if (queuedDisplayRead?.client === client && queuedDisplayRead.epoch === epoch) {
      queuedDisplayRead.force ||= options.force === true;
      if (options.invalidated) {
        queuedDisplayRead.invalidatedAt = { read: currentConfigRead(state) };
      }
      const previous = queuedDisplayRead.isCurrent;
      const current = options.isCurrent;
      queuedDisplayRead.isCurrent = previous && current ? () => previous() || current() : undefined;
      return queuedDisplayRead.promise;
    }
    const completion = createDeferredCore();
    const initialRead = currentConfigRead(state);
    const queued = {
      client,
      epoch,
      force: options.force === true,
      invalidatedAt: options.invalidated ? { read: initialRead } : undefined,
      isCurrent: options.isCurrent,
      promise: completion.promise,
    };
    queuedDisplayRead = queued;
    const isCurrent = () =>
      !disposed &&
      client !== null &&
      state.connected &&
      state.client === client &&
      currentConfigConnectionEpoch(state) === epoch &&
      canRead &&
      hasOperatorReadAccess(client.auth) &&
      queued.isCurrent?.() !== false;
    const run = async () => {
      if (queuedDisplayRead === queued) {
        queuedDisplayRead = null;
      }
      const activating = !editor && activation;
      if (activating) {
        await activating;
      }
      if (!isCurrent()) {
        return;
      }
      const currentRead = currentConfigRead(state);
      const supersededRead = queued.invalidatedAt ? queued.invalidatedAt.read : initialRead;
      if (currentRead !== supersededRead) {
        if (currentRead) {
          void currentRead.settled.then((result) => {
            if (
              !result.ok &&
              !result.denied &&
              isCurrent() &&
              currentConfigRead(state) === currentRead &&
              (queued.force || (!state.configSnapshot && !state.bootstrapConfig))
            ) {
              void scheduleDisplayRead({
                force: true,
                background: true,
                isCurrent: queued.isCurrent,
              }).catch((error: unknown) => {
                if (isCurrent()) {
                  state.lastError = formatUiError(error);
                  publish();
                }
              });
            }
          });
        }
        return;
      }
      if (queued.invalidatedAt) {
        const result = await currentRead?.settled;
        if (
          !isCurrent() ||
          currentConfigRead(state) !== currentRead ||
          (result && !result.ok && result.denied)
        ) {
          return;
        }
      }
      if ((activating || queued.invalidatedAt) && client && pendingReconnectReply(client)) {
        completion.resolve(
          scheduleDisplayRead({
            force: queued.force,
            background: options.background,
            isCurrent: queued.isCurrent,
          }),
        );
        return;
      }
      if (!queued.force && (state.configSnapshot || state.bootstrapConfig)) {
        return;
      }
      if (editor) {
        if (queued.force) {
          await editor.refresh({ background: options.background });
        } else {
          await editor.ensureLoaded();
        }
      } else if (queued.force || canEnsureConfigRead(state)) {
        await runDisplayRead({ background: options.background }, queued.isCurrent);
      }
    };
    try {
      const scheduled = bootstrap?.scheduleBackground?.(run) ?? run();
      void scheduled.then(completion.resolve, completion.reject).finally(() => {
        if (queuedDisplayRead === queued) {
          queuedDisplayRead = null;
        }
      });
    } catch (error) {
      if (queuedDisplayRead === queued) {
        queuedDisplayRead = null;
      }
      completion.reject(error);
    }
    return completion.promise;
  }
  async function ensureDisplayLoaded(options?: { background?: boolean }): Promise<void> {
    refreshAfterReconnect();
    if (options?.background) {
      if (
        !state.configSnapshot &&
        !state.bootstrapConfig &&
        (displayRead || canEnsureConfigRead(state))
      ) {
        await (displayRead ?? scheduleDisplayRead({}));
      }
      displayRefresh.reconcile();
      return;
    }
    if (editor) {
      return editor.ensureLoaded();
    }
    if (!state.configSnapshot && (displayRead || canEnsureConfigRead(state))) {
      await (displayRead ?? runDisplayRead());
    }
    displayRefresh.reconcile();
  }
  async function refreshDisplay(options?: { background?: boolean }): Promise<void> {
    if (options?.background) {
      displayRefresh.cancel();
      try {
        await scheduleDisplayRead({ force: true, background: true, invalidated: true });
      } finally {
        displayRefresh.reconcile();
      }
      return;
    }
    if (editor) {
      return editor.refresh(options);
    }
    displayRefresh.cancel();
    try {
      await runDisplayRead(options);
    } finally {
      displayRefresh.reconcile();
    }
  }
  const stopBootstrap = bootstrap?.subscribe(publish);
  let canRead = hasOperatorReadAccess(gateway.snapshot.hello?.auth ?? null);
  let pluginGeneration = gateway.snapshot.pluginCapabilities?.generation;
  const stopGateway = gateway.subscribe((snapshot) => {
    if (state.client !== snapshot.client || (state.connected && snapshot.phase !== "connected")) {
      pendingSchema = null;
    }
    if (updateEditorConnection) {
      updateEditorConnection(snapshot);
      return;
    }
    const nextCanRead = hasOperatorReadAccess(snapshot.hello?.auth ?? null);
    const hadDisplaySnapshot = state.configSnapshot !== null;
    const accessLost = snapshot.phase === "connected" && canRead && !nextCanRead;
    const connectionChanged =
      state.client !== snapshot.client ||
      state.connected !== (snapshot.phase === "connected") ||
      accessLost;
    const nextPluginGeneration = snapshot.pluginCapabilities?.generation;
    const pluginsChanged =
      nextPluginGeneration !== undefined && nextPluginGeneration !== pluginGeneration;
    pluginGeneration = nextPluginGeneration;
    if (connectionChanged) {
      invalidateConfigConnection(state);
      state.configSnapshot = null;
      displayRead = null;
      displayRefresh.cancel();
      state.configLoading = false;
      state.configSchemaLoading = false;
    }
    if (snapshot.phase === "connected") {
      canRead = nextCanRead;
    }
    state.client = snapshot.client;
    state.connected = snapshot.phase === "connected";
    state.applySessionKey = snapshot.sessionKey;
    if (
      state.connected &&
      state.client &&
      !accessLost &&
      ((connectionChanged && (hadDisplaySnapshot || !state.bootstrapConfig)) ||
        (pluginsChanged && (state.configSnapshot || queuedDisplayRead || displayRead)))
    ) {
      displayRefresh.cancel();
      const client = state.client;
      const epoch = currentConfigConnectionEpoch(state);
      void scheduleDisplayRead({
        force: hadDisplaySnapshot || pluginsChanged,
        invalidated: pluginsChanged,
      })
        .catch((error: unknown) => {
          if (
            !disposed &&
            state.client === client &&
            state.connected &&
            currentConfigConnectionEpoch(state) === epoch
          ) {
            state.lastError = formatUiError(error);
            publish();
          }
        })
        .finally(() => displayRefresh.reconcile());
    }
    publish();
  });
  let staleAfterReconnect = false;
  const refreshAfterReconnect = () => {
    if (!staleAfterReconnect) {
      return;
    }
    staleAfterReconnect = false;
    if (state.configSnapshot) {
      void scheduleDisplayRead({ force: true, background: true, invalidated: true }).catch(
        () => undefined,
      );
    }
  };
  const stopReconnect = subscribeGatewayReconnect(gateway, () => {
    staleAfterReconnect = state.configSnapshot !== null;
  });
  const canCallConfigMethod = (
    method: ConfigMethod,
    options?: { requireAdvertisement?: boolean },
  ) =>
    canCallGatewayMethod(
      {
        client: gateway.snapshot.client,
        hello: gateway.snapshot.hello ?? null,
        phase: gateway.snapshot.phase,
      },
      method,
      method === "config.schema" ? "operator.read" : "operator.admin",
      options,
    );
  const activate = (): Promise<RuntimeConfigEditor | null> => {
    if (editor || disposed) {
      return Promise.resolve(editor);
    }
    if (!activation) {
      displayRefresh.cancel();
      activation = import("./runtime-config-editor.ts")
        .then(({ createRuntimeConfigEditor }) => {
          if (disposed) {
            return null;
          }
          stopBootstrap?.();
          displayRefresh.dispose();
          editor = createRuntimeConfigEditor(
            state,
            {
              get snapshot() {
                return gateway.snapshot;
              },
              subscribe(listener) {
                updateEditorConnection = listener;
                return () => {
                  updateEditorConnection = undefined;
                };
              },
            },
            canCallConfigMethod,
            bootstrap,
            displayRead ? currentConfigRead(state)?.settled : undefined,
          );
          if (pendingSchema) {
            state.configSchemaLoading = false;
          }
          editor.setWritesSuspended(...suspension);
          stopEditor = editor.subscribe(publish);
          if (state.configSnapshot) {
            state.configLoading = false;
            void editor.ensureLoaded();
            publish();
          }
          return editor;
        })
        .catch((error: unknown) => {
          activation = null;
          pendingSchema = null;
          if (!disposed) {
            state.lastError = formatUiError(error);
            state.configLoading = false;
            state.configSchemaLoading = false;
            publish();
            displayRefresh.reconcile();
          }
          throw error;
        });
    }
    return activation;
  };
  const invoke = <T>(
    task: (loaded: RuntimeConfigEditor) => Promise<T>,
    unavailable: T,
  ): Promise<T> => {
    if (editor) {
      return task(editor);
    }
    const client = state.client;
    const epoch = currentConfigConnectionEpoch(state);
    return activate().then((loaded) =>
      loaded && state.client === client && currentConfigConnectionEpoch(state) === epoch
        ? task(loaded)
        : unavailable,
    );
  };
  const invokeWrite = (
    method: ConfigMethod,
    task: (loaded: RuntimeConfigEditor) => Promise<boolean>,
    canDispatch?: () => boolean,
  ) => {
    if (editor) {
      return task(editor);
    }
    if (!canCallConfigMethod(method)) {
      if (state.connected) {
        state.lastError = t("configView.adminRequired");
        publish();
      }
      return Promise.resolve(false);
    }
    return canDispatch?.() === false ? Promise.resolve(false) : invoke(task, false);
  };
  const read = (task: (loaded: RuntimeConfigEditor) => Promise<void>, background = false) => {
    if (editor) {
      return task(editor);
    }
    const result = invoke((loaded) => {
      const inheritedRead = currentConfigRead(state);
      if (!inheritedRead) {
        state.configLoading = false;
        return task(loaded);
      }
      return task(loaded).finally(() => {
        if (state.configLoading && currentConfigRead(state) === inheritedRead) {
          state.configLoading = false;
          publish();
        }
      });
    }, undefined);
    if (
      !background &&
      state.client &&
      state.connected &&
      canRead &&
      !disposed &&
      !state.configLoading
    ) {
      state.configLoading = true;
      publish();
    }
    return result;
  };
  const requireEditor = () => {
    if (!editor) {
      throw new Error("Load configuration before editing its draft.");
    }
    return editor;
  };
  const loadSchema = (refresh: boolean): Promise<ConfigReadResult> => {
    if (editor) {
      pendingSchema = null;
      return refresh ? editor.refreshSchema() : editor.ensureSchemaLoaded();
    }
    if (pendingSchema) {
      return pendingSchema;
    }
    const requested: Promise<ConfigReadResult> = activate().then(
      (loaded) =>
        loaded?.schemaRead ??
        (loaded && pendingSchema === requested
          ? loadSchema(refresh)
          : { ok: true, value: undefined }),
    );
    pendingSchema = requested;
    if (state.client && state.connected && canRead && !disposed) {
      state.configSchemaLoading = true;
      publish();
    }
    return requested;
  };
  return {
    get state() {
      return state;
    },
    get schemaRead() {
      return editor ? editor.schemaRead : pendingSchema;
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
    ensureDisplayLoaded,
    refreshDisplay,
    ensureLoaded: () => {
      refreshAfterReconnect();
      return !editor && !state.configSnapshot && !displayRead && !canEnsureConfigRead(state)
        ? activate().then(() => undefined)
        : read((loaded) => loaded.ensureLoaded());
    },
    ensureSchemaLoaded: () => loadSchema(false).then(() => undefined),
    refresh: (options) => read((loaded) => loaded.refresh(options), options?.background),
    refreshSchema: () => loadSchema(true),
    patchForm: (path, value) => requireEditor().patchForm(path, value),
    removeFormValue: (path) => requireEditor().removeFormValue(path),
    setRaw: (value) => requireEditor().setRaw(value),
    discardDraft: (options) => invoke((loaded) => loaded.discardDraft(options), undefined),
    discardFormValue: (path, reportFailure) =>
      invoke((loaded) => loaded.discardFormValue(path, reportFailure), false),
    setWritesSuspended: (...args) => {
      if (editor) {
        editor.setWritesSuspended(...args);
      } else {
        suspension = args;
      }
    },
    waitForPendingWrites: () => editor?.waitForPendingWrites() ?? Promise.resolve(),
    flushFormChanges: (reportFailure) =>
      editor?.flushFormChanges(reportFailure) ?? Promise.resolve(false),
    save: (options) =>
      invokeWrite("config.set", (loaded) => loaded.save(options), options?.canDispatch),
    get retryBlockedByGateway() {
      return editor?.retryBlockedByGateway ?? false;
    },
    retry: () => invoke((loaded) => loaded.retry(), false),
    apply: () => invokeWrite("config.apply", (loaded) => loaded.apply()),
    openFile: () =>
      canCallConfigMethod("config.openFile", { requireAdvertisement: false })
        ? invoke((loaded) => loaded.openFile(), undefined)
        : Promise.resolve(),
    agentEntry: (agentId, options) => agentConfigEntry(state, agentId, options),
    stageDefaultAgent: (agentId) => editor?.stageDefaultAgent(agentId) ?? false,
    patch: (options, onFailureReported) =>
      invokeWrite(
        "config.patch",
        (loaded) => loaded.patch(options, onFailureReported),
        options.canDispatch,
      ),
    patchFromSnapshot: (build) =>
      invokeWrite("config.patch", (loaded) => loaded.patchFromSnapshot(build)),
    runExternalMutation: (task, options) =>
      invoke((loaded) => loaded.runExternalMutation(task, options), {
        ok: false,
        reason: "unavailable",
        error: "Connection changed before the configuration update started.",
      }),
    lookupSchemaPath: (path) => invoke((loaded) => loaded.lookupSchemaPath(path), null),
    subscribe: (listener) => registerListener(listeners, listener),
    dispose() {
      disposed = true;
      stopGateway();
      stopReconnect();
      stopBootstrap?.();
      stopEditor?.();
      displayRefresh.dispose();
      if (editor) {
        editor.dispose();
      } else {
        invalidateConfigConnection(state);
        state.connected = false;
        state.configLoading = false;
        state.configSchemaLoading = false;
        clearConfigRequestVersions(state);
      }
      listeners.clear();
    },
  };
}
