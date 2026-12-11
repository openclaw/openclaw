import { createEffect, createSignal, onSettled } from "solid-js";
import { Check } from "typebox/value";
import {
  PLUGIN_INSTALL_SETUP_EVENT,
  PluginInstallSetupEventSchema,
  type PluginInstallSetupStatus,
} from "../../../../packages/gateway-protocol/src/schema/plugin-install-setup.ts";
import {
  pathForRoute,
  pluginCatalogIdFromPath,
  pluginSettingsIdFromPath,
} from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorAdminAccess, hasOperatorReadAccess } from "../../app/operator-access.ts";
import { hasModalSurface, registryFor } from "../../components/overlay-registry.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { GatewayPageBinding, type GatewayPageChange } from "../../lib/gateway-page-binding.ts";
import { isComposingKeyboardEvent } from "../../lib/ime.ts";
import type { PluginListResult, PluginMutationResult } from "../../lib/plugins/index.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { createCredentialPresentation } from "./credential-presentation.ts";
import { installedPluginDetailTabFromHash } from "./detail-tabs.ts";
import {
  pluginDiscoverySearch,
  pluginDiscoverySelectionFromSearch,
  type PluginDiscoverySelection,
} from "./discovery-selection.ts";
import { createPluginDiscovery } from "./plugin-discovery.ts";
import { createPluginHelp } from "./plugin-help.ts";
import { createPluginMcpLogin } from "./plugin-mcp-login.ts";
import { createPluginPromptLaunch } from "./plugin-prompt-launch.ts";
import { createPluginPageTargets, takeRemovalFeedback } from "./plugin-removal-focus.ts";
import { createPluginRemoval } from "./plugin-removal.ts";
import { pluginRowKey, type PluginRowMessage } from "./plugin-row-message.tsx";
import { createPluginsConsent } from "./plugins-consent.ts";
import { createPluginDetailReads } from "./plugins-detail-reads.ts";
import {
  createPluginsInventoryRequest,
  takePluginsInventoryRead,
} from "./plugins-inventory-read.ts";
import { createPluginsMutationPresentation } from "./plugins-mutation-presentation.ts";
import { createPluginsPageIcons } from "./plugins-page-icons.ts";
import {
  createPluginsPageState,
  mergePluginCatalogItem,
  pluginMutationBlockedReason,
  type PluginMutationAction,
} from "./plugins-page-model.ts";
import type { PluginsInventoryRead, PluginsRouteData } from "./route-data.ts";
import type { PluginSettingsEditorProps } from "./settings-editor.tsx";
import type { PluginSettingsTab } from "./settings-view.tsx";
import { createPluginPreview } from "./skill-preview.tsx";

export function createPluginsPage(options: {
  context: ApplicationContext;
  element: () => HTMLElement;
  routeData: () => PluginsRouteData | undefined;
  surface: () => "discovery" | "settings";
}) {
  const context = options.context;
  const runtime = context.runtimeConfig;
  let active = true;
  const targets = createPluginPageTargets();
  let routeData: PluginsRouteData | undefined;
  let surface: "discovery" | "settings" = "settings";
  const [revision, setRevision] = createSignal(0, { ownedWrite: true });
  const [renderedIconRevision, setRenderedIconRevision] = createSignal(0);
  const [settingsTab, setSettingsTab] = createSignal<PluginSettingsTab>("installed");

  const state = createPluginsPageState();
  // Events can precede the inventory response that introduces their installation request.
  const setupEvents = new Map<string, PluginInstallSetupStatus>();
  const terminalSetup = (setup: PluginInstallSetupStatus | undefined) =>
    setup && setup.status !== "pending" && setup.status !== "running";
  const credentialPresentation = createCredentialPresentation(context.router);
  const details = createPluginDetailReads({
    state,
    setState,
    context,
    gateway: () => gateway,
    surface: () => surface,
    routeData: () => routeData,
    uninstalling: uninstallingSelection,
    selectInstalled: (pluginId) => mcpLogin.select(pluginId),
    findCatalogEntry: (id) => discovery.findEntry(id),
  });
  const { showDetails, showCatalogDetail } = details;

  function read() {
    revision();
    return state;
  }

  function publish() {
    if (active) {
      setRevision((previous) => previous + 1);
    }
  }

  function setState(patch: Partial<typeof state>) {
    if (!active) {
      return;
    }
    if (patch.detail === null) {
      details.inspection.reset();
    }
    if (patch.catalogDetail === null) {
      details.catalog.reset();
    }
    Object.assign(state, patch);
    publish();
  }

  const promptLaunch = createPluginPromptLaunch({
    context,
    state,
    gateway: () => gateway,
    consent: () => consent,
    isActive: () => active,
    pathname: () => routeData?.location.pathname,
    accessBlockedReason,
    setMessage,
    setPageNotice: (pageNotice) => setState({ pageNotice }),
    publish,
  });
  const help = createPluginHelp(context);
  let pluginConfigEditPending = false;
  let routeDataConsumed = false;
  const [catalog, setCatalog] = createSignal<Promise<void> | null>(null, { ownedWrite: true });
  let pluginGeneration: number | undefined;
  let adminAccess: boolean | undefined;
  let readAccess: boolean | undefined;
  const icons = createPluginsPageIcons({
    getContext: () => context,
    isConnected: () => active,
    onInstalledUrlsChange: (urls) => setState({ iconUrls: urls }),
    onCatalogUrlsChange: (urls) => setState({ catalogIconUrls: urls }),
    onChange: publish,
    onRenderedChange: () => setRenderedIconRevision((current) => current + 1),
  });
  const gateway = new GatewayPageBinding(publish, {
    getGateway: () => context.gateway,
    onIdentityChange: () => {
      adminAccess = undefined;
      readAccess = undefined;
      setState({ result: null, error: null, messages: {}, pageNotice: null });
    },
    invalidateRequests: (change) =>
      active &&
      invalidateRequests(
        change.identityChanged || change.snapshot.phase !== "connected" || !change.snapshot.client,
        change.identityChanged,
      ),
    onSnapshot: handleGatewaySnapshot,
  });
  const skillPreview = createPluginPreview(gateway);
  const mcpLogin = createPluginMcpLogin(gateway, {
    getDetail: () => state.detail,
    list: {
      accounts: (pluginId) =>
        state.result?.plugins.find((plugin) => plugin.id === pluginId)?.mcpAuth,
      refresh: () => refreshCatalog(),
    },
    getName: (pluginId) => state.result?.plugins.find((plugin) => plugin.id === pluginId)?.name,
    refresh: showDetails,
    setMessage,
  });
  const discovery = createPluginDiscovery(
    {
      getClient: () => gateway.client,
      isConnected: () => gateway.connected,
      inventory: () => state.result?.plugins,
    },
    publish,
  );
  let write: Promise<boolean> | undefined;
  let credentialFeedback: Parameters<typeof runtime.flushFormChanges>[0];
  const patch = (path: Array<string | number>, value: unknown): boolean => {
    if (!canEditConfig()) {
      return false;
    }
    pluginConfigEditPending = true;
    if (value === undefined) {
      runtime.removeFormValue(path);
    } else {
      runtime.patchForm(path, value);
    }
    if (state.detail && state.installedDetailTab === "configuration") {
      write = runtime.flushFormChanges(credentialFeedback);
    }
    return true;
  };

  const resolveCredential: PluginSettingsEditorProps["resolveCredential"] = (field) => {
    const detail = state.detail;
    const descriptor = detail?.inspection?.credentials?.find(
      (entry) =>
        entry.path.length === field.path.length &&
        entry.path.every((segment, index) => segment === field.path[index]),
    );
    if (!detail || !descriptor) {
      return undefined;
    }
    return {
      field,
      descriptor,
      context: {
        pluginId: detail.pluginId,
        baseHash: runtime.state.configSnapshot?.hash ?? null,
        configState: runtime.state,
        gateway,
        canInspect: hasOperatorAdminAccess(context.gateway.snapshot.hello?.auth ?? null),
        getPresentationLifetime: () => credentialPresentation.lifetime,
        onDiscard: (reportFailure) => runtime.discardFormValue(field.path, reportFailure),
        onCommit: async (path, value, reportFailure) => {
          const previous = write;
          credentialFeedback = reportFailure;
          let accepted: ReturnType<typeof field.onPatch>;
          try {
            accepted = field.onPatch(path, value);
          } finally {
            credentialFeedback = undefined;
          }
          // Nested drafts may accept an edit without publishing a complete value.
          // Only the flush captured by this edit can acknowledge its persistence.
          return accepted !== false && write && write !== previous ? write : false;
        },
      },
    };
  };

  onSettled(() => context.overlays.subscribe(publish));
  onSettled(() =>
    context.gateway.subscribeEvents((event) => {
      if (active && event.event === "config.changed") {
        // Pending setup can be cancelled without a running service or a new generation.
        void refreshCatalog();
        return;
      }
      if (
        !active ||
        event.event !== PLUGIN_INSTALL_SETUP_EVENT ||
        !Check(PluginInstallSetupEventSchema, event.payload)
      ) {
        return;
      }
      const { pluginId, setup } = event.payload;
      const plugin = state.result?.plugins.find((entry) => entry.id === pluginId);
      const previous = plugin?.installSetup ?? setupEvents.get(pluginId);
      if (
        previous?.requestId === setup.requestId &&
        terminalSetup(previous) &&
        !terminalSetup(setup)
      ) {
        return;
      }
      setupEvents.set(pluginId, setup);
      if (!plugin || plugin.installSetup?.requestId !== setup.requestId) {
        return;
      }
      setState({
        result: mergePluginCatalogItem(state.result, { ...plugin, installSetup: setup }),
      });
    }),
  );

  const canMutate = () => state.result?.mutationAllowed === true && accessBlockedReason() === null;

  const mutationPresentation = createPluginsMutationPresentation({
    gateway,
    read,
    isActive: () => active,
    lifetime: () => credentialPresentation.lifetime,
    catalog,
    setMessage,
  });

  const consent = createPluginsConsent({
    gateway,
    getContext: () => context,
    getResult: () => state.result,
    getCatalogDetail: () => state.catalogDetail?.result ?? null,
    canMutate,
    isBusy: (rowKey) => Boolean(state.busy[rowKey]),
    setBusy,
    setMessage,
    getMessages: () => state.messages,
    clearPageNotice: () => setState({ pageNotice: null }),
    closeDetails: skillPreview.close,
    applyMutationResult,
    refreshCatalogAfterMutation: refreshCatalog,
    presentMutation: mutationPresentation.present,
    onChange: publish,
    onMutationSuccess: promptLaunch.complete,
    onConsentDismiss: promptLaunch.reset,
  });
  const catalogTask = createPluginsInventoryRequest(gateway, publish, {
    onComplete: (result, refreshInspection) => {
      replaceResult(result);
      // Same-plugin tab navigation adopts inventory without replacing its current inspection.
      if (surface === "settings" && (refreshInspection || !details.inspection.receipt())) {
        void showDetails(activeRoutePluginId());
      }
    },
    onError: (error) => {
      setState({ error: formatUiError(error) });
      consumePromptLink();
      if (surface === "settings" && !details.inspection.receipt()) {
        void showDetails(activeRoutePluginId());
      }
    },
  });
  onSettled(() => {
    let configAutoSaveStatus = runtime.state.configAutoSaveStatus;
    // Preserve saving-to-saved receipts so plugin edits refresh the catalog even within one render turn.
    return runtime.subscribe(() => {
      const nextStatus = runtime.state.configAutoSaveStatus;
      const completedSave = configAutoSaveStatus === "saving" && nextStatus === "saved";
      configAutoSaveStatus = nextStatus;
      publish();
      if (completedSave && pluginConfigEditPending) {
        pluginConfigEditPending = false;
        void refreshCatalog();
      }
    });
  });

  const routedDiscoverySelection = projectOwner(
    context.router,
    (router) => {
      const location = router.getState().location;
      return location.pathname === pathForRoute("plugins", context.basePath)
        ? pluginDiscoverySearch("", pluginDiscoverySelectionFromSearch(location.search))
        : null;
    },
    Object.is,
  ).read;

  // Route changes synchronize the Gateway binding and retire page requests.
  createEffect(
    () => [options.routeData(), options.surface(), routedDiscoverySelection()] as const,
    ([nextRouteData, nextSurface, discoverySearch]) => {
      const previous = routeData;
      // A pending loader has no newly admitted location; keep the accepted page.
      routeData = nextRouteData ?? routeData;
      surface = nextRouteData ? nextSurface : surface;
      gateway.refresh();
      if (routeData && previous !== routeData) {
        credentialPresentation.retire();
        skillPreview.close();
        if (previous?.location.pathname !== routeData?.location.pathname) {
          consent.invalidateCatalogInstall();
          promptLaunch.reset();
          mcpLogin.reset();
        }
        applyRouteData(routeData, previous?.location.pathname !== routeData.location.pathname);
      } else if (discoverySearch !== null && surface === "discovery" && routeDataConsumed) {
        void discovery.select(pluginDiscoverySelectionFromSearch(discoverySearch));
      }
      publish();
    },
  );

  // Track live tile identities before synchronizing the shared fetch/cache owners.
  createEffect(
    () => {
      revision();
      renderedIconRevision();
      return icons.rendered();
    },
    (rendered) =>
      icons.sync(
        state.result,
        discovery.read(),
        rendered,
        state.detail?.catalog ?? state.catalogDetail?.result,
        state.catalogDetail?.preview?.catalog.imageUrl,
      ),
  );
  onSettled(() => {
    const stopKeydown = listen(document, "keydown", handleDocumentKeydown, true);
    return () => {
      stopKeydown();
      active = false;
      promptLaunch.reset();
      catalogTask.cancel();
      details.inspection.release();
      details.catalog.release();
      icons.reset();
      gateway.dispose();
    };
  });

  const handleDocumentKeydown = (event: Event) => {
    // Overlay owners handle Escape after document capture and restore focus.
    if (
      !(event instanceof KeyboardEvent) ||
      event.key !== "Escape" ||
      isComposingKeyboardEvent(event) ||
      hasModalSurface(document) ||
      registryFor(document).stack.at(-1)?.open
    ) {
      return;
    }
    if (
      event.target instanceof Node &&
      event.target !== document &&
      event.target !== document.body &&
      !options.element().contains(event.target)
    ) {
      return;
    }
    const progress = targets.openInstallAction();
    if (progress) {
      progress.dismiss();
      event.stopPropagation();
      return;
    }
    if (consent.read().consent) {
      consent.close();
      event.stopPropagation();
      return;
    }
    if (skillPreview.state) {
      return;
    }
    // Firefox does not emit blur when a focused input is removed from the document.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && options.element().contains(focused)) {
      focused.blur();
    }
    if (state.catalogDetail) {
      closeCatalogDetail();
      event.stopPropagation();
      return;
    }
    // Settings details bubble to the shell's shared, location-aware parent navigation.
    if (state.detail && surface === "discovery") {
      setState({ detail: null });
      event.stopPropagation();
    }
  };

  function handleGatewaySnapshot(change: GatewayPageChange) {
    const snapshot = change.snapshot;
    if (change.identityChanged || change.connectionChanged || snapshot.phase !== "connected") {
      setupEvents.clear();
    }
    if (snapshot.phase === "connected") {
      const allowed = hasOperatorAdminAccess(snapshot.hello?.auth ?? null);
      const canRead = hasOperatorReadAccess(snapshot.hello?.auth ?? null);
      if ((adminAccess && !allowed) || (readAccess && !canRead)) {
        setupEvents.clear();
        gateway.invalidate();
        invalidateRequests(true);
        if (!canRead) {
          setState({ result: null, error: null, messages: {}, pageNotice: null });
        }
      }
      adminAccess = allowed;
      readAccess = canRead;
    }
    const generation = snapshot.pluginCapabilities?.generation;
    const pluginsChanged = generation !== undefined && generation !== pluginGeneration;
    pluginGeneration = generation;
    if (!change.initial && pluginsChanged) {
      skillPreview.close();
    }
    const iconAuthChanged = icons.updateAuth({
      hello: snapshot.hello,
      settings: { token: context.gateway.connection.token },
      password: context.gateway.connection.password,
    });
    const shouldRefreshAfterChange =
      !change.initial &&
      (change.identityChanged || change.connectionChanged || iconAuthChanged || pluginsChanged) &&
      snapshot.phase === "connected" &&
      routeDataConsumed;
    if (
      !change.initial &&
      iconAuthChanged &&
      !change.identityChanged &&
      !change.connectionChanged
    ) {
      gateway.invalidate();
      invalidateRequests(snapshot.phase !== "connected" || !snapshot.client);
    }
    if (
      !change.initial &&
      (change.identityChanged || change.connectionChanged || iconAuthChanged)
    ) {
      setupEvents.clear();
      icons.reset();
      setState({ busy: {} });
    }
    if (shouldRefreshAfterChange) {
      const catalogId = surface === "discovery" ? activeRoutePluginId() : null;
      if (catalogId && !state.detail && !details.catalog.receipt()) {
        void showCatalogDetail(catalogId);
      }
      void refreshCatalog();
    }
    ensureInitialData();
    consumePromptLink();
  }

  function applyRouteData(data: PluginsRouteData, refreshInventory: boolean) {
    const feedback = takeRemovalFeedback(context, data.location.pathname);
    targets.focusNextRemovalHeading(feedback?.trigger ?? null);
    if (feedback) {
      setState({ pageNotice: feedback.notice });
    }
    const inventory = takePluginsInventoryRead(data, gateway);
    routeDataConsumed = true;
    const detailPluginId = surface === "settings" ? activeRoutePluginId() : null;
    const catalogId = surface === "discovery" ? activeRoutePluginId() : null;
    if (surface === "discovery" && !catalogId) {
      const current = context.router.getState().location;
      discovery.setSelection(
        pluginDiscoverySelectionFromSearch(
          current.pathname === data.location.pathname ? current.search : data.location.search,
        ),
      );
    }
    // Navigation stays usable before Gateway reads settle, including deep links.
    if (surface === "settings" && !detailPluginId) {
      setSettingsTab(
        new URLSearchParams(data.location.search).get("tab") === "advanced"
          ? "advanced"
          : "installed",
      );
    }
    if (detailPluginId || catalogId) {
      setState({
        installedDetailTab:
          new URLSearchParams(data.location.search).get("view") === "settings"
            ? "configuration"
            : installedPluginDetailTabFromHash(data.location.hash),
      });
    }
    consumePromptLink();
    if (readAccess === false) {
      return;
    }
    if (surface === "settings" && detailPluginId !== state.detail?.pluginId) {
      // The inventory completion starts inspection once; selection still retires the old detail now.
      void showDetails(detailPluginId, !refreshInventory);
    }
    if (catalogId !== state.catalogDetail?.id) {
      void showCatalogDetail(catalogId);
    }
    if (inventory) {
      void refreshCatalog(gateway.client, inventory);
    }
    ensureInitialData(refreshInventory && !inventory);
  }

  function consumePromptLink() {
    if (surface === "discovery" && (state.result || state.error || readAccess === false)) {
      void promptLaunch.consumePublishedLink(routeData?.location, activeRoutePluginId());
    }
  }

  function invalidateRequests(invalidateCatalog: boolean, retirePresentation = true) {
    promptLaunch.reset();
    credentialPresentation.retire();
    details.inspection.reset();
    details.catalog.reset();
    mcpLogin.reset();
    if (invalidateCatalog) {
      void setCatalog(null);
      catalogTask.reset();
      discovery.invalidate();
    }
    skillPreview.close();
    if (retirePresentation) {
      setState({ detail: null, catalogDetail: null });
    }
    consent.reset();
  }

  function replaceResult(incoming: PluginListResult | null) {
    let result = incoming;
    // Uninstall publishes generations before its final result. Keep the selected
    // view intact until settlement refreshes inventory and retires its detail.
    if (uninstallingSelection()) {
      return;
    }
    if (
      state.detail &&
      result &&
      !result.plugins.some((plugin) => plugin.id === state.detail?.pluginId && plugin.installed)
    ) {
      // A late removal failure must survive the disappearance of its row.
      setState({
        pageNotice: state.messages[pluginRowKey(state.detail.pluginId)] ?? state.pageNotice,
      });
    }
    if (result) {
      const previous = new Map(
        state.result?.plugins.map((plugin) => [plugin.id, plugin.installSetup]),
      );
      result = {
        ...result,
        plugins: result.plugins.map((plugin) => {
          const next = plugin.installSetup;
          const event = setupEvents.get(plugin.id);
          const current = previous.get(plugin.id);
          const prior =
            current?.requestId === next?.requestId && terminalSetup(current)
              ? current
              : event?.requestId === next?.requestId
                ? event
                : current;
          return prior &&
            next &&
            prior.requestId === next.requestId &&
            prior.status !== "pending" &&
            (next.status === "pending" || next.status === "running")
            ? { ...plugin, installSetup: prior }
            : plugin;
        }),
      };
    }
    // Route changes reuse artwork; a new Gateway plugin generation retires it.
    if (state.result?.generation === result?.generation) {
      icons.installed.reconcile(result);
    } else {
      icons.installed.reset();
    }
    setState({ result, messages: consent.reconcileInstallMessages(result) });
    consumePromptLink();
    discovery.inventoryChanged();
    // Installed identity needs reconciliation; an uninstalled catalog read stays independent.
    const catalogId = surface === "discovery" ? activeRoutePluginId() : null;
    if (
      result &&
      catalogId &&
      (state.detail ||
        state.catalogDetail?.result?.plugin.local.installed ||
        (!state.catalogDetail?.result && !details.catalog.receipt()) ||
        result.plugins.some((plugin) => plugin.installed && plugin.catalogId === catalogId))
    ) {
      void refreshDiscovery();
    }
  }

  const loading = () => gateway.connected && (!routeDataConsumed || catalogTask.pending);

  const activeRoutePluginId = () => {
    const pathname = routeData?.location.pathname ?? "";
    return surface === "settings"
      ? pluginSettingsIdFromPath(pathname, context.basePath)
      : pluginCatalogIdFromPath(pathname, context.basePath);
  };

  function uninstallingSelection(): boolean {
    return Boolean(
      state.detail &&
      state.busy[pluginRowKey(state.detail.pluginId)] === "uninstall" &&
      activeRoutePluginId() ===
        (surface === "settings" ? state.detail.pluginId : state.catalogDetail?.id),
    );
  }

  function ensureInitialData(refresh = false) {
    if (readAccess === false) {
      return;
    }
    // Category navigation needs neither installed inventory nor catalog cards.
    // Start it as soon as this discovery page has a connection, even while the
    // installed inventory request is pending.
    if (surface === "discovery" && !activeRoutePluginId()) {
      void discovery.ensureCategories();
    }
    // The route admits location before the page starts its reads.
    if (!routeDataConsumed || !gateway.connected || !gateway.client) {
      return;
    }
    if (routeData) {
      const { search, hash } = routeData.location;
      const params = new URLSearchParams(search);
      const needsSchema = activeRoutePluginId()
        ? params.get("view") === "settings" || hash === "#configuration"
        : surface === "settings" && params.get("tab") === "advanced";
      if (needsSchema) {
        // Inventory and overview need no editor; configuration owns these independent reads.
        void context.runtimeConfig.ensureLoaded();
        void context.runtimeConfig.ensureSchemaLoaded();
      }
    }
    if (refresh || (!loading() && !state.result && !state.error)) {
      void refreshCatalog();
    }
  }

  async function refreshCatalog(
    client = gateway.connected ? gateway.client : null,
    inventory?: PluginsInventoryRead,
  ) {
    if (!client || readAccess === false) {
      return;
    }
    setState({ error: null });
    // Browsing carries its own local facts; inventory authority only gates mutations.
    if (surface === "discovery" && !activeRoutePluginId()) {
      void discovery.refresh();
    }
    const promise = catalogTask.run([client, inventory]);
    void setCatalog(promise);
    await promise;
  }

  async function refreshDiscovery(): Promise<void> {
    if (surface === "discovery") {
      const catalogId = activeRoutePluginId();
      return catalogId ? showCatalogDetail(catalogId) : discovery.refresh();
    }
  }

  function accessBlockedReason(
    mutationAllowed?: boolean,
    connected = gateway.connected,
  ): string | null {
    return pluginMutationBlockedReason({
      connected,
      hasAdminAccess: hasOperatorAdminAccess(context.gateway.snapshot.hello?.auth ?? null),
      actorKind:
        context.gateway.snapshot.hello?.auth.roleAllowsAdmin === false ? "member" : "browser",
      mutationAllowed,
    });
  }

  function canEditConfig(): boolean {
    return accessBlockedReason(runtime.canSet, runtime.state.connected) === null;
  }

  function setBusy(key: string, value: PluginMutationAction | null) {
    const uninstallChanged = value === "uninstall" || state.busy[key] === "uninstall";
    const next = { ...state.busy };
    if (value) {
      next[key] = value;
    } else {
      delete next[key];
    }
    setState({ busy: next });
    if (uninstallChanged && state.detail && key === pluginRowKey(state.detail.pluginId)) {
      // Retire reads admitted before removal. A failed uninstall refreshes the
      // surviving plugin; success clears its detail before refreshing inventory.
      if (value === "uninstall") {
        setState({
          catalogDetail: state.catalogDetail ? { ...state.catalogDetail } : null,
        });
        void showDetails(state.detail.pluginId);
      } else {
        void refreshCatalog();
      }
    }
  }

  function setMessage(key: string, message: PluginRowMessage | null) {
    promptLaunch.onMessage(key, message);
    const next = { ...state.messages };
    if (message) {
      next[key] = message;
    } else {
      delete next[key];
    }
    setState({ messages: next });
  }

  function applyMutationResult(result: PluginMutationResult) {
    icons.installed.invalidate(result.plugin.id);
    replaceResult(mergePluginCatalogItem(state.result, result.plugin));
    if (surface === "discovery" && !activeRoutePluginId()) {
      void discovery.refresh();
    }
  }

  function discoveryListLocation(selection: PluginDiscoverySelection = discovery.read()) {
    const current = context.router.getState().location;
    const pathname = pathForRoute("plugins", context.basePath);
    return {
      pathname,
      search: pluginDiscoverySearch(current.pathname === pathname ? current.search : "", selection),
    };
  }

  function selectDiscovery(selection: PluginDiscoverySelection) {
    context.navigate("plugins", discoveryListLocation(selection));
  }

  function updateDiscoveryQuery(query: string) {
    discovery.updateQuery(query);
    const location = discoveryListLocation();
    if (location.search !== context.router.getState().location.search) {
      context.replace("plugins", location);
    }
  }

  function closeCatalogDetail() {
    setState({ catalogDetail: null, detail: null });
    context.navigate("plugins", discoveryListLocation());
  }

  const uninstall = createPluginRemoval({
    context,
    state,
    setState,
    gateway,
    consent,
    details,
    targets,
    refreshCatalog,
    activeRoutePluginId,
    surface: () => surface,
    element: options.element,
  });
  return {
    read,
    presentedEnabled: mutationPresentation.enabled,
    mutationSaving: mutationPresentation.saving,
    get state() {
      return read();
    },
    context,
    gateway,
    icons,
    help,
    skillPreview,
    mcpLogin,
    discovery,
    settings: { patch, resolveCredential },
    consent,
    ...targets,
    settingsTab,
    setSettingsTab,
    get routeData() {
      revision();
      return routeData;
    },
    get surface() {
      revision();
      return surface;
    },
    get loading() {
      revision();
      return loading();
    },
    routeLoading: () => gateway.connected && !routeDataConsumed,
    catalogRead: catalog,
    inspectionRead: details.inspection,
    setState,
    refreshCatalog,
    accessBlockedReason,
    canMutate,
    canEditConfig,
    showDetails,
    showCatalogDetail,
    installCatalogEntry: consent.installCatalogEntry,
    recommendedPrompts: promptLaunch,
    closeCatalogDetail,
    discoveryListLocation,
    selectDiscovery,
    updateDiscoveryQuery,
    uninstall,
    reloadConfig(this: void) {
      pluginConfigEditPending = false;
      void context.runtimeConfig
        .discardDraft({ reloadOnly: true })
        .then(() => context.runtimeConfig.ensureSchemaLoaded());
    },
  };
}

export type PluginsPageModel = ReturnType<typeof createPluginsPage>;
