import { asNullableRecord as asConfigRecord } from "@openclaw/normalization-core/record-coerce";
import { createEffect, createMemo, createSignal, onSettled } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ModelsProbeResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorAdminAccess, hasOperatorReadAccess } from "../../app/operator-access.ts";
import { resolveAgentModelPrimary } from "../../lib/agents/display.ts";
import {
  currentConfigObject,
  resolveEditableSnapshotConfig,
} from "../../lib/config/config-state-model.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { modelAuthEventInvalidates } from "../../lib/model-auth-request-state.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { modelCatalogEventInvalidation } from "../../lib/model-catalog-cache.ts";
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
import type { AccountUsageScope } from "./account-usage.tsx";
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
  const [credentialEpoch, setCredentialEpoch] = createSignal(0);
  const [credentialRevisions, setCredentialRevisions] = createSignal(new Map<string, number>());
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
    addProvider: null,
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

  let dataClient: GatewayBrowserClient | null = null;
  let routeDataObserved = false;
  let agentEpoch = 0;
  const core = new ModelProviderCoreLoader(notify, {
    onStart: (reason) => {
      supplemental.beginCoreRefresh(reason === "forced");
      if (reason === "forced") {
        state.accountUsageRevision += 1;
      }
    },
    onComplete: ({ client, data }) =>
      supplemental.adoptCoreData(
        client,
        core.catalogLoading && state.data?.catalogRequestFailed
          ? { ...data, catalogRequestFailed: true }
          : data,
      ),
    onCatalogComplete: (result) => {
      state.data &&= {
        ...state.data,
        ...result,
      };
    },
  });
  const refreshPolicy = new UsageRefreshPolicy({
    isSessionLoading: () => loaderPending || !routeDataObserved,
    isProviderLoading: () => supplemental.loading,
    reload: ({ provider }) => (provider && readAccess ? supplemental.loadUsage() : undefined),
    onIncompleteUsageExhausted: notify,
  });
  const supplemental = new ModelProviderSupplementalLoader(notify, {
    isCoreLoading: () => loaderPending,
    getAgentId: () => state.selectedAgentId,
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
        configActions.resetVerification();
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
          if (!canRead) {
            discovery.reset();
          }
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
  const canBrowse = () =>
    canMutate() ||
    (gateway.connected && readAccess && !profilesVisible && Boolean(state.selectedAgentId));
  const discovery = createModelProviderDiscovery({
    canOpen: canBrowse,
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
  function openApiKey(provider: string, profileId?: string) {
    state.addProvider = { provider, profileId };
    state.addProviderKey = "";
    state.addStartChat = null;
    setMessage("add", null);
  }
  function invalidateAccountReadings(profileIds: readonly string[]) {
    if (profileIds.length === 0) {
      return;
    }
    setCredentialRevisions((revisions) => {
      const updated = new Map(revisions);
      for (const id of profileIds) {
        updated.set(id, (revisions.get(id) ?? 0) + 1);
      }
      return updated;
    });
  }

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
        firstRun: inputs.routeData?.firstRun === true,
        agentId: state.selectedAgentId,
        authStatus: state.data?.authStatus ?? null,
      };
    },
    canStart: canMutate,
    onDiscover: () => discovery.open(inputs.routeData?.firstRun === true),
    onApiKey: openApiKey,
    canContinue: () => mutationBlockedReason() === null,
    refresh: (providerId) => {
      const cards = presentation().cards;
      supplemental.retireAccountUsage(cards, { providerId });
      const provider = cards.find((card) => card.id === providerId);
      if (provider) {
        invalidateAccountReadings(provider.profiles.map((profile) => profile.profileId));
      }
      return refresh("replacement", providerId);
    },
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

  createEffect(
    () => ({ routeData: inputs.routeData, pending: inputs.loaderPending ?? false }),
    (value) => synchronizeRoute(value.routeData, value.pending),
  );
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
      if (
        pendingConnection?.connectProfile &&
        (pendingConnection.agentId !== state.selectedAgentId ||
          !gateway.isRouteDataCurrent(pendingConnection))
      ) {
        pendingConnection = null;
      }
      const connect = connectAction(
        pendingConnection,
        login,
        catalogSearch,
        state.data?.authStatus,
        openApiKey,
        () => discovery.open(inputs.routeData?.firstRun === true),
      );
      if (connect && state.data && canMutate() && !core.loading) {
        pendingConnection = null;
        connect();
        const { search, hash } = context.router.getState().location;
        const query = new URLSearchParams(search);
        if (query.get("connect") === "1" && query.has("provider")) {
          query.delete("connect");
          query.delete("connectProfile");
          query.delete("connectAgent");
          context.replace("model-providers", { search: `?${query}`, hash });
        }
      }
      if (pendingCredentialInvalidation && !loginBusy) {
        void refresh("replacement");
      }
    },
  );
  function syncConfig() {
    const { configSnapshot, configLoading, configForm } = context.runtimeConfig.state;
    if (!configLoading && !configSnapshot) {
      void context.runtimeConfig.ensureDisplayLoaded().catch(() => undefined);
    } else if (
      !configLoading &&
      !configForm &&
      configSnapshot &&
      !resolveEditableSnapshotConfig(configSnapshot)
    ) {
      void context.runtimeConfig.ensureLoaded().catch(() => undefined);
    }
    profileActions.flushPendingOrders();
  }
  onSettled(() => {
    connected = true;
    gateway.connect();
    syncConfig();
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
      context.gateway.subscribeEvents((event) => {
        const agentId = state.selectedAgentId;
        if (modelAuthEventInvalidates(event, agentId)) {
          supplemental.retireAccountUsage(presentation().cards);
          setCredentialEpoch((epoch) => epoch + 1);
        } else if (!modelCatalogEventInvalidation(event, { agentId })) {
          return;
        }
        if (login.busy) {
          pendingCredentialInvalidation = true;
        } else {
          void refresh("publication");
        }
      }),
      installedAgents.subscribe(context.gateway),
      context.settingsAgentSelection.subscribe(syncAgent),
    ];
    syncConfig();
    syncAgent();
    synchronizeRoute(inputs.routeData, inputs.loaderPending ?? false);
    return () => {
      mutations.retire();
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
    configActions.resetVerification();
    pendingCredentialInvalidation = false;
    login.reset();
    state.busy = {};
    state.messages = {};
    state.probeResults = {};
    setCredentialRevisions(new Map());
    closeKeyEditor();
    profileActions.cancelLogout();
    profileActions.resetOrders();
    state.addProvider = null;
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
    isFirstRun: () => inputs.routeData?.firstRun === true,
    gateway,
    state,
    mutations,
    getAgentEpoch: () => agentEpoch,
    canMutate,
    clearProbe: profileActions.clearProbe,
    setProbeResult,
    refresh: () => refresh("replacement"),
    onKeySaved: (id) => {
      supplemental.retireAccountUsage(presentation().cards, { profileId: id });
      invalidateAccountReadings([id]);
    },
    setBusy,
    setMessage,
  });
  const { closeKeyEditor, mutateApiKey, saveDefaults } = configActions;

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
    const usageClient = !mutationBlockedReason() && gatewaySnapshot.client;
    const usageScope = { agentId: state.selectedAgentId, revision: state.accountUsageRevision };
    const props = {
      providerQuery: providerQuery(),
      accountUsage: (
        method: AccountUsageScope["method"],
        profileId: string,
      ): AccountUsageScope | undefined => {
        if (
          !usageClient ||
          (method === "codex.accountUsage" && !isGatewayMethodAdvertised(gatewaySnapshot, method))
        ) {
          return undefined;
        }
        return {
          ...usageScope,
          client: usageClient,
          method,
          credentialRevision: credentialEpoch() + (credentialRevisions().get(profileId) ?? 0),
        };
      },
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
      addProviderOpen: state.addProvider !== null,
      addProviderId: state.addProvider?.provider ?? "",
      ...(state.addProvider?.profileId && { addProviderProfileId: state.addProvider.profileId }),
      addProviderKey: state.addProviderKey,
      ...(state.addProvider?.retry && {
        onRetryAddedKey: configActions.retryAddedKey,
        retryProbeOnly: !state.addProvider.retry.activate,
      }),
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
      onSaveKey: (provider: string, configKey: string, profileId?: string) =>
        void mutateApiKey(provider, configKey, state.keyDraft.trim(), profileId),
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
        discovery.open(inputs.routeData?.firstRun === true);
      },
      catalogSearchRef: (element: HTMLInputElement) => {
        catalogSearch = element;
      },
      ...login.providerActions,
    };
    return {
      props,
      cards,
      initialConfigLoading:
        context.runtimeConfig.state.configLoading && !context.runtimeConfig.state.configSnapshot,
      installedAgentsAvailable: installedAgents.available(),
      loginMessage: state.messages.connection ?? login.loginMessage,
      discovery: {
        canBrowse: canBrowse(),
        browseOnly: !profilesVisible,
        agentLabel,
        get credentialChoices() {
          return (
            data.authStatus?.providerCapabilities?.flatMap(
              (provider) =>
                provider.loginOptions?.map((option) =>
                  option.kind === "secret" && option.requiresSetup
                    ? decodeURIComponent(option.id.slice(option.id.indexOf("/") + 1))
                    : option.id,
                ) ?? [],
            ) ?? []
          );
        },
      },
    };
  }
  return {
    ModelPullSection: createModelPullSection(context.gateway),
    viewProps,
    installedAgents,
    discovery,
    login,
    keyWizard: configActions.keyWizard,
    mutations,
    logoutSaving: mutations.logoutSaving,
    retryCatalog,
  };
}

export type ModelProvidersOwner = ReturnType<typeof createModelProviders>;
