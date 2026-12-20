import { createAbortError } from "../infra/abort-signal.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { TuiBackend, TuiModelCatalogScope } from "./tui-backend.js";

type ExitAwareBackend = TuiBackend & {
  setRequestExitHandler?: (handler: () => void) => void;
};

export type DeferredTuiBackend = ExitAwareBackend & {
  readonly isLoaded: boolean;
};

export function createDeferredTuiBackend(params: {
  mode: "gateway" | "local";
  initialUrl: string;
  load: () => Promise<TuiBackend>;
  onLoaded?: (backend: TuiBackend) => void | Promise<void>;
  onLoadError?: (error: unknown) => void;
}): DeferredTuiBackend {
  let loadedBackend: ExitAwareBackend | undefined;
  let readyBackend: ExitAwareBackend | undefined;
  let loadPromise: Promise<ExitAwareBackend> | undefined;
  let started = false;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  const readyDeferred = createDeferredCore<ExitAwareBackend>();
  void readyDeferred.promise.catch(() => undefined);

  let onEventHandler: TuiBackend["onEvent"];
  let onConnectedHandler: TuiBackend["onConnected"];
  let onConnectErrorHandler: TuiBackend["onConnectError"];
  let onDisconnectedHandler: TuiBackend["onDisconnected"];
  let onGapHandler: TuiBackend["onGap"];
  let onModelsChangedHandler: TuiBackend["onModelsChanged"];
  let requestExitHandler: (() => void) | undefined;

  const connection = {
    url: params.initialUrl,
  };

  const attachHandlers = (backend: ExitAwareBackend) => {
    if (onEventHandler) {
      backend.onEvent = onEventHandler;
    }
    if (onConnectedHandler) {
      backend.onConnected = onConnectedHandler;
    }
    if (onConnectErrorHandler) {
      backend.onConnectError = onConnectErrorHandler;
    }
    if (onDisconnectedHandler) {
      backend.onDisconnected = onDisconnectedHandler;
    }
    if (onGapHandler) {
      backend.onGap = onGapHandler;
    }
    if (onModelsChangedHandler) {
      backend.onModelsChanged = onModelsChangedHandler;
    }
    if (requestExitHandler) {
      backend.setRequestExitHandler?.(requestExitHandler);
    }
  };

  const startOnce = () => {
    if (started || stopped) {
      return;
    }
    started = true;
    loadPromise = params.load().then((backend) => {
      const resolved = backend as ExitAwareBackend;
      loadedBackend = resolved;
      connection.url = resolved.connection.url;
      return resolved;
    });
    void loadPromise
      .then(async (backend) => {
        if (stopped) {
          return;
        }
        attachHandlers(backend);
        await params.onLoaded?.(backend);
        if (stopped) {
          return;
        }
        backend.start();
        readyBackend = backend;
        readyDeferred.resolve(backend);
      })
      .catch((error: unknown) => {
        if (!stopped) {
          readyDeferred.reject(error);
          params.onLoadError?.(error);
        }
      });
  };

  const awaitReadyBackend = async (): Promise<ExitAwareBackend> => {
    if (stopped) {
      throw createAbortError("TUI backend stopped");
    }
    if (readyBackend) {
      return readyBackend;
    }
    startOnce();
    const backend = await readyDeferred.promise;
    if (stopped) {
      throw createAbortError("TUI backend stopped");
    }
    return backend;
  };

  const callOptional = async <K extends keyof TuiBackend>(
    key: K,
    invoke: (backend: ExitAwareBackend) => Promise<unknown>,
  ) => {
    const backend = await awaitReadyBackend();
    if (typeof backend[key] !== "function") {
      throw new Error(`TUI backend does not support ${String(key)}`);
    }
    return await invoke(backend);
  };

  const facade: DeferredTuiBackend = {
    connection,
    get isLoaded() {
      return readyBackend !== undefined;
    },
    get onEvent() {
      return loadedBackend ? loadedBackend.onEvent : onEventHandler;
    },
    set onEvent(handler) {
      onEventHandler = handler;
      if (loadedBackend) {
        loadedBackend.onEvent = handler;
      }
    },
    get onConnected() {
      return loadedBackend ? loadedBackend.onConnected : onConnectedHandler;
    },
    set onConnected(handler) {
      onConnectedHandler = handler;
      if (loadedBackend) {
        loadedBackend.onConnected = handler;
      }
    },
    get onConnectError() {
      return loadedBackend ? loadedBackend.onConnectError : onConnectErrorHandler;
    },
    set onConnectError(handler) {
      onConnectErrorHandler = handler;
      if (loadedBackend) {
        loadedBackend.onConnectError = handler;
      }
    },
    get onDisconnected() {
      return loadedBackend ? loadedBackend.onDisconnected : onDisconnectedHandler;
    },
    set onDisconnected(handler) {
      onDisconnectedHandler = handler;
      if (loadedBackend) {
        loadedBackend.onDisconnected = handler;
      }
    },
    get onGap() {
      return loadedBackend ? loadedBackend.onGap : onGapHandler;
    },
    set onGap(handler) {
      onGapHandler = handler;
      if (loadedBackend) {
        loadedBackend.onGap = handler;
      }
    },
    get onModelsChanged() {
      return loadedBackend ? loadedBackend.onModelsChanged : onModelsChangedHandler;
    },
    set onModelsChanged(handler) {
      onModelsChangedHandler = handler;
      if (loadedBackend) {
        loadedBackend.onModelsChanged = handler;
      }
    },
    setRequestExitHandler(handler) {
      requestExitHandler = handler;
      loadedBackend?.setRequestExitHandler?.(handler);
    },
    start() {
      startOnce();
    },
    stop() {
      if (stopPromise) {
        return stopPromise;
      }
      stopped = true;
      readyDeferred.reject(createAbortError("TUI backend stopped"));
      stopPromise = (async () => {
        const backend =
          loadedBackend ?? (loadPromise ? await loadPromise.catch(() => undefined) : undefined);
        if (backend) {
          await backend.stop();
        }
      })();
      return stopPromise;
    },
    cancelPendingRequests(scope) {
      loadedBackend?.cancelPendingRequests?.(scope);
    },
    async sendChat(opts) {
      return await (await awaitReadyBackend()).sendChat(opts);
    },
    async abortChat(opts) {
      return await (await awaitReadyBackend()).abortChat(opts);
    },
    async loadHistory(opts) {
      return await (await awaitReadyBackend()).loadHistory(opts);
    },
    async loadImage(opts) {
      return (await callOptional("loadImage", (backend) => backend.loadImage!(opts))) as Awaited<
        ReturnType<NonNullable<TuiBackend["loadImage"]>>
      >;
    },
    async listSessions(opts) {
      return await (await awaitReadyBackend()).listSessions(opts);
    },
    async describeSession(opts) {
      return await (await awaitReadyBackend()).describeSession(opts);
    },
    async listAgents() {
      return await (await awaitReadyBackend()).listAgents();
    },
    async patchSession(opts) {
      return await (await awaitReadyBackend()).patchSession(opts);
    },
    async createSession(opts, requestScope) {
      return await (await awaitReadyBackend()).createSession(opts, requestScope);
    },
    async resetSession(key, reason, opts) {
      return await (await awaitReadyBackend()).resetSession(key, reason, opts);
    },
    async getGatewayStatus() {
      return await (await awaitReadyBackend()).getGatewayStatus();
    },
    async listModels(opts) {
      return await (await awaitReadyBackend()).listModels(opts);
    },
    async listPluginApprovals() {
      return await callOptional("listPluginApprovals", (backend) => backend.listPluginApprovals!());
    },
    async resolvePluginApproval(id, decision) {
      return (await callOptional("resolvePluginApproval", (backend) =>
        backend.resolvePluginApproval!(id, decision),
      )) as Awaited<ReturnType<NonNullable<TuiBackend["resolvePluginApproval"]>>>;
    },
    async listQuestions() {
      return (await callOptional("listQuestions", (backend) =>
        backend.listQuestions!(),
      )) as Awaited<ReturnType<NonNullable<TuiBackend["listQuestions"]>>>;
    },
    async getQuestion(id) {
      return (await callOptional("getQuestion", (backend) => backend.getQuestion!(id))) as Awaited<
        ReturnType<NonNullable<TuiBackend["getQuestion"]>>
      >;
    },
    async resolveQuestion(req) {
      return (await callOptional("resolveQuestion", (backend) =>
        backend.resolveQuestion!(req),
      )) as Awaited<ReturnType<NonNullable<TuiBackend["resolveQuestion"]>>>;
    },
  };

  if (params.mode === "gateway") {
    facade.getKnownModels = (opts?: TuiModelCatalogScope) => readyBackend?.getKnownModels?.(opts);
    facade.subscribeSessionEvents = async () =>
      await callOptional("subscribeSessionEvents", (backend) => backend.subscribeSessionEvents!());
    facade.abortSession = async (opts) =>
      (await callOptional("abortSession", (backend) => backend.abortSession!(opts))) as Awaited<
        ReturnType<NonNullable<TuiBackend["abortSession"]>>
      >;
    facade.startFirstRunWelcome = async (sessionKey) =>
      (await callOptional("startFirstRunWelcome", (backend) =>
        backend.startFirstRunWelcome!(sessionKey),
      )) as Awaited<ReturnType<NonNullable<TuiBackend["startFirstRunWelcome"]>>>;
    facade.listCommands = async (opts) =>
      (await callOptional("listCommands", (backend) => backend.listCommands!(opts))) as Awaited<
        ReturnType<NonNullable<TuiBackend["listCommands"]>>
      >;
    facade.getTaskSuggestionActionCapabilities = () =>
      readyBackend?.getTaskSuggestionActionCapabilities?.() ?? {
        canAccept: false,
        canDismiss: false,
      };
    facade.listTaskSuggestions = async () =>
      (await callOptional("listTaskSuggestions", (backend) =>
        backend.listTaskSuggestions!(),
      )) as Awaited<ReturnType<NonNullable<TuiBackend["listTaskSuggestions"]>>>;
    facade.acceptTaskSuggestion = async (taskId) =>
      (await callOptional("acceptTaskSuggestion", (backend) =>
        backend.acceptTaskSuggestion!(taskId),
      )) as Awaited<ReturnType<NonNullable<TuiBackend["acceptTaskSuggestion"]>>>;
    facade.dismissTaskSuggestion = async (taskId) =>
      (await callOptional("dismissTaskSuggestion", (backend) =>
        backend.dismissTaskSuggestion!(taskId),
      )) as Awaited<ReturnType<NonNullable<TuiBackend["dismissTaskSuggestion"]>>>;
  } else {
    facade.runGoalCommand = async (opts) =>
      (await callOptional("runGoalCommand", (backend) => backend.runGoalCommand!(opts))) as Awaited<
        ReturnType<NonNullable<TuiBackend["runGoalCommand"]>>
      >;
    facade.runUsageCostCommand = async (opts) =>
      (await callOptional("runUsageCostCommand", (backend) =>
        backend.runUsageCostCommand!(opts),
      )) as Awaited<ReturnType<NonNullable<TuiBackend["runUsageCostCommand"]>>>;
  }

  return facade;
}
