import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { createDeferred } from "@solidjs/signals";
import { action, createMemo, createOptimistic, createStore, onSettled } from "solid-js";
import { pluginTabLocation } from "../../../app-route-paths.ts";
import type { ApplicationContext, ApplicationGateway } from "../../../app/context.ts";
import { hasOperatorReadAccess } from "../../../app/operator-access.ts";
import { t } from "../../../i18n/index.ts";
import { registerDreamingEnglish } from "../../../i18n/locales/en-dreaming.ts";
import { currentConfigObject } from "../../../lib/config/config-state-model.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { GatewayPageBinding, type GatewayPageChange } from "../../../lib/gateway-page-binding.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { isPluginEnabledInConfigSnapshot } from "../../../lib/plugin-activation.ts";
import { projectOwner, projectMutableSource } from "../../../lib/reactive/projection.ts";
import { showToast } from "../../../lib/toast.ts";
import { resolveMemoryEngineSelection, selectedEngineId } from "../../config/memory-schema.ts";
import {
  canCallWikiMethod,
  createWikiState,
  createWikiViewState,
  loadWikiResource,
  type WikiPagePreview,
  type WikiResourceKey,
  type WikiState,
  type WikiViewState,
} from "./wiki.ts";

registerDreamingEnglish();

type WikiPreviewRequest = {
  page: WikiPagePreview;
  source: { read: WikiPagePreview | Promise<WikiPagePreview> };
};

type WikiTaskScope = {
  gateway: ApplicationGateway;
  epoch: number;
  state: WikiState;
};

export type AgentMemoryState = ReturnType<typeof createAgentMemory>;

export type AgentMemoryTarget = {
  read(): string | null;
  subscribe(notify: () => void): () => void;
};

export function createAgentMemory(
  context: ApplicationContext,
  getInitialAgentTarget: () => AgentMemoryTarget,
) {
  const config = projectOwner(context.runtimeConfig, (source) => source.state);
  let active = false;
  let publish = () => {};
  let wiki = createWikiState();
  let wikiPreview: WikiPreviewRequest | null = null;
  let pendingWikiRead: { request: WikiPreviewRequest } | null = null;
  const [configOpenScope, setConfigOpenScope] = createOptimistic<WikiState>();
  const [configOpening, setConfigOpening] = createOptimistic(false);
  let configOpenLifetime = Promise.withResolvers<void>();
  const [viewState, setViewState] = createStore(createWikiViewState());
  function notify() {
    if (!active) {
      return;
    }
    publish();
  }
  const gateway = new GatewayPageBinding(notify, {
    getGateway: () => context.gateway,
    invalidateRequests: () => {
      configOpenLifetime.resolve();
      configOpenLifetime = Promise.withResolvers<void>();
      // Retain published data in a new owner; retired reads can only mutate the old state.
      wiki = {
        ...wiki,
        resourceReads: {},
        get configSnapshot() {
          return context.runtimeConfig.state.configSnapshot;
        },
      };
    },
    onSnapshot: applyGatewaySnapshot,
    ensureInitialData: ({ snapshot }) => {
      if (selectedAgentId && hasOperatorReadAccess(snapshot.hello?.auth ?? null)) {
        void loadResources();
        if (wikiPreview && pendingWikiRead?.request === wikiPreview) {
          void loadWikiPreview(wikiPreview);
        }
      }
    },
  });
  let selectedAgentId: string | null = null;
  function captureTaskScope(): WikiTaskScope | null {
    const source = gateway.gateway;
    if (!source) {
      return null;
    }
    return { gateway: source, epoch: gateway.epoch, state: wiki };
  }

  function isTaskScopeCurrent(scope: WikiTaskScope): boolean {
    return (
      active &&
      gateway.gateway === scope.gateway &&
      gateway.epoch === scope.epoch &&
      context.gateway === scope.gateway &&
      wiki === scope.state
    );
  }

  function resetTransientState() {
    wikiPreview = null;
    pendingWikiRead = null;
  }

  const openConfig = async () => {
    const scope = captureTaskScope();
    if (!scope || !isTaskScopeCurrent(scope)) {
      return;
    }
    const retired = configOpenLifetime.promise;
    const pending = Promise.race([context.runtimeConfig.openFile(), retired]);
    // The runtime owner publishes admission before the presentation action starts.
    await Promise.resolve();
    await presentConfigOpen(scope, pending);
  };

  const presentConfigOpen = action(function* (scope: WikiTaskScope, pending: Promise<unknown>) {
    try {
      if (isTaskScopeCurrent(scope)) {
        setConfigOpenScope(scope.state);
        setConfigOpening(true);
      }
      yield pending;
    } catch (error) {
      // Expected failures already use the runtime owner's toast contract.
      if (isTaskScopeCurrent(scope)) {
        showToast({ severity: "error", message: formatUiError(error) });
      }
    }
  });

  function createGatewayState(snapshot = context.gateway.snapshot): WikiState {
    return {
      ...createWikiState({
        client: snapshot.client,
        connected: snapshot.phase === "connected",
        hello: snapshot.hello,
        selectedAgentId,
      }),
      get configSnapshot() {
        return context.runtimeConfig.state.configSnapshot;
      },
    };
  }

  function applyGatewaySnapshot({ snapshot, initial, identityChanged }: GatewayPageChange) {
    if (
      initial ||
      identityChanged ||
      (snapshot.phase === "connected" && !hasOperatorReadAccess(snapshot.hello?.auth ?? null))
    ) {
      wiki = createGatewayState(snapshot);
      if (!initial) {
        resetTransientState();
      }
    } else {
      wiki.connected = snapshot.phase === "connected";
      wiki.hello = snapshot.hello;
    }
    notify();
  }

  function setAgentId(value: string) {
    const agentId = value.trim() || null;
    if (selectedAgentId === agentId) {
      return;
    }
    selectedAgentId = agentId;
    if (!active) {
      return;
    }
    gateway.invalidate();
    resetTransientState();
    wiki = createGatewayState();
    if (agentId && wiki.connected) {
      void loadResources();
    }
    notify();
  }

  async function runWikiTask<T>(
    task: (state: WikiState) => Promise<T>,
    scope = captureTaskScope(),
  ): Promise<T | undefined> {
    if (!scope || !isTaskScopeCurrent(scope)) {
      return undefined;
    }
    const result = task(scope.state);
    notify();
    try {
      const value = await result;
      return isTaskScopeCurrent(scope) ? value : undefined;
    } finally {
      if (isTaskScopeCurrent(scope)) {
        notify();
      }
    }
  }

  async function loadResources() {
    const scope = captureTaskScope();
    if (!scope?.state.selectedAgentId || !scope.state.client || !scope.state.connected) {
      return;
    }
    const runtimeConfig = context.runtimeConfig;
    await runtimeConfig.ensureLoaded();
    if (!isTaskScopeCurrent(scope) || context.runtimeConfig !== runtimeConfig) {
      return;
    }
    await Promise.all(
      (["wikiImportInsights", "wikiOverview"] as const).map((key) =>
        runWikiTask((current) => loadWikiResource(current, key), scope),
      ),
    );
  }

  async function openWikiPage(lookup: string): Promise<WikiPagePreview | null> {
    const scope = captureTaskScope();
    const client = scope?.state.client;
    const agentId = scope?.state.selectedAgentId;
    if (!scope || !client || !scope.state.connected || !agentId) {
      return null;
    }
    const response = await client.request("wiki.get", {
      lookup,
      fromLine: 1,
      lineCount: 5000,
      agentId,
    });
    if (!isTaskScopeCurrent(scope) || scope.state.selectedAgentId !== agentId) {
      return null;
    }
    const payload = asOptionalObjectRecord(response);
    const content =
      typeof payload?.content === "string" && payload.content.length > 0
        ? payload.content
        : t("dreaming.wiki.noContent");
    const updatedAt = normalizeOptionalString(payload?.updatedAt);
    const totalLines =
      typeof payload?.totalLines === "number" && Number.isFinite(payload.totalLines)
        ? Math.max(0, Math.floor(payload.totalLines))
        : undefined;
    return {
      title: normalizeOptionalString(payload?.title) ?? lookup,
      path: normalizeOptionalString(payload?.path) ?? lookup,
      content,
      ...(totalLines === undefined ? {} : { totalLines }),
      ...(payload?.truncated === true ? { truncated: true } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  }

  function read() {
    const configState = context.runtimeConfig.state;
    const configObject = currentConfigObject(configState);
    const agentId = wiki.selectedAgentId;
    return {
      canOpenConfig: canCallWikiMethod(wiki, "config.openFile", "operator.admin", {
        requireAdvertisement: false,
      }),
      selectedAgentId: agentId ?? "",
      readImports: () => readResource(resourceReads.wikiImportInsights()),
      readOverview: () => readResource(resourceReads.wikiOverview()),
      memoryWikiEnabled: isPluginEnabledInConfigSnapshot(
        configState.configSnapshot,
        "memory-wiki",
        { enabledByDefault: false },
      ),
      onOpenKnowledge:
        selectedEngineId(resolveMemoryEngineSelection(configObject ?? {})) === "knowledge" &&
        agentId
          ? (query?: string) => {
              const tab = pluginTabLocation(
                { pluginId: "knowledge", id: "overview" },
                context.basePath,
              );
              const search = new URLSearchParams(tab.search);
              search.set("p.agent", agentId);
              search.set("p.view", query ? "search" : "browse");
              if (query) {
                search.set("p.q", query);
              }
              context.navigate("plugin", {
                pathname: tab.pathname,
                search: "?" + search.toString(),
              });
            }
          : undefined,
      wikiImportInsightsLoading: wiki.resourceReads.wikiImportInsights?.pending ?? false,
      wikiImportInsights: wiki.wikiImportInsights,
      wikiOverviewLoading: wiki.resourceReads.wikiOverview?.pending ?? false,
      wikiOverview: wiki.wikiOverview,
      onOpenConfig: openConfig,
      onOpenWikiPage: openWikiPreview,
      onCloseWikiPreview: () => {
        wikiPreview = null;
        pendingWikiRead = null;
        notify();
      },
      wikiPreview: wikiPreview
        ? {
            request: wikiPreview,
            page: wikiPreview.page,
            readKey: wikiPreview.source,
            readPage: wikiPage,
          }
        : null,
    };
  }

  function openWikiPreview(lookup: string): Promise<void> {
    const scope = captureTaskScope();
    if (!scope || !scope.state.connected) {
      return Promise.resolve();
    }
    const page = { title: pathDisplayName(lookup), path: lookup, content: "" };
    const request: WikiPreviewRequest = { page, source: { read: page } };
    wikiPreview = request;
    return loadWikiPreview(request);
  }

  async function loadWikiPreview(request: WikiPreviewRequest) {
    const scope = captureTaskScope();
    if (!scope) {
      return;
    }
    const issued = Promise.withResolvers<WikiPagePreview>();
    const operation = { request };
    pendingWikiRead = operation;
    request.source = { read: issued.promise };
    // A closed/retired preview can lose its last reader before the request fails.
    void issued.promise.catch(() => undefined);
    notify();
    const isCurrent = () =>
      wikiPreview === request && pendingWikiRead === operation && isTaskScopeCurrent(scope);
    try {
      const page = await openWikiPage(request.page.path);
      if (!isCurrent()) {
        // Keep the displayed read pending until reconnect replaces it.
        return;
      }
      if (page) {
        request.page = page;
        issued.resolve(page);
      } else {
        issued.reject(new Error(t("dreaming.wiki.pageNotFound", { lookup: request.page.path })));
      }
    } catch (error) {
      if (isCurrent()) {
        issued.reject(error);
      }
    } finally {
      if (isCurrent()) {
        pendingWikiRead = null;
        notify();
      }
    }
  }
  const projection = projectMutableSource(context, read);
  function resourceRead<T>(key: WikiResourceKey, readValue: (state: WikiState) => T) {
    const scope = createMemo(() => {
      projection.revision();
      return wiki.resourceReads[key] ? wiki : null;
    });
    const scoped = createMemo(() => {
      const current = scope();
      if (!current) {
        return () => ({ value: readValue(wiki) });
      }
      const request = createMemo(() => {
        projection.revision();
        return current.resourceReads[key];
      });
      const load = (): { value: T; error?: unknown } | Promise<{ value: T; error?: unknown }> => {
        const issued = request();
        return issued
          ? issued.promise.then(
              () => ({ value: readValue(current) }),
              (error: unknown) => ({ value: readValue(current), error }),
            )
          : { value: readValue(current) };
      };
      const value = readValue(current);
      // A new scope suspends its first read; same-agent reconnects retain accepted data.
      return value === null
        ? createDeferred(load)
        : createDeferred(load, { loadingValue: { value } });
    });
    return () => scoped()();
  }
  function readResource<T>(result: { value: T; error?: unknown }): T {
    if ("error" in result) {
      throw result.error;
    }
    return result.value;
  }
  const resourceReads = {
    wikiImportInsights: resourceRead("wikiImportInsights", (state) => state.wikiImportInsights),
    wikiOverview: resourceRead("wikiOverview", (state) => state.wikiOverview),
  };
  const wikiSource = createMemo(() => {
    projection.revision();
    return wikiPreview?.source ?? null;
  });
  const wikiPage: () => WikiPagePreview | null = createMemo(() => wikiSource()?.read ?? null);
  publish = projection.publish;
  onSettled(() => {
    const agentTarget = getInitialAgentTarget();
    const syncAgent = () => setAgentId(agentTarget.read() ?? "");
    // Agent receipts invalidate prior requests and replace their resource state synchronously.
    const stopAgent = agentTarget.subscribe(syncAgent);
    syncAgent();
    active = true;
    gateway.connect();
    return () => {
      stopAgent();
      active = false;
      publish = () => {};
      resetTransientState();
      wiki = createWikiState();
      gateway.dispose();
    };
  });
  return {
    configOpening: () => {
      projection.revision();
      return configOpening() && configOpenScope() === wiki;
    },
    view() {
      config.read();
      const model = projection.read();
      return {
        ...model,
        viewState,
        onViewStateChange: (update: (draft: WikiViewState) => void) => setViewState(update),
      };
    },
  };
}
