import type {
  EnvironmentSummary,
  EnvironmentsListResult,
  SystemInfoResult,
} from "@openclaw/gateway-protocol";
import { createEffect, createMemo, createSignal, latest, onSettled, Show } from "solid-js";
import { GATEWAY_EVENT_DEVICE_PAIR_CHANGED } from "../../../../src/gateway/events.js";
import type { PresenceEntry } from "../../api/types.ts";
import { subtitleForRoute, titleForRoute } from "../../app-navigation.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context-types.ts";
import {
  hasOperatorAdminAccess,
  hasOperatorPairingAccess,
  hasOperatorReadAccess,
} from "../../app/operator-access.ts";
import { isDesktopPanelAvailable } from "../../app/panel-availability.ts";
import { readPresenceEntries } from "../../app/user-profile.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { LearnMoreLink, SettingsPageHeader } from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { currentConfigObject, currentConfigRead } from "../../lib/config/config-state-model.ts";
import { isMissingOperatorReadScopeError } from "../../lib/gateway-errors.ts";
import { presenceConnectivitySignature } from "../../lib/nodes/inventory.ts";
import {
  approveDevicePairing,
  approveNodePairingRequest,
  createInitialDevicesState,
  loadDevices,
  loadExecApprovals,
  loadNodes,
  removeExecApprovalsFormValue,
  rotateDeviceToken,
  saveExecApprovals,
  updateExecApprovalsFormValue,
  type ExecApprovalsTarget,
  type DevicesPageDataState as DevicesState,
} from "../../lib/nodes/page-operations.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { useGatewayPage, type GatewayPageChange } from "../../lib/reactive/gateway-page.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { projectMutableSource } from "../../lib/reactive/projection.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { canReadSystemInfo, readSystemInfo } from "../../lib/system-info.ts";
import { createDevicesDialogs } from "./devices-dialogs.ts";
import { createInventoryPresentation } from "./devices-inventory-presentation.ts";
import { createDevicePolicyActions } from "./devices-policy-actions.ts";
import { createDevicePolicyReads, devicePolicyViewProps } from "./devices-policy-reads.ts";
import { SshEditor, type Machine } from "./ssh-machines.tsx";
import {
  createDeviceInventoryRead,
  type InventoryReadReceipt,
} from "./view-inventory-readiness.tsx";
import { DevicesView } from "./view.tsx";
import type { DevicesProps, DevicesRouteData } from "./view.types.ts";

export function DevicesPage(props: { routeData?: DevicesRouteData }) {
  const context = useApplication();
  const [presence, setPresence] = createSignal<PresenceEntry[]>([], { ownedWrite: true });
  const [gatewaySystemInfo, setGatewaySystemInfo] = createSignal<SystemInfoResult | null>(null, {
    ownedWrite: true,
  });
  const [desktopEnvironments, setDesktopEnvironments] = createSignal<
    EnvironmentSummary[] | undefined
  >(undefined, {
    ownedWrite: true,
  });
  let connectivitySignature = presenceConnectivitySignature([]);
  function updatePresence(entries: PresenceEntry[]) {
    const signature = presenceConnectivitySignature(entries);
    const connectivityChanged = signature !== connectivitySignature;
    connectivitySignature = signature;
    setPresence(entries);
    return connectivityChanged;
  }
  let systemInfoUnavailable = false;
  let dataState = createInitialDevicesState();
  const [nodesRead, setNodesRead] = createSignal<InventoryReadReceipt | null>(null);
  const [devicesRead, setDevicesRead] = createSignal<InventoryReadReceipt | null>(null);
  let canManagePairing = false;
  let canAdmin = false;
  let roleAllowsAdmin: boolean | undefined;
  let canRead = true;
  let configGateway: ApplicationContext["gateway"] | null = null;
  let configClient: ApplicationGatewaySnapshot["client"] = null;
  let execApprovalsTarget: "gateway" | "node" = "gateway";
  let execApprovalsTargetNodeId: string | null = null;
  let routeDataInitialized = false;
  let configReadEpoch: number | undefined;
  let presenceReadEpoch: number | undefined;
  let stopGatewayEvents: (() => void) | undefined;
  let publishData = () => {};
  const pageData = projectMutableSource(
    () => dataState,
    (readState) => readState(),
  );
  publishData = pageData.publish;
  const [editing, setEditing] = createSignal<Machine>();
  const configProjection = projectRuntimeConfig(context.runtimeConfig);
  const dialogs = createDevicesDialogs({
    canManagePairing: () => gatewayBinding.connected && canManagePairing,
    gatewayConnected: () => gatewayBinding.connected,
    gatewayClient: () => gatewayBinding.client,
    gatewayUrl: () => context.gateway.connection.gatewayUrl,
    runPageTask,
    runInventoryTask: (task) => inventoryActions.run(() => runPageTask(task)).presented,
    rotateDevice: (params) =>
      inventoryActions.run(() => runPageTask((pageState) => rotateDeviceToken(pageState, params)))
        .result,
  });
  const presenceTask = createPageRequest(() => {}, {
    task: async (_args: void, { signal }) =>
      gatewayBinding.connected && canRead && gatewayBinding.gateway
        ? gatewayBinding.client?.request<PresenceEntry[]>("system-presence", {}, { signal })
        : undefined,
    onComplete: (entries) => {
      if (entries !== undefined) {
        updatePresence(entries);
      }
    },
    onError: (error) => {
      if (isMissingOperatorReadScopeError(error)) {
        updatePresence([]);
      } else {
        presenceReadEpoch = undefined;
      }
    },
  });
  const systemInfoTask = createPageRequest(() => {}, {
    task: async (_args: void, { signal }) =>
      gatewayBinding.gateway && canLoadSystemInfo() && gatewayBinding.client
        ? readSystemInfo(gatewayBinding.gateway, signal).then((sample) => sample.value)
        : undefined,
    onComplete: (result) => {
      if (result === undefined) {
        return;
      }
      setGatewaySystemInfo(result);
      systemInfoPolling.stop();
      systemInfoPolling.start();
    },
    onError: (error) => {
      if (isMissingOperatorReadScopeError(error)) {
        setGatewaySystemInfo(null);
        systemInfoUnavailable = true;
        systemInfoPolling.stop();
      }
    },
  });
  const environmentsTask = createPageRequest(() => {}, {
    task: async (_args: void, { signal }) =>
      gatewayBinding.gateway && canLoadDesktopEnvironments()
        ? gatewayBinding.client?.request<EnvironmentsListResult>(
            "environments.list",
            {},
            { signal },
          )
        : undefined,
    onComplete: (result) => {
      if (result !== undefined) {
        setDesktopEnvironments(result.environments);
      }
    },
    onError: () => setDesktopEnvironments(undefined),
  });
  const systemInfoPolling = useVisiblePoll(60_000, refreshSystemInfo);
  const polling = useVisiblePoll(30_000, () => {
    refreshNodeInventory(true);
    if (canManagePairing) {
      void refreshDeviceInventory(true);
    }
  });
  const gatewayBinding = useGatewayPage({
    getGateway: () => latest(() => context.gateway),
    onIdentityChange: (change) => {
      configGateway = null;
      configClient = null;
      resetServerState(change.snapshot);
    },
    invalidateRequests,
    onSnapshot: handleGatewaySnapshot,
    ensureInitialData,
  });
  const policyReads = createDevicePolicyReads({
    state: pageData.read,
    config: () => configProjection.read().state,
    hasConfig: () => bindingConfig(configRead().state) !== null,
    gateway: gatewayBinding,
    target: () => `${execApprovalsTarget}:${execApprovalsTargetNodeId ?? ""}`,
  });
  const approvalsSnapshot = createMemo(() => pageData.read().execApprovalsSnapshot);
  const configRead = createMemo(() => configProjection.read());
  const canEditBindings = () => canAdmin && Boolean(context.runtimeConfig.state.configForm);
  const policyActions = createDevicePolicyActions({
    scope: () => ({
      state: pageData.read(),
      gateway: gatewayBinding.gateway,
      epoch: gatewayBinding.epoch,
      target: execApprovalsTarget === "node" ? execApprovalsTargetNodeId : null,
    }),
    canSave: () => canAdmin && gatewayBinding.connected,
    canEdit: canEditBindings,
    runtimeConfig: () => context.runtimeConfig,
    isCurrent: (view) =>
      view.state === dataState &&
      view.gateway === context.gateway &&
      view.epoch === gatewayBinding.readEpoch(),
    read: () => approvalsSnapshot,
    run: () =>
      runPageTask((pageState) => saveExecApprovals(pageState, resolveExecApprovalsTarget())),
    publish: () => publishData(),
  });
  const { scope: inventoryScope, read: inventoryRead } = createDeviceInventoryRead({
    scope: () => ({
      gateway: context.gateway,
      state: pageData.read(),
      epoch: gatewayBinding.epoch,
    }),
    nodesRead,
    devicesRead,
  });
  const inventoryActions = createInventoryPresentation({
    scope: inventoryScope,
    isCurrent: (scope) =>
      scope.gateway === context.gateway &&
      scope.state === dataState &&
      scope.epoch === gatewayBinding.epoch,
    read: inventoryRead,
    publish: () => publishData(),
  });
  onSettled(() => {
    syncConfigCustody();
    const stopConfig = configProjection.subscribe(syncConfigCustody);
    const stopRoute = context.router.subscribe(() => {
      inventoryActions.retire();
      dataState.devicesDeciding = [];
      publishData();
      const route = context.router.getState();
      if ((route.pendingMatches[0] ?? route.matches[0])?.routeId !== "devices") {
        policyActions.retire();
      }
    });
    return () => {
      policyActions.retire();
      inventoryActions.retire();
      stopRoute();
      stopConfig();
      stopGatewayEvents?.();
      dialogs.cancel();
      presenceTask.cancel();
      systemInfoTask.cancel();
      environmentsTask.cancel();
      canManagePairing = false;
      canAdmin = false;
    };
  });

  function setRouteData(data: DevicesRouteData | undefined) {
    applyRouteData(data);
    const epoch = gatewayBinding.readEpoch();
    if (
      data &&
      gatewayBinding.connected &&
      gatewayBinding.isRouteDataCurrent(data) &&
      configReadEpoch !== epoch
    ) {
      configReadEpoch = epoch;
      const retryOnNextPresentation = () => {
        if (configReadEpoch === epoch) {
          configReadEpoch = undefined;
        }
      };
      void context.runtimeConfig
        .refresh({ background: true })
        .then(async () => {
          const state = context.runtimeConfig.state;
          const read = currentConfigRead(state);
          if (read && !(await read.settled).ok && currentConfigRead(state) === read) {
            retryOnNextPresentation();
          }
        })
        .catch(retryOnNextPresentation);
    }
    ensureInitialData();
    publishData();
  }

  function refreshPresence(snapshot: ApplicationGatewaySnapshot) {
    const epoch = gatewayBinding.readEpoch();
    if (presenceReadEpoch === epoch) {
      return;
    }
    const initialPresence = readPresenceEntries(snapshot.hello?.snapshot);
    if (initialPresence && canRead) {
      updatePresence(initialPresence);
    }
    if (gatewayBinding.connected && canRead) {
      presenceReadEpoch = epoch;
      void presenceTask.run();
    }
  }

  let savedHash: string | undefined;
  function syncConfigCustody() {
    const hash = context.runtimeConfig.state.configSnapshot?.hash;
    if (hash && hash !== savedHash) {
      if (savedHash && gatewayBinding.connected && canRead) {
        refreshNodeInventory(true);
      }
      savedHash = hash;
    }
    if (currentConfigObject(context.runtimeConfig.state)) {
      configGateway = gatewayBinding.gateway;
      configClient = gatewayBinding.client;
    }
  }

  function handleGatewaySnapshot(change: GatewayPageChange) {
    const snapshot = change.snapshot;
    dataState.client = snapshot.client;
    dataState.connected = snapshot.phase === "connected";
    dataState.requestGeneration = gatewayBinding.epoch;
    const connected = snapshot.phase === "connected";
    if (change.becameConnected) {
      systemInfoUnavailable = false;
    }
    syncAccess(snapshot);
    syncConfigCustody();
    if (change.initial || change.sourceChanged) {
      stopGatewayEvents?.();
      const gateway = context.gateway;
      stopGatewayEvents = gateway.subscribeEvents((event) => {
        if (gatewayBinding.gateway !== gateway || context.gateway !== gateway) {
          return;
        }
        const entries = event.event === "presence" ? readPresenceEntries(event.payload) : null;
        if (entries && canRead) {
          presenceTask.cancel();
          presenceReadEpoch = gatewayBinding.readEpoch();
          if (updatePresence(entries)) {
            if (canManagePairing) {
              void refreshDeviceInventory(true);
            }
            refreshNodeInventory(true);
          }
        }
        if (
          event.event === GATEWAY_EVENT_DEVICE_PAIR_CHANGED ||
          event.event === "device.pair.requested" ||
          event.event === "device.pair.resolved"
        ) {
          if (canManagePairing) {
            void refreshDeviceInventory(true);
          }
        }
        if (
          event.event === "node.pair.requested" ||
          event.event === "node.pair.resolved" ||
          event.event === "node.runnerInventory.changed" ||
          event.event === "node.hostStats"
        ) {
          refreshNodeInventory(true);
        }
      });
    }
    if (change.identityChanged) {
      clearInventorySamples();
    }
    if (connected && !canLoadSystemInfo()) {
      systemInfoTask.cancel();
      setGatewaySystemInfo(null);
    }
    if (connected && !canLoadDesktopEnvironments()) {
      environmentsTask.cancel();
      setDesktopEnvironments(undefined);
    }
    if (
      routeDataInitialized &&
      snapshot.phase === "connected" &&
      snapshot.client &&
      (change.identityChanged || change.connectionChanged)
    ) {
      refreshPresence(snapshot);
      refreshNodeInventory(true);
      if (
        change.becameConnected &&
        canAdmin &&
        execApprovalsTarget === "gateway" &&
        dataState.execApprovalsSnapshot
      ) {
        refreshExecApprovals();
      }
      if (canManagePairing) {
        void refreshDeviceInventory(true);
      }
    }
    if (change.initial || change.identityChanged || change.connectionChanged) {
      refreshSystemInfo();
      if (canLoadDesktopEnvironments()) {
        void environmentsTask.run();
      }
    }
    syncPolling();
    publishData();
  }

  function invalidateRequests() {
    dataState.devicesDeciding = [];
    policyActions.retire();
    inventoryActions.retire();
    dataState.requestGeneration = gatewayBinding.epoch;
    dataState.nodesLoading = false;
    dataState.nodesLoaded = false;
    dataState.nodesQueuedRefresh = "none";
    dataState.devicesLoading = false;
    dataState.devicesQueuedRefresh = "none";
    dataState.execApprovalsLoading = false;
    dataState.execApprovalsSaving = false;
    dataState.gatewayHostDefaults = null;
    presenceTask.cancel();
    systemInfoTask.cancel();
    environmentsTask.cancel();
  }

  function syncAccess(snapshot: ApplicationGatewaySnapshot) {
    if (snapshot.phase !== "connected") {
      return;
    }
    const auth = snapshot.hello?.auth ?? null;
    roleAllowsAdmin = auth?.roleAllowsAdmin;
    const nextRead = hasOperatorReadAccess(auth);
    const nextAdmin = hasOperatorAdminAccess(auth);
    const nextPairing = !auth || hasOperatorPairingAccess(auth);
    if ((canRead && !nextRead) || (canAdmin && !nextAdmin) || (canManagePairing && !nextPairing)) {
      gatewayBinding.invalidate();
      invalidateRequests();
    }
    canRead = nextRead;
    canAdmin = nextAdmin;
    canManagePairing = nextPairing;
    if (!canRead) {
      dataState.nodes = [];
      dataState.nodesLoaded = false;
      dataState.nodesLoadError = null;
      clearInventorySamples();
    }
    if (!canManagePairing) {
      dataState.devicesList = null;
      dataState.devicesError = null;
      dataState.devicesLoadError = null;
      dialogs.cancel();
    }
    if (!canAdmin) {
      setEditing(undefined);
      dataState.execApprovalsSnapshot = null;
      dataState.execApprovalsForm = null;
      dataState.execApprovalsDirty = false;
      dataState.execApprovalsError = null;
      dataState.execApprovalsSavedNotice = false;
    }
  }

  function applyRouteData(data: DevicesRouteData | undefined) {
    if (!data) {
      return;
    }
    routeDataInitialized = true;
    const snapshot = context.gateway.snapshot;
    if (!gatewayBinding.isRouteDataCurrent(data)) {
      resetServerState(snapshot);
      syncAccess(snapshot);
      clearInventorySamples();
      refreshPresence(snapshot);
      return;
    }
    policyActions.retire();
    dataState = {
      ...data.devices,
      client: snapshot.client,
      connected: snapshot.phase === "connected",
      requestGeneration: gatewayBinding.epoch,
    };
    syncAccess(snapshot);
    refreshPresence(snapshot);
  }

  function resetServerState(snapshot: ApplicationGatewaySnapshot) {
    setEditing(undefined);
    policyActions.retire();
    inventoryActions.retire();
    dialogs.cancel();
    dataState.requestGeneration += 1;
    const next = createInitialDevicesState({
      client: snapshot.client,
      connected: snapshot.phase === "connected",
    });
    next.requestGeneration = gatewayBinding.epoch;
    dataState = next;
    presenceReadEpoch = undefined;
    configReadEpoch = undefined;
    presenceTask.cancel();
    systemInfoTask.cancel();
    environmentsTask.cancel();
    systemInfoPolling.stop();
    systemInfoUnavailable = false;
    canRead = false;
    canAdmin = false;
    canManagePairing = false;
    execApprovalsTarget = "gateway";
    execApprovalsTargetNodeId = null;
  }

  async function runPageTask<T>(task: (pageState: DevicesState) => T | Promise<T>): Promise<T> {
    const pageState = dataState;
    try {
      const result = task(pageState);
      if (dataState === pageState) {
        publishData();
      }
      return await result;
    } finally {
      if (dataState === pageState) {
        publishData();
      }
    }
  }

  function runAdminTask(task: (pageState: DevicesState) => unknown) {
    if (canAdmin) {
      void runPageTask(task);
    }
  }

  function ensureInitialData() {
    const pageState = dataState;
    if (!pageState.connected || !pageState.client || !routeDataInitialized) {
      return;
    }
    if (canRead && !pageState.nodesLoaded && !pageState.nodes.length && !pageState.nodesLoading) {
      refreshNodeInventory();
    }
    if (canManagePairing && !pageState.devicesList && !pageState.devicesLoading) {
      void refreshDeviceInventory();
    }
    void context.runtimeConfig.ensureLoaded().catch(() => undefined);
    if (canAdmin && !pageState.execApprovalsSnapshot && !pageState.execApprovalsLoading) {
      refreshExecApprovals();
    }
  }

  function syncPolling() {
    if (canLoadSystemInfo()) {
      systemInfoPolling.start();
    } else {
      systemInfoPolling.stop();
    }
    if (gatewayBinding.connected && gatewayBinding.client && canRead) {
      polling.start();
      return;
    }
    polling.stop();
  }

  function canLoadSystemInfo(): boolean {
    const snapshot = gatewayBinding.snapshot;
    return gatewayBinding.connected && !systemInfoUnavailable && canReadSystemInfo(snapshot);
  }

  function canLoadDesktopEnvironments(): boolean {
    const snapshot = gatewayBinding.snapshot;
    return gatewayBinding.connected && Boolean(snapshot && isDesktopPanelAvailable(snapshot));
  }

  function refreshSystemInfo() {
    if (canLoadSystemInfo() && !systemInfoTask.pending) {
      void systemInfoTask.run();
    }
  }

  function readInventory(kind: "nodes" | "devices", quiet: boolean) {
    const gateway = context.gateway;
    const state = dataState;
    const epoch = gatewayBinding.epoch;
    const queued = kind === "nodes" ? state.nodesLoading : state.devicesLoading;
    const result = runPageTask((current) =>
      kind === "nodes" ? loadNodes(current, { quiet }) : loadDevices(current, { quiet }),
    );
    if (!queued) {
      const receipt = { gateway, state, epoch, result };
      (kind === "nodes" ? setNodesRead : setDevicesRead)(receipt);
    }
    return result;
  }

  function refreshDeviceInventory(quiet = false) {
    return readInventory("devices", quiet);
  }

  function refreshNodeInventory(quiet = false) {
    if (!canRead) {
      return;
    }
    refreshSystemInfo();
    if (canLoadDesktopEnvironments() && !environmentsTask.pending) {
      void environmentsTask.run();
    }
    void readInventory("nodes", quiet);
  }

  function clearInventorySamples() {
    updatePresence([]);
    setGatewaySystemInfo(null);
    setDesktopEnvironments(undefined);
  }

  async function changeExecApprovalsTarget(kind: "gateway" | "node", nodeId: string | null) {
    const devices = dataState;
    if (devices.execApprovalsDirty && !(await dialogs.confirmExecApprovalsDiscard())) {
      publishData();
      return;
    }
    if (dataState !== devices) {
      return;
    }
    policyActions.retire();
    execApprovalsTarget = kind;
    execApprovalsTargetNodeId = nodeId;
    devices.execApprovalsSnapshot = null;
    devices.gatewayHostDefaults = null;
    devices.execApprovalsForm = null;
    devices.execApprovalsDirty = false;
    devices.execApprovalsError = null;
    publishData();
    if (kind === "gateway" || nodeId) {
      refreshExecApprovals();
    }
  }

  function resolveExecApprovalsTarget(): ExecApprovalsTarget {
    return execApprovalsTarget === "node" && execApprovalsTargetNodeId
      ? { kind: "node", nodeId: execApprovalsTargetNodeId }
      : { kind: "gateway" };
  }

  function refreshExecApprovals() {
    if (!canAdmin || dataState.execApprovalsLoading) {
      return;
    }
    const state = dataState;
    const result = runPageTask((current) =>
      loadExecApprovals(current, resolveExecApprovalsTarget()),
    );
    policyReads.observeApprovals(state, result);
  }

  function bindingConfig(config: ReturnType<typeof configRead>["state"]) {
    return canRead
      ? (currentConfigObject(config) ??
          (configGateway === gatewayBinding.gateway && configClient === gatewayBinding.client
            ? config.configForm
            : null))
      : null;
  }

  function viewProps(): DevicesProps {
    const devices = pageData.read();
    const { state: config, canPatch } = configRead();
    const gatewaySnapshot = gatewayBinding.snapshot ?? context.gateway.snapshot;
    return {
      configRead: policyReads.config,
      execApprovalsRead: policyReads.approvals,
      loading: devices.nodesLoading,
      initialInventoryReady: routeDataInitialized,
      inventoryRead,
      inventoryScope: devices,
      onEditSsh: (machine) => setEditing(machine),
      onReloadInventory: () => {
        refreshNodeInventory();
        if (canManagePairing) {
          void refreshDeviceInventory();
        }
      },
      connected: gatewayBinding.connected,
      nodes: devices.nodes,
      presence: presence(),
      gatewayVersion: gatewaySnapshot.hello?.server?.version?.trim() || null,
      basePath: context.basePath,
      gatewaySystemInfo: gatewaySystemInfo(),
      desktopEnvironments: desktopEnvironments(),
      lastError: devices.lastError,
      nodesLoadError: devices.nodesLoadError,
      devicesLoading: devices.devicesLoading,
      devicesError: devices.devicesError,
      devicesLoadError: devices.devicesLoadError,
      devicesList: devices.devicesList,
      devicesDeciding: devices.devicesDeciding,
      canPairDevice: canAdmin,
      canManagePairing,
      canAdmin,
      canEditBindings: canEditBindings(),
      roleAllowsAdmin,
      configForm: bindingConfig(config),
      sshConfig:
        canAdmin && gatewayBinding.connected && canPatch ? context.runtimeConfig : undefined,
      ...devicePolicyViewProps(devices, config, canRead && gatewayBinding.connected),
      execApprovalsSnapshot: approvalsSnapshot(),
      execApprovalsTarget,
      execApprovalsTargetNodeId,
      onDevicePairSetupOpen: () => {
        if (canAdmin && gatewayBinding.connected) {
          void context.overlays.openDevicePairSetup();
        }
      },
      onDeviceApprove: (requestId) => {
        if (canManagePairing) {
          void runPageTask((pageState) => approveDevicePairing(pageState, requestId));
        }
      },
      onDeviceReject: (requestId) => void dialogs.confirmPairingReject("device", requestId),
      onNodeApprove: (requestId) => {
        if (canManagePairing) {
          void runPageTask((pageState) => approveNodePairingRequest(pageState, requestId));
        }
      },
      onNodeReject: (requestId) => void dialogs.confirmPairingReject("node", requestId),
      onInventoryRemove: (entry) => void dialogs.confirmInventoryRemoval({ kind: "entry", entry }),
      onInventoryCleanup: (entries) => {
        if (entries.length > 0) {
          void dialogs.confirmInventoryRemoval({ kind: "stale", entries });
        }
      },
      onDeviceRotate: (device, role) => void dialogs.reportRotationOutcome(device, role),
      onDeviceRevoke: (device, role) => void dialogs.confirmTokenRevoke(device, role),
      onDeviceRename: (device) => void dialogs.editAlias(device),
      onLoadConfig: () => void context.runtimeConfig.discardDraft({ reloadOnly: true }),
      onLoadExecApprovals: refreshExecApprovals,
      onBindDefault: (nodeId) => policyActions.bindNode(nodeId),
      onBindAgent: (agentId, nodeId) => policyActions.bindNode(nodeId, agentId),
      onExecApprovalsTargetChange: (kind, nodeId) => void changeExecApprovalsTarget(kind, nodeId),
      onExecApprovalsPatch: (path, value) =>
        runAdminTask((pageState) => updateExecApprovalsFormValue(pageState, path, value)),
      onExecApprovalsRemove: (path) =>
        runAdminTask((pageState) => removeExecApprovalsFormValue(pageState, path)),
      onSaveExecApprovals: () => void policyActions.save(),
    };
  }

  const view = createMemo(viewProps);
  createEffect(
    createMemo(() => props.routeData),
    setRouteData,
  );
  return (
    <openclaw-devices-page>
      <SettingsPageHeader
        title={titleForRoute("devices", t)}
        actions={
          <button
            class="btn"
            title={
              view().connected && !view().canPairDevice ? t("devices.pairing.adminRequired") : ""
            }
            disabled={!view().connected || !view().canPairDevice}
            onClick={() => view().onDevicePairSetupOpen()}
          >
            <Icon name="plus" /> {t("devices.pairing.button")}
          </button>
        }
        subtitle={
          <>
            {subtitleForRoute("devices", t)}{" "}
            <LearnMoreLink url={"https://docs.openclaw.ai/nodes"} />
          </>
        }
      />
      <SettingsWorkspace>
        <DevicesView
          {...view()}
          inventorySaving={inventoryActions.saving()}
          execApprovalsSaving={policyActions.approvalsSaving() || view().execApprovalsSaving}
        />
      </SettingsWorkspace>
      <Show when={editing()} keyed>
        {(machine) => (
          <SshEditor
            machine={machine}
            config={view().sshConfig}
            saved={gatewayBinding.connected && Boolean(view().savedConfig)}
            close={() => setEditing(undefined)}
          />
        )}
      </Show>
    </openclaw-devices-page>
  );
}
