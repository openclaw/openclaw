import { asNullableRecord as asConfigRecord } from "@openclaw/normalization-core/record-coerce";
import { createEffect, createMemo, createSignal, onSettled } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ModelsProbeResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorAdminAccess, hasOperatorReadAccess } from "../../app/operator-access.ts";
import { resolveAgentModelPrimary } from "../../lib/agents/display.ts";
import { currentConfigObject } from "../../lib/config/config-state-model.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import * as modelCatalog from "../../lib/model-catalog-store.ts";
import {
  projectGateway,
  projectAgentSelection,
  projectOverlays,
} from "../../lib/reactive/application.ts";
import { projectAgents, projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { i18nRevision, t } from "../../lib/reactive/i18n.ts";
import { observeState } from "../../lib/reactive/observe-state.ts";
import { showToast } from "../../lib/toast.ts";
import { navigateToAgent } from "../agents/route-navigation.ts";
import { UsageRefreshPolicy } from "../usage/refresh-policy.ts";
import { createModelProviderConfigActions } from "./config-actions.ts";
import { createModelProviderMutationPresentation } from "./config-mutation-presentation.ts";
import {
  modelProviderConfigBusy,
  modelProviderConfigMutationBlockedReason,
  modelDefaultsActions,
  modelProviderErrorMessage,
  readModelBehaviorConfig,
  type ModelDefaultsSaveField,
  type ModelProviderRowMessage,
} from "./config-mutation.ts";
import {
  ModelProviderCoreLoader,
  type ModelProviderAuthReconciler,
  type ModelProviderRefreshReason,
} from "./core-load.ts";
import { buildModelProviderPresentation, type DefaultsDraft } from "./data.ts";
import { createModelProviderDiscovery } from "./discovery-controller.tsx";
import { createInstalledAgents } from "./installed-agents.tsx";
import { EMPTY_MODEL_PROVIDERS_DATA } from "./load.ts";
import { createModelProviderLogin } from "./login-controller.ts";
import { connectAction, pendingModelConnection } from "./login-providers.ts";
import { createModelPullSection } from "./model-pull-section.tsx";
import type { ModelProvidersState } from "./page-state.ts";
import { createModelProviderProfileActions } from "./profile-actions-controller.ts";
import { updateRecordEntry } from "./record-state.ts";
import type { ModelProvidersRouteData } from "./route.ts";
import { ModelProviderSupplementalLoader } from "./supplemental-load.ts";

export function createModelProviders(
  context: ApplicationContext,
  inputs: { readonly routeData?: ModelProvidersRouteData; readonly loaderPending?: boolean },
) {
  const [providerQuery, setProviderQuery] = createSignal("");
  const [addProviderOpen, setAddProviderOpen] = createSignal(false);
  const runtimeConfig = projectRuntimeConfig(context.runtimeConfig);
  const agents = projectAgents(context.agents);
  const gatewayState = projectGateway(context.gateway);
  const selection = projectAgentSelection(context.settingsAgentSelection);
  const overlays = projectOverlays(context.overlays);
  const projection = observeState<ModelProvidersState>({
    data: null,
    busy: {},
    messages: {},
    probeResults: {},
    keyEditorProvider: null,
    keyDraft: "",
    profileOrders: {},
    profileNamePreviews: {},
    addProviderId: "",
    addProviderKey: "",
    addStartChat: null,
    defaultsDraft: null,
    selectedAgentId: "",
    accountUsageRevision: 0,
  });
  const state = projection.state;
  const notify = projection.invalidate;
  const mutationBlockedReason = (): string | null =>
    modelProviderConfigMutationBlockedReason(context) ??
    (state.selectedAgentId ? null : t("agents.noAgents"));
  const canMutate = (): boolean =>
    mutationBlockedReason() === null && !modelProviderConfigBusy(context);
  let loaderPending = false;
  let connected = false;
  let pendingConnection: ModelProvidersRouteData | null = null;
  let pendingCredentialInvalidation = false;
  let profilesVisible = false;
  let readAccess = false;
  let stopCatalog: (() => void) | undefined;
  let catalogSearch: HTMLInputElement | undefined;

  /** Client the current data was loaded from; a new client means stale data. */
  let dataClient: GatewayBrowserClient | null = null;
  let routeDataObserved = false;
  // Global config writes survive agent switches; their card state does not.
  let agentEpoch = 0;
  const core = new ModelProviderCoreLoader(notify, {
    onStart: (reason) => {
      supplemental.beginCoreRefresh(reason === "forced");
      if (reason === "forced") {
        state.accountUsageRevision += 1;
      }
    },
    onComplete: ({ client, data }) => supplemental.adoptCoreData(client, data),
    onCatalogComplete: (result) => {
      state.data &&= {
        ...state.data,
        ...result,
      };
    },
  });
  const refreshPolicy = new UsageRefreshPolicy({
    // Route readiness gates automatic work; this page only consumes the provider lane.
    isSessionLoading: () => loaderPending || !routeDataObserved,
    isProviderLoading: () => supplemental.loading,
    reload: ({ provider }) => (provider && readAccess ? supplemental.loadUsage() : undefined),
    onIncompleteUsageExhausted: notify,
  });
  const supplemental = new ModelProviderSupplementalLoader(notify, {
    isCoreLoading: () => loaderPending,
    getGateway: () => gateway,
    getData: () => state.data,
    getDataClient: () => dataClient,
    setData: (data) => (state.data = data),
    setDataClient: (client) => (dataClient = client),
    refreshPolicy,
  });
  const gateway = new GatewayPageBinding(notify, {
    getGateway: () => context.gateway,
    onIdentityChange: () => resetConnectionState(),
    invalidateRequests,
    ensureInitialData,
    onSnapshot: (change) => {
      if (change.clientChanged) {
        stopCatalog?.();
        stopCatalog = change.snapshot.client
          ? modelCatalog.subscribeModelCatalogCache(change.snapshot.client, notify, () => ({
              agentId: state.selectedAgentId || undefined,
            }))
          : undefined;
      }
      if (change.initial) {
        resetConnectionState();
      } else if (change.connectionChanged && !change.identityChanged) {
        mutations.retire();
        state.busy = {};
        installedAgents.reset({ preserveVisibleData: true });
      }
      if (change.snapshot.phase === "connected") {
        const auth = change.snapshot.hello?.auth;
        const allowed = auth?.scopes !== undefined && hasOperatorAdminAccess(auth);
        const canRead = hasOperatorReadAccess(auth ?? null);
        if ((profilesVisible && !allowed) || (readAccess && !canRead)) {
          gateway.invalidate();
          invalidateRequests();
          resetConnectionState();
        }
        profilesVisible = allowed;
        readAccess = canRead;
      }
      installedAgents.synchronize();
      login.synchronize();
      if (change.becameConnected && !change.initial && routeDataObserved && !loaderPending) {
        void refresh("replacement");
      }
    },
    onPageActivation: () => void refreshPolicy.request("focus"),
  });
  const installedAgents = createInstalledAgents({ gateway, context });
  const mutations = createModelProviderMutationPresentation({
    readScope: () => {
      projection.read();
      gatewayState.read();
      return {
        client: gateway.client,
        connectionEpoch: gateway.epoch,
        agentId: state.selectedAgentId,
        agentEpoch,
      };
    },
    isCurrent: (scope) =>
      connected &&
      scope.client !== null &&
      gateway.isCurrent({ client: scope.client, epoch: scope.connectionEpoch }) &&
      scope.agentId === state.selectedAgentId &&
      scope.agentEpoch === agentEpoch,
    readAuthStatus: () => {
      projection.read();
      return state.data?.authStatus ?? null;
    },
    readConfigObject: () => {
      runtimeConfig.read();
      gatewayState.read();
      projection.read();
      const snapshot = context.gateway.snapshot;
      // Retained config is presentation only; admission still requires a current snapshot.
      return (
        currentConfigObject(context.runtimeConfig.state) ??
        (snapshot.phase !== "connected" && dataClient && dataClient === snapshot.client
          ? context.runtimeConfig.state.configForm
          : null)
      );
    },
  });
  const setProbeResult = (cardId: string, result: ModelsProbeResult | null) =>
    (state.probeResults = updateRecordEntry(state.probeResults, cardId, result));
  const profileActions = createModelProviderProfileActions({
    onLogoutStarted: (receipt) => void mutations.logoutStarted(receipt),
    getAgentEpoch: () => agentEpoch,
    getAgentId: () => state.selectedAgentId,
    getClient: () => context.gateway.snapshot.client,
    getClientEpoch: () => gateway.epoch,
    getData: () => state.data,
    getOrders: () => state.profileOrders,
    setData: (data) => (state.data = data),
    setOrders: (orders) => (state.profileOrders = orders),
    setRenamePreview: (profileId, name) => {
      state.profileNamePreviews = updateRecordEntry(state.profileNamePreviews, profileId, name);
    },
    clearMessage: (cardId) => setMessage(cardId, null),
    canMutate: () => canMutate(),
    hasMutationAccess: () => mutationBlockedReason() === null,
    cancelRefresh: () => core.invalidate(),
    refresh: (force, reconcileAuth) =>
      refresh(force === false ? "replacement" : "forced", undefined, reconcileAuth),
    isCurrentClient: (client, epoch) => gateway.isCurrent({ client, epoch }),
    isBusy: (key) => Boolean(state.busy[key]),
    setBusy: (key, value) => setBusy(key, value),
    setProbeResult,
    getConfig: () => context.runtimeConfig,
  });
  const discovery = createModelProviderDiscovery({
    canOpen: canMutate,
    getOwner: () => ({
      client: context.gateway.snapshot.client,
      agentId: context.settingsAgentSelection.state.selectedId,
    }),
    onClose: () => void refresh("replacement"),
    onError: (error, phase) => {
      const text = modelProviderErrorMessage(error);
      if (phase === "loading") {
        showToast({ message: text, severity: "error" });
      } else {
        setMessage("connection", { kind: "error", text });
      }
    },
  });
  const login = createModelProviderLogin({
    getScope: () => {
      projection.read();
      runtimeConfig.read();
      gatewayState.read();
      selection.read();
      overlays.read();
      return {
        context,
        connectionEpoch: gateway.epoch,
        agentId: state.selectedAgentId,
        authStatus: state.data?.authStatus ?? null,
      };
    },
    canStart: canMutate,
    onApiKey: (provider) => {
      state.addProviderId = provider;
      state.addProviderKey = "";
      state.addStartChat = null;
      setAddProviderOpen(true);
      setMessage("add", null);
    },
    canContinue: () => mutationBlockedReason() === null,
    refresh: (providerId) => refresh("replacement", providerId),
  });
  let previousRouteData: ModelProvidersRouteData | undefined;

  function synchronizeRoute(data: ModelProvidersRouteData | undefined, pending: boolean) {
    const loaderChanged = pending !== loaderPending;
    loaderPending = pending;
    if (!connected) {
      return;
    }
    const previous = previousRouteData;
    const routeChanged = data !== previous;
    previousRouteData = data;
    if (routeChanged && data) {
      pendingConnection = pendingModelConnection(data, previous, pendingConnection);
      // Revalidation must not replace a search edited after navigation.
      if (data.provider !== previous?.provider) {
        setProviderQuery(canonicalModelAuthProviderId(data.provider ?? ""));
      }
      core.invalidate();
      routeDataObserved = true;
      setSelectedAgent(context.settingsAgentSelection.state.selectedId ?? "");
      if (
        readAccess &&
        (data.agentId ?? "") === state.selectedAgentId &&
        data.selectionIntentRevision === context.settingsAgentSelection.intentRevision &&
        gateway.isRouteDataCurrent(data)
      ) {
        supplemental.adoptCoreData(data.client, data.data);
        const client = data.client;
        const epoch = gateway.epoch;
        const capturedAgentEpoch = agentEpoch;
        void core.adoptPreloadedCatalog(
          data,
          () =>
            client !== null &&
            gateway.isCurrent({ client, epoch }) &&
            state.selectedAgentId === data.agentId &&
            agentEpoch === capturedAgentEpoch,
        );
      } else {
        data.catalog?.controller.abort();
        state.data = null;
        dataClient = null;
        refreshPolicy.resetPayload();
      }
      ensureInitialData();
    }
    if (loaderChanged && !pending) {
      ensureInitialData();
      supplemental.resume();
      void refreshPolicy.flushPending();
    }
    notify();
  }

  // Route results drive the Gateway loading owner while the page stays mounted.
  createEffect(
    () => ({ routeData: inputs.routeData, pending: inputs.loaderPending ?? false }),
    (value) => synchronizeRoute(value.routeData, value.pending),
  );
  // Dispatch deferred login/catalog requests once their owner admits them.
  createEffect(
    () => ({
      revision: projection.revision(),
      configRevision: runtimeConfig.revision(),
      overlayRevision: overlays.revision(),
      loginBusy: login.busy,
    }),
    ({ loginBusy }) => {
      if (!connected) {
        return;
      }
      syncConfig();
      const connect = connectAction(
        pendingConnection,
        login,
        catalogSearch,
        state.data?.authStatus,
      );
      if (connect && state.data && canMutate() && !core.loading) {
        pendingConnection = null;
        connect();
      }
      if (pendingCredentialInvalidation && !loginBusy) {
        void refresh("replacement");
      }
    },
  );
  function syncConfig() {
    if (!context.runtimeConfig.state.configSnapshot && !context.runtimeConfig.state.configLoading) {
      void context.runtimeConfig.ensureLoaded().catch(() => undefined);
    }
    profileActions.flushPendingOrders();
  }
  onSettled(() => {
    connected = true;
    gateway.connect();
    void context.runtimeConfig.ensureLoaded().catch(() => undefined);
    let location = context.router.getState().location;
    const syncAgent = () => {
      discovery.synchronize();
      syncSelectedAgent();
      installedAgents.synchronize();
      login.synchronize();
    };
    const cleanups = [
      context.router.subscribe((next) => {
        if (next.location !== location) {
          mutations.retire();
          location = next.location;
        }
      }),
      modelCatalog.subscribeModelCatalogChanges(context.gateway, () => {
        if (login.busy) {
          pendingCredentialInvalidation = true;
        } else {
          void refresh("publication");
        }
      }),
      // Config-change events refresh installed agents after externally committed enablement changes.
      installedAgents.subscribe(context.gateway),
      // Selection receipts retire probes, logins, confirmations, and queued orders for the old agent.
      context.settingsAgentSelection.subscribe(syncAgent),
    ];
    syncConfig();
    syncAgent();
    synchronizeRoute(inputs.routeData, inputs.loaderPending ?? false);
    return () => {
      mutations.retire();
      // A coalesced catalog reload must not fire after the page is gone.
      core.invalidate();
      projection.dispose();
      connected = false;
      for (const cleanup of cleanups) {
        cleanup();
      }
      profileActions.resetOrders();
      refreshPolicy.dispose();
      stopCatalog?.();
      gateway.dispose();
    };
  });

  function ensureInitialData() {
    if (!readAccess) {
      return;
    }
    if (
      !context.agents.state.agentsList &&
      !context.agents.state.agentsLoading &&
      !context.agents.state.agentsError
    ) {
      void context.agents.ensureList();
    }
    // The route owns initial loading, even when its page module is already cached.
    const client = gateway.client;
    if (
      !routeDataObserved ||
      loaderPending ||
      !gateway.connected ||
      !client ||
      !state.selectedAgentId ||
      core.loading ||
      (state.data !== null && state.data.updatedAt !== null && client === dataClient)
    ) {
      return;
    }
    void refresh("replacement");
  }

  function retryCatalog() {
    const { client, epoch } = gateway;
    const agentId = state.selectedAgentId;
    const capturedAgentEpoch = agentEpoch;
    if (!gateway.connected || !readAccess || !client || !agentId) {
      return;
    }
    void core.discoverCatalog(
      client,
      agentId,
      () =>
        gateway.isCurrent({ client, epoch }) &&
        state.selectedAgentId === agentId &&
        agentEpoch === capturedAgentEpoch,
    );
  }

  function invalidateRequests() {
    profileActions.cancelLogout();
    state.profileNamePreviews = {};
    core.invalidate();
    supplemental.invalidate();
    login.invalidateInventory();
  }

  function resetConnectionState() {
    profilesVisible = false;
    readAccess = false;
    state.data = null;
    dataClient = null;
    refreshPolicy.resetPayload();
    discovery.cancelLoading();
    installedAgents.reset();
    resetAgentScopeState();
    profileActions.resetProbes();
    state.defaultsDraft = null;
  }

  function resetAgentScopeState() {
    mutations.retire();
    pendingCredentialInvalidation = false;
    login.reset();
    state.busy = {};
    state.messages = {};
    state.probeResults = {};
    closeKeyEditor();
    profileActions.cancelLogout();
    profileActions.resetOrders();
    setAddProviderOpen(false);
    state.addProviderId = "";
    state.addProviderKey = "";
    state.addStartChat = null;
  }

  function setSelectedAgent(agentId: string): boolean {
    if (agentId === state.selectedAgentId) {
      return false;
    }
    state.selectedAgentId = agentId;
    agentEpoch += 1;
    resetAgentScopeState();
    return true;
  }

  function syncSelectedAgent() {
    if (!setSelectedAgent(context.settingsAgentSelection.state.selectedId ?? "")) {
      return;
    }
    invalidateRequests();
    state.data = null;
    dataClient = null;
    refreshPolicy.resetPayload();
    // probeEpochs stays: per-card counters must remain monotonic across agent
    // switches, or an in-flight probe from the old agent can reuse an epoch
    // and clobber a newer probe's state (A->B->A ABA race).
    notify();
    ensureInitialData();
  }

  function refresh(
    reason: ModelProviderRefreshReason,
    providerId?: string,
    reconcileAuth?: ModelProviderAuthReconciler,
  ): Promise<void> {
    if (!state.selectedAgentId) {
      return Promise.resolve();
    }
    const client = gateway.client;
    if (!gateway.connected || !readAccess || !client) {
      return Promise.resolve();
    }
    // Another client's write is outside the selected owner, so reconcile every provider.
    const crossClient = pendingCredentialInvalidation;
    pendingCredentialInvalidation = false;
    const reconcile = providerId !== undefined || crossClient;
    const target = reconcile && state.data ? state.data : undefined;
    return core.refresh(
      client,
      state.selectedAgentId,
      reason,
      target && {
        providerId: crossClient ? undefined : providerId,
        data: target,
      },
      reconcileAuth,
    );
  }

  const setBusy = (key: string, value: boolean) =>
    (state.busy = updateRecordEntry(state.busy, key, value ? true : null));

  const setMessage = (key: string, message: ModelProviderRowMessage | null) =>
    (state.messages = updateRecordEntry(state.messages, key, message));

  const configActions = createModelProviderConfigActions({
    context,
    gateway,
    state,
    mutations,
    getAgentEpoch: () => agentEpoch,
    canMutate,
    clearProbe: profileActions.clearProbe,
    setProbeResult,
    refresh: () => refresh("replacement"),
    setBusy,
    setMessage,
    setAddProviderOpen,
  });
  const { closeKeyEditor, mutateApiKey, saveDefaults } = configActions;

  // Page-local snapshots are replaced by their writers; external mutable owners
  // below still invalidate presentation on every notification.
  const providerData = createMemo(() => projection.read().data);
  const selectedAgentId = createMemo(() => projection.read().selectedAgentId);
  const defaultsDraft = createMemo(() => projection.read().defaultsDraft);
  const catalogSnapshot = createMemo(() => {
    projection.read();
    gatewayState.read();
    const client = readAccess ? context.gateway.snapshot.client : null;
    const agentId = state.selectedAgentId;
    return client && agentId
      ? modelCatalog.peekModelCatalog(client, { agentId }, { allowStale: true })
      : undefined;
  });
  const catalogRetired = createMemo(() => {
    projection.read();
    gatewayState.read();
    const client = readAccess ? context.gateway.snapshot.client : null;
    return modelCatalog.readAgentModelCatalog(client, state.selectedAgentId).retired;
  });
  const presentation = createMemo(() => {
    i18nRevision();
    runtimeConfig.read();
    agents.read();
    gatewayState.read();
    selection.read();
    overlays.read();
    catalogSnapshot();
    catalogRetired();
    const configObject = mutations.configObject();
    return buildModelProviderPresentation({
      configObject,
      behavior: readModelBehaviorConfig(
        asConfigRecord(asConfigRecord(configObject?.agents)?.defaults),
      ),
      catalog: modelCatalog.readAgentModelCatalog(
        readAccess ? context.gateway.snapshot.client : null,
        state.selectedAgentId,
      ),
      data: {
        ...(providerData() ?? EMPTY_MODEL_PROVIDERS_DATA),
        authStatus: mutations.authStatus(),
      },
      agentsState: context.agents.state,
      agentId: selectedAgentId(),
      defaultsDraft: defaultsDraft(),
    });
  });

  function viewProps() {
    i18nRevision();
    projection.read();
    runtimeConfig.read();
    agents.read();
    gatewayState.read();
    selection.read();
    overlays.read();
    const gatewaySnapshot = context.gateway.snapshot;
    const data = {
      ...(state.data ?? EMPTY_MODEL_PROVIDERS_DATA),
      authStatus: mutations.authStatus(),
    };
    const catalog = modelCatalog.readAgentModelCatalog(
      readAccess ? gatewaySnapshot.client : null,
      state.selectedAgentId,
    );
    const { configuredDefaults, cards, noSelectableAgents, rosterError, agentLabel, values } =
      presentation();
    const stageDefaults = (
      patch: Partial<DefaultsDraft>,
      field: ModelDefaultsSaveField = "defaults",
    ) => {
      state.defaultsDraft = {
        ...(state.defaultsDraft ?? configuredDefaults),
        ...patch,
      };
      setMessage("defaults", null);
      void saveDefaults(field);
    };
    const advertised = isGatewayMethodAdvertised(gatewaySnapshot, "models.probe");
    const usageAvailable = isGatewayMethodAdvertised(gatewaySnapshot, "codex.accountUsage");
    const props = {
      providerQuery: providerQuery(),
      accountUsage:
        !mutationBlockedReason() && usageAvailable && gatewaySnapshot.client
          ? {
              client: gatewaySnapshot.client,
              agentId: state.selectedAgentId,
              revision: state.accountUsageRevision,
            }
          : null,
      connected: gatewaySnapshot.phase === "connected",
      loading: state.data === null && !rosterError && !noSelectableAgents,
      refreshing: core.loading,
      error: rosterError ?? (noSelectableAgents ? t("agents.noAgents") : data.error),
      providerUsageFailed: data.providerUsageFailed,
      updatedAt: data.updatedAt,
      onOpenAgent: (agentId: string) => navigateToAgent(context, agentId, null, "overview"),
      basePath: context.basePath,
      credentialAgentLabel: agentLabel,
      agentModelRef: resolveAgentModelPrimary(mutations.configObject(), state.selectedAgentId),
      cards: noSelectableAgents ? [] : installedAgents.filterProviders(cards),
      ...values,
      catalogReceipt: core.catalogReceipt,
      catalogDiscovering: core.catalogLoading || Boolean(catalog?.pendingProviders?.length),
      catalogDiscoveryError: core.catalogLoading ? null : (core.catalogError ?? data.catalogError),
      configBusy: modelProviderConfigBusy(context),
      canViewProfiles: profilesVisible,
      mutationBlockedReason: mutationBlockedReason(),
      defaultsMutationBlockedReason: modelProviderConfigMutationBlockedReason(context),
      providerUsageStalled: refreshPolicy.incompleteUsageExhausted,
      probeAvailable: advertised !== false,
      busy: state.busy,
      messages: state.messages,
      probeResults: state.probeResults,
      keyEditorProvider: state.keyEditorProvider,
      keyDraft: state.keyDraft,
      profileOrders: state.profileOrders,
      profileNamePreviews: state.profileNamePreviews,
      addProviderOpen: addProviderOpen(),
      addProviderId: state.addProviderId,
      addProviderKey: state.addProviderKey,
      onRefresh: () =>
        void (rosterError
          ? context.agents.refreshList()
          : Promise.all([
              context.runtimeConfig.refresh({ background: true }),
              refresh("forced", core.retryProvider),
            ])),
      onOpenKeyEditor: (provider: string) => {
        state.keyEditorProvider = provider;
        state.keyDraft = "";
        setMessage(provider, null);
      },
      onCloseKeyEditor: () => closeKeyEditor(),
      onKeyDraftChange: (value: string) => (state.keyDraft = value),
      onSaveKey: (provider: string, configKey: string) =>
        void mutateApiKey(provider, configKey, state.keyDraft.trim()),
      onProbe: (cardId: string, providerName: string, providers: string[]) =>
        void profileActions.probe(cardId, providerName, providers),
      onRequestLogout: (pending: Parameters<typeof profileActions.requestLogout>[0]) =>
        void profileActions.requestLogout(pending),
      ...profileActions.orderProps,
      onRenameProfile: profileActions.renameProfile,
      addStartChat: state.addStartChat,
      ...configActions.addProviderActions,
      ...modelDefaultsActions(() => state.defaultsDraft ?? configuredDefaults, stageDefaults),
      onCatalogRetry: () => retryCatalog(),
      onDiscover: () => {
        setMessage("connection", null);
        discovery.open();
      },
      catalogSearchRef: (element: HTMLInputElement) => {
        catalogSearch = element;
      },
      ...login.providerActions,
    };
    return {
      props,
      cards,
      installedAgentsAvailable: installedAgents.available(),
      loginMessage: state.messages.connection ?? login.loginMessage,
      discovery: {
        agentLabel,
        credentialChoices:
          data.authStatus?.providerCapabilities?.flatMap(
            (provider) => provider.loginOptions?.map((option) => option.id) ?? [],
          ) ?? [],
      },
    };
  }
  return {
    ModelPullSection: createModelPullSection(context.gateway),
    viewProps,
    installedAgents,
    discovery,
    login,
    mutations,
    logoutSaving: mutations.logoutSaving,
    retryCatalog,
  };
}

export type ModelProvidersOwner = ReturnType<typeof createModelProviders>;
