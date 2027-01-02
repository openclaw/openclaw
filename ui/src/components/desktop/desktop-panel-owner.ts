import type {
  DesktopObserveResult,
  DesktopSource,
  EnvironmentSummary,
  WorkerDesktopAppId,
} from "@openclaw/gateway-protocol";
import { t } from "../../i18n/index.ts";
import { registerDesktopEnglish } from "../../i18n/locales/en-desktop.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import type { SolidBridgeElement } from "../../lib/solid-bridge.ts";
import { createDockLayout } from "../dock-layout.ts";
import type { DesktopPanelToggleDetail } from "../panel-toggle-contract.ts";
import * as desktopTransport from "./desktop-client.ts";
import { desktopSourceForEnvironment, sandboxDesktopSource } from "./desktop-inventory.ts";
import {
  DesktopConnectionHandoff,
  releaseDesktopObservation,
  type DesktopCredentials,
  type ObservedDesktopConnection,
  type PendingDesktopConnection,
} from "./desktop-panel-connection.ts";
import * as desktopAuth from "./desktop-panel-credentials.ts";
import type { DesktopPanelControls, DesktopPanelInputs } from "./desktop-panel-inputs.ts";
import { desktopPanelLayout } from "./desktop-panel-layout.ts";
import {
  createDesktopPanelLifecycle,
  type DesktopPanelInputSnapshot,
} from "./desktop-panel-lifecycle.ts";
import type { DesktopPanelState, DesktopSizingMode } from "./desktop-panel-state.ts";
import { projectDesktopPanelView } from "./desktop-panel-view-data.ts";
import { DesktopSessionOwner } from "./desktop-session-owner.ts";
import { sameDesktopTarget } from "./desktop-source.ts";
import { createDesktopHostSetupOwner } from "./host-desktop-setup.ts";

registerDesktopEnglish();

export function createDesktopPanel(
  host: SolidBridgeElement<DesktopPanelInputs>,
  scheduleAfterRender: (callback: () => void | (() => void)) => void,
) {
  const notify = () => lifecycle.notify();
  let active = false;
  let controls: DesktopPanelControls;
  let environments: EnvironmentSummary[] = [];
  let loading = false;
  let phase: DesktopPanelState = "picker";
  let currentId: string | null = null;
  let currentSource: DesktopSource | null = null;
  let controlling = false;
  let errorText: string | null = null;
  let noticeText: string | null = null;
  let disconnectedReason: string | null = null;
  let connectionTransition: "connecting" | "taking-control" | "switching-to-viewing" = "connecting";
  let connectionFailure: "error" | "lost" | "closed" | null = null;
  let desktopApps: WorkerDesktopAppId[] = [];
  let sizingMode: DesktopSizingMode = "fit";
  let canResize = false;
  const handoff = new DesktopConnectionHandoff();
  let savedCredentials: DesktopCredentials | undefined;
  let credentialAuth: "vnc-password" | "ard-account" | undefined;
  let pendingConnection: PendingDesktopConnection | null = null;
  let operation = 0;
  const recheck = () => void refreshEnvironments(undefined, undefined, true);
  const hostSetup = createDesktopHostSetupOwner(host, notify, recheck);
  let controlTakeoverRecoveryUsed = false;
  let selection: "pending" | "resolved" | "explicit" | "picker" = "pending";
  const usesAutomaticSource = () => selection === "pending" || selection === "resolved";
  const sessionSource = new DesktopSessionOwner(
    host,
    notify,
    () => currentId,
    (target) => {
      if (usesAutomaticSource()) {
        returnToPicker("pending");
        void refreshEnvironments(undefined, target);
      }
    },
    () => {
      if (
        (phase === "picker" || (phase === "inventory-error" && usesAutomaticSource())) &&
        !host.suppressed &&
        (host.embedded ? host.presented : host.documentMode || dockLayout.open)
      ) {
        void refreshEnvironments();
      }
    },
    () =>
      (phase === "picker" && !loading) || phase === "inventory-error"
        ? null
        : (currentId ??
          (usesAutomaticSource() && typeof host.requestedSource === "string"
            ? host.requestedSource
            : null)),
    (error) => {
      if (usesAutomaticSource() && (phase === "picker" || phase === "inventory-error")) {
        sessionSource.invalidate();
        operation += 1;
        loading = false;
        errorText = t("desktop.errors.listFailed", { error: formatUiError(error) });
        phase = "inventory-error";
        notify();
      }
    },
  );
  const keyboardTarget = () => (controlling ? handoff.handle : null);
  const dockLayout = createDockLayout({
    layout: desktopPanelLayout,
    reservationPrefix: "desktop",
    isAvailable: () => host.available,
    isFullscreen: () => controls?.fullscreenMode.ownsFullscreen() ?? false,
    isEmbedded: () => host.embedded,
    notify,
  });
  const lifecycle = createDesktopPanelLifecycle(host, scheduleAfterRender, {
    dockLayout,
    reconcile,
    subscribeClient: (client) => sessionSource.subscribe(client),
    handleToggleRequest: (event) => handleToggleRequest(event),
    detach,
  });

  const audioTarget = () => ({
    connected: phase === "connected",
    reconnect,
  });

  function detach(): void {
    active = false;
    if (host.documentMode && usesAutomaticSource()) {
      returnToPicker("pending");
    } else {
      disconnectConnection();
    }
    sessionSource.clearDesktopSource();
    savedCredentials = undefined;
    dockLayout.dispose();
  }

  function reconcile(
    next: DesktopPanelInputSnapshot,
    previous: DesktopPanelInputSnapshot | undefined,
  ): void {
    if (next.suppressed !== previous?.suppressed) {
      const restored = dockLayout.setSuppressed(host.suppressed);
      if (host.suppressed) {
        returnToPicker();
      } else if (restored) {
        void refreshEnvironments();
      }
    }
    const gatewayAvailabilityChanged =
      next.client !== previous?.client || next.available !== previous?.available;
    const contextChanged =
      gatewayAvailabilityChanged ||
      next.sessions !== previous?.sessions ||
      next.embedded !== previous?.embedded ||
      next.documentMode !== previous?.documentMode ||
      next.sessionKey !== previous?.sessionKey ||
      next.sessionAgentId !== previous?.sessionAgentId ||
      next.documentControl !== previous?.documentControl ||
      (!sameDesktopTarget(next.requestedSource, previous?.requestedSource ?? null) &&
        (!host.embedded || host.suppliedEnvironments !== null || usesAutomaticSource()));
    if ((host.documentMode || host.embedded) && contextChanged) {
      returnToPicker("pending");
      if (host.available && (!host.embedded || (host.presented && host.refreshOnPresentation))) {
        void refreshEnvironments();
      }
    } else if (
      host.embedded &&
      next.presented !== previous?.presented &&
      phase !== "disconnected"
    ) {
      controls.pictureInPicture.close();
      controls.mobileKeyboard.reset();
      if (!host.presented) {
        controls.audio.retire();
      }
      if (
        handoff.setPresented(host.presented, () => returnToPicker("pending")) &&
        host.refreshOnPresentation
      ) {
        void refreshEnvironments();
      }
    } else if (gatewayAvailabilityChanged) {
      if (!host.available && dockLayout.open) {
        dockLayout.hideWithoutPersisting();
        returnToPicker();
      } else if (host.available && dockLayout.restoreOpenState()) {
        void refreshEnvironments();
      }
    }
    if (
      next.suppliedEnvironments !== previous?.suppliedEnvironments &&
      host.suppliedEnvironments !== null
    ) {
      environments = [...host.suppliedEnvironments];
      notify();
      const selected = environments.find((entry) => entry.id === currentId);
      if (currentSource) {
        sessionSource.setDesktopSource(currentSource, selected?.desktopAvailability);
      }
    }
    if (!previous && !host.documentMode && !host.embedded && dockLayout.open) {
      void refreshEnvironments();
    }
    dockLayout.syncReservation();
    const sandbox = currentSource?.kind === "sandbox";
    host.onFocusTargetChange?.({
      kind: "desktop",
      control: !sandbox && controlling,
      ...(selection === "picker"
        ? {}
        : sandbox || selection === "explicit" || host.sessionKey === null
          ? { source: currentId }
          : { session: host.sessionKey, agentId: host.sessionAgentId }),
    });
  }

  const handleToggleRequest = (event: Event): void => {
    if (host.documentMode || host.suppressed || (host.embedded && !host.presented)) {
      return;
    }
    const detail =
      event instanceof CustomEvent && typeof event.detail === "object" && event.detail !== null
        ? (event.detail as DesktopPanelToggleDetail) // SAFETY: shared panel event payload; consumed fields are validated below.
        : null;
    if (!host.embedded && (detail?.dock === "right" || detail?.dock === "bottom")) {
      dockLayout.setDock(detail.dock, false);
    }
    if (detail?.open === false) {
      closePanel();
      return;
    }
    if (!host.available || (host.embedded && !host.client)) {
      return;
    }
    const wasOpen = host.embedded || dockLayout.open;
    if (!host.embedded) {
      dockLayout.setOpen(true);
    }
    // A new human step opens its exact source view-only, even if a previous
    // request left this same desktop under manual control. Reopening the same
    // pending step preserves its viewer; reconnect never answers the question.
    handoff.beginRequiredAction(detail, () => returnToPicker("explicit"));
    const environmentId = detail?.environmentId ?? (detail?.open === true ? currentId : null);
    if (environmentId) {
      void connectRequestedEnvironment(environmentId, Boolean(detail?.environmentId));
    } else if (host.embedded) {
      returnToPicker(host.sessionKey !== null ? "pending" : "picker");
      void refreshEnvironments();
    } else if (!wasOpen) {
      void refreshEnvironments();
    } else if (detail?.open !== true) {
      closePanel();
    }
  };

  function closePanel(): void {
    returnToPicker();
    if (!host.embedded) {
      dockLayout.setOpen(false);
    }
  }

  function returnToPicker(sourceSelection: typeof selection = "picker"): void {
    disconnectConnection();
    phase = "picker";
    selection = sourceSelection;
    currentId = null;
    currentSource = null;
    savedCredentials = undefined;
    credentialAuth = undefined;
    desktopApps = [];
    controlling = false;
    sizingMode = "fit";
    canResize = false;
    disconnectedReason = null;
    hostSetup.clear();
    notify();
    sessionSource.clearDesktopSource();
  }

  function disconnectConnection(retainViewer = false): void {
    if (active) {
      controls.audio.close();
      controls.pictureInPicture.close();
      controls.mobileKeyboard.reset();
    }
    operation += 1;
    lifecycle.cancelSurfaceWait();
    pendingConnection = null;
    handoff.begin(retainViewer);
    if (!retainViewer) {
      sessionSource.invalidate();
      loading = false;
      if (active) {
        controls.launcher.clear();
      }
    }
  }

  async function refreshEnvironments(
    expectedOperationId?: number,
    resolvedSessionTarget?: string | null,
    refresh = false,
  ): Promise<boolean> {
    if (!host.client || !host.available || (host.embedded && !host.presented)) {
      return false;
    }
    const operationId = expectedOperationId ?? ++operation;
    loading = true;
    errorText = null;
    notify();
    let refreshed = false;
    let requestedSource: string | undefined;
    let notice: string | undefined;
    if (host.suppliedEnvironments !== null) {
      environments = [...host.suppliedEnvironments];
      loading = false;
      notify();
      const selected = environments.find(
        (entry) => entry.id === host.requestedSource && entry.desktop,
      );
      if (selected && selection === "pending") {
        selection = "resolved";
        await connectEnvironment(selected.id, false);
      }
      return true;
    }
    const inventoryRequest = sessionSource.loadInventory({
      automatic: selection === "pending",
      target: resolvedSessionTarget,
      refresh,
      isCurrent: () => operationId === operation && (!host.embedded || host.presented),
    });
    try {
      const inventory = await inventoryRequest.result;
      if (inventory && inventoryRequest.isCurrent()) {
        requestedSource = inventory.selectedSource;
        notice = inventory.notice;
        hostSetup.set(usesAutomaticSource() ? (inventory.hostSetup ?? null) : null);
        const listed = inventory.environments;
        environments = listed;
        notify();
        refreshed = true;
        void inventory.findOtherSource?.().then(
          (other) => {
            if (other && environments === listed) {
              environments = [...listed, other];
              notify();
            }
          },
          () => undefined,
        );
      }
    } catch (error) {
      if (inventoryRequest.isCurrent()) {
        errorText = t("desktop.errors.listFailed", { error: formatUiError(error) });
        if (host.requestedSource !== null || host.sessionKey !== null) {
          phase = "inventory-error";
        }
      }
    } finally {
      if (inventoryRequest.isCurrent()) {
        loading = false;
        notify();
      }
    }
    if (refreshed && inventoryRequest.isCurrent() && selection === "pending") {
      if (requestedSource !== undefined) {
        selection = "resolved";
        notify();
        await connectEnvironment(
          requestedSource,
          host.documentControl && !sandboxDesktopSource(requestedSource),
        );
      } else if (host.requestedSource !== null || host.sessionKey !== null) {
        noticeText = notice ?? (hostSetup.view() ? null : t("desktop.sourceUnavailable"));
        notify();
      }
    }
    return refreshed;
  }

  async function connectRequestedEnvironment(
    environmentId: string,
    explicit = true,
  ): Promise<void> {
    if (
      environmentId === currentId &&
      (phase === "connecting" || phase === "connected" || phase === "credentials")
    ) {
      if (explicit) {
        selection = "explicit";
        notify();
      }
      return;
    }
    returnToPicker(explicit ? "explicit" : selection);
    currentId = environmentId;
    phase = "connecting";
    const operationId = operation;
    const inventoryLoaded = await refreshEnvironments(operationId, environmentId);
    if (operationId !== operation) {
      return;
    }
    if (!inventoryLoaded) {
      phase = "inventory-error";
      notify();
      return;
    }
    void connectEnvironment(environmentId, false);
  }

  function takeControl(): void {
    lifecycle.surface()?.closest<HTMLElement>(".desktop-content")?.focus({ preventScroll: true });
    void connectEnvironment(currentId, true);
  }

  function reconnect(): void {
    void connectEnvironment(currentId, controlling && currentSource?.kind !== "sandbox");
  }

  async function connectEnvironment(
    environmentId: string | null,
    control: boolean,
    takeoverRecovery = false,
  ): Promise<void> {
    const client = host.client;
    if (!environmentId || !client || !host.available || (host.embedded && !host.presented)) {
      return;
    }
    connectionTransition =
      phase === "connected" && currentId === environmentId && controlling !== control
        ? control
          ? "taking-control"
          : "switching-to-viewing"
        : "connecting";
    connectionFailure = null;
    if (currentId !== environmentId) {
      savedCredentials = undefined;
      credentialAuth = undefined;
      sizingMode = "fit";
    }
    canResize = false;
    hostSetup.clear();
    const environment = environments.find((candidate) => candidate.id === environmentId);
    desktopApps = [...(environment?.worker?.desktopApps ?? [])];
    disconnectConnection(currentId === environmentId);
    const operationId = operation;
    const source = desktopSourceForEnvironment(environment ?? { id: environmentId });
    currentId = environmentId;
    currentSource = source;
    sessionSource.setDesktopSource(source, environment?.desktopAvailability);
    controlling = control;
    phase = "connecting";
    errorText = null;
    disconnectedReason = null;
    if (!takeoverRecovery) {
      noticeText = null;
    }
    controlTakeoverRecoveryUsed = takeoverRecovery;
    notify();
    try {
      const supplied = desktopAuth.forObserve(source, credentialAuth, savedCredentials);
      const observed = await client.request<DesktopObserveResult>("desktop.observe", {
        source,
        control,
        ...(supplied ? { credentials: supplied } : {}),
      });
      const abandon = () => releaseDesktopObservation(client, observed.wsPath);
      if (operationId !== operation) {
        abandon();
        return;
      }
      controlling = observed.control;
      canResize = observed.canResize === true;
      notify();
      if ((!canResize || !controlling) && sizingMode === "match") {
        sizingMode = "fit";
      }
      const authResult = desktopAuth.forConnection(observed, savedCredentials);
      if (authResult.phase === "credentials") {
        handoff.disconnect();
      }
      handoff.retainObservation(abandon);
      credentialAuth = authResult.auth ?? credentialAuth;
      if (authResult.phase === "credentials") {
        pendingConnection = { environmentId, control, observed, operationId };
        phase = "credentials";
        notify();
        return;
      }
      await connectObserved(
        { environmentId, control, observed, operationId },
        authResult.credentials,
      );
    } catch (error) {
      const requiredAuth = desktopAuth.desktopCredentialRequirement(error);
      if (requiredAuth && operationId === operation) {
        handoff.disconnect();
        credentialAuth = requiredAuth;
        pendingConnection = { environmentId, control, operationId };
        phase = "credentials";
        notify();
        return;
      }
      failConnection(operationId, error);
    }
  }

  async function connectObserved(
    pending: ObservedDesktopConnection,
    credentials?: DesktopCredentials,
  ): Promise<void> {
    const client = host.client;
    if (!client || pending.operationId !== operation) {
      return;
    }
    phase = "connecting";
    notify();
    try {
      const target = lifecycle.surface() ?? (await lifecycle.waitForSurface());
      if (pending.operationId !== operation) {
        return;
      }
      if (!target) {
        throw new Error(t("desktop.unavailable"));
      }
      controls.audio.connect(pending.observed, client.gatewayUrl);
      const connection = await host.desktopClientFactory().connect({
        background: "var(--bg)",
        isCurrent: () => pending.operationId === operation,
        wsUrl: pending.observed.wsPath,
        gatewayUrl: client.gatewayUrl,
        credentials,
        viewOnly: !pending.observed.control,
        canResize: pending.observed.canResize,
        platform: environments.find((e) => e.id === pending.environmentId)?.platform,
        onClipboardChange: notify,
        sizingMode,
        target,
        onConnect: () => {
          if (pending.operationId === operation) {
            handoff.setSizingMode(sizingMode);
            handoff.markConnected();
            phase = "connected";
            notify();
            const focused = target.ownerDocument.activeElement;
            if (pending.observed.control && focused === target.closest(".desktop-content")) {
              desktopTransport.desktopCanvas(target)?.focus({ preventScroll: true });
            }
          }
        },
        onDisconnect: (detail) => {
          if (pending.operationId === operation) {
            handleDesktopDisconnect(pending.environmentId, detail);
          }
        },
        onSecurityFailure: (detail) => {
          if (pending.operationId === operation) {
            const reason = formatUiExternalText(detail.reason, t("desktop.unknownReason"));
            errorText = t("desktop.errors.securityFailed", { reason });
            notify();
            failConnection(pending.operationId, new Error(reason));
          }
        },
      });
      if (pending.operationId !== operation) {
        connection.disconnect();
        return;
      }
      handoff.attach(connection);
      handoff.setSizingMode(sizingMode);
    } catch (error) {
      failConnection(pending.operationId, error);
    }
  }

  function failConnection(operationId: number, error: unknown): void {
    if (operationId !== operation) {
      return;
    }
    disconnectConnection();
    connectionFailure = "error";
    phase = "disconnected";
    disconnectedReason = formatUiError(error);
    notify();
  }

  function handleCredentialsSubmit(event: SubmitEvent): void {
    event.preventDefault();
    const pending = pendingConnection;
    if (!pending || pending.operationId !== operation) {
      return;
    }
    const credentials = desktopAuth.fromForm(
      // SAFETY: the credentials form is the currentTarget of its submit handler.
      new FormData(event.currentTarget as HTMLFormElement),
      credentialAuth,
    );
    if (!credentials) {
      return;
    }
    savedCredentials = credentials;
    pendingConnection = null;
    if (pending.observed) {
      void connectObserved({ ...pending, observed: pending.observed }, credentials);
    } else {
      void connectEnvironment(pending.environmentId, pending.control);
    }
  }

  function handleDesktopDisconnect(
    environmentId: string | null,
    { code, reason, clean }: desktopTransport.DesktopDisconnectDetail,
  ): void {
    disconnectConnection();
    if (code === 1008 && credentialAuth === "ard-account" && environmentId !== null) {
      savedCredentials = savedCredentials?.username
        ? { username: savedCredentials.username }
        : undefined;
      pendingConnection = {
        environmentId,
        control: controlling,
        operationId: operation,
      };
      phase = "credentials";
      errorText = t("desktop.errors.securityFailed", {
        reason: formatUiExternalText(reason, t("desktop.unknownReason")),
      });
      notify();
      return;
    }
    if (
      code === 4000 &&
      (reason === "control-taken" || reason?.startsWith("control-taken:")) &&
      controlling &&
      environmentId !== null &&
      (!host.embedded || host.presented) &&
      !controlTakeoverRecoveryUsed
    ) {
      const operator = formatUiExternalText(reason.slice("control-taken:".length));
      noticeText = operator ? t("desktop.controlTakenBy", { operator }) : t("desktop.controlTaken");
      notify();
      void connectEnvironment(environmentId, false, true);
      return;
    }
    connectionFailure = clean ? "closed" : "lost";
    phase = "disconnected";
    if (code === 4006 && currentSource?.kind === "sandbox") {
      disconnectedReason = t("desktop.sandboxViewEnded");
      notify();
      return;
    }
    disconnectedReason =
      formatUiExternalText(reason, code ? t("desktop.closeCode", { code: String(code) }) : "") ||
      (!clean ? t("desktop.errors.connectionFailed") : null);
    notify();
  }

  return {
    notify,
    subscribe: lifecycle.subscribe,
    attach(nextControls: DesktopPanelControls, retainOpen: boolean) {
      controls = nextControls;
      active = true;
      lifecycle.attach(retainOpen);
    },
    inputsChanged: notify,
    surface: lifecycle.surface,
    launchTarget: () => ({
      client: host.client,
      source: currentSource,
      presented: !host.embedded || host.presented,
      state: phase,
      apps: desktopApps,
    }),
    get view() {
      return projectDesktopPanelView(
        {
          host,
          surfaceRef: lifecycle.surfaceRef,
          clipboardText: keyboardTarget()?.clipboardText,
          environments,
          currentId,
          phase,
          loading,
          automaticSource: usesAutomaticSource(),
          hostSetup: hostSetup.view(),
          controlling,
          errorText,
          noticeText,
          disconnectedReason,
          connectionTransition,
          connectionFailure,
          controlTakeoverRecoveryUsed,
          desktopApps,
          sizingMode,
          canResize,
          username: savedCredentials?.username ?? "",
          ardAccount: credentialAuth === "ard-account",
          controls,
          sessionSource,
          dockLayout,
        },
        {
          onRefresh: recheck,
          onConnect: (environmentId) => {
            selection = "explicit";
            notify();
            void connectEnvironment(environmentId, false);
          },
          onSandboxToggle: (environmentId) => {
            selection = sandboxDesktopSource(environmentId) ? "explicit" : "resolved";
            notify();
            void connectEnvironment(environmentId, false);
          },
          onCredentialsSubmit: handleCredentialsSubmit,
          onBack: selection === "explicit" ? () => returnToPicker() : undefined,
          onRetry: () => {
            if ((phase === "inventory-error" && host.documentMode) || !currentId) {
              selection = selection === "picker" ? "picker" : "pending";
              phase = "picker";
              notify();
              void refreshEnvironments(undefined, undefined, true);
              return;
            }
            if (phase === "inventory-error" && currentId) {
              void connectRequestedEnvironment(currentId);
              return;
            }
            reconnect();
          },
          onSizingChange: (mode) => {
            sizingMode = mode;
            notify();
            handoff.setSizingMode(mode);
          },
          onControlToggle: () =>
            controlling ? void connectEnvironment(currentId, false) : takeControl(),
          onTakeControl: takeControl,
          onLaunch: (app) => controls.launcher.launch(app),
          onClose: closePanel,
          onDocumentClose: () => host.onDocumentClose?.(),
          focusTarget: () => ({
            basePath: host.basePath,
            source: currentId,
            control: controlling,
            workspaceControls: host.workspaceControls,
          }),
          onDisconnect: () => {
            if (host.embedded && (host.sessionKey !== null || host.suppliedEnvironments !== null)) {
              handleDesktopDisconnect(currentId, { clean: true });
            } else {
              returnToPicker();
            }
          },
        },
      );
    },
    audioTarget,
    keyboardTarget,
    dockLayout,
    handleToggleRequest,
  };
}

export type DesktopPanelOwner = ReturnType<typeof createDesktopPanel>;
