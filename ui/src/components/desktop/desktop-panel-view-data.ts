import type { EnvironmentSummary, WorkerDesktopAppId } from "@openclaw/gateway-protocol";
import type { DockLayout } from "../dock-layout.ts";
import { desktopSourceForEnvironment, sandboxDesktopSource } from "./desktop-inventory.ts";
import type { DesktopPanelControls, DesktopPanelInputs } from "./desktop-panel-inputs.ts";
import type { DesktopPanelState, DesktopSizingMode } from "./desktop-panel-state.ts";
import type { DesktopSessionOwner } from "./desktop-session-owner.ts";
import type { DesktopHostSetup } from "./host-desktop-setup.ts";

type DesktopViewFacts = {
  clipboardText?: string;
  host: DesktopPanelInputs;
  surfaceRef: (target: HTMLElement | undefined) => void;
  environments: EnvironmentSummary[];
  currentId: string | null;
  phase: DesktopPanelState;
  loading: boolean;
  automaticSource: boolean;
  hostSetup: DesktopHostSetup | null;
  controlling: boolean;
  errorText: string | null;
  noticeText: string | null;
  disconnectedReason: string | null;
  connectionTransition: "connecting" | "taking-control" | "switching-to-viewing";
  connectionFailure: "error" | "lost" | "closed" | null;
  controlTakeoverRecoveryUsed: boolean;
  desktopApps: WorkerDesktopAppId[];
  sizingMode: DesktopSizingMode;
  canResize: boolean;
  username: string;
  ardAccount: boolean;
  controls: DesktopPanelControls;
  sessionSource: Pick<DesktopSessionOwner, "desktopAvailability" | "startupEnvironment">;
  dockLayout: DockLayout<"bottom" | "right">;
};
type DesktopViewActions = {
  onRefresh: () => void;
  onConnect: (environmentId: string) => void;
  onSandboxToggle: (environmentId: string) => void;
  onCredentialsSubmit: (event: SubmitEvent) => void;
  onBack: (() => void) | undefined;
  onRetry: () => void;
  onSizingChange: (mode: DesktopSizingMode) => void;
  onControlToggle: () => void;
  onTakeControl: () => void;
  onLaunch: (app: WorkerDesktopAppId) => void;
  onClose: () => void;
  onDocumentClose: () => void;
  focusTarget: () => {
    basePath: string;
    source: string | null;
    control: boolean;
    workspaceControls: boolean;
  };
  onDisconnect: () => void;
};
export function projectDesktopPanelView(facts: DesktopViewFacts, actions: DesktopViewActions) {
  const {
    host,
    surfaceRef,
    environments,
    currentId,
    phase,
    loading,
    automaticSource,
    hostSetup,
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
    username,
    ardAccount,
    controls,
    sessionSource,
    dockLayout,
  } = facts;
  const environment = environments.find((entry) => entry.id === currentId);
  const automaticPicker = automaticSource && host.embedded && host.sessionKey !== null;
  const unresolvedSource = automaticPicker && !currentId && !hostSetup;
  const checkingSource = unresolvedSource && (phase === "picker" || phase === "inventory-error");
  const sandboxShown = currentId !== null && sandboxDesktopSource(currentId) !== undefined;
  const otherSource =
    currentId === null
      ? undefined
      : environments.find(
          (entry) => (sandboxDesktopSource(entry.id) !== undefined) !== sandboxShown,
        );
  const sessionScoped =
    host.sessionKey !== null ||
    (typeof host.requestedSource === "string"
      ? sandboxDesktopSource(host.requestedSource) !== undefined
      : host.requestedSource !== null);
  return {
    // Any session can get a sandbox browser, so its controls keep a place from the first frame.
    sandboxChoice: sessionScoped
      ? {
          available: otherSource !== undefined,
          shown: sandboxShown,
          onToggle: () => otherSource && actions.onSandboxToggle(otherSource.id),
        }
      : null,
    clipboardText: facts.clipboardText,
    documentMode: host.documentMode,
    embedded: host.embedded,
    surfaceRef,
    workspaceControls: host.workspaceControls,
    machine: currentId
      ? {
          name: environment?.label || currentId,
          host: desktopSourceForEnvironment({ id: currentId }).kind === "host",
        }
      : null,
    content: {
      state: checkingSource ? ("picker" as const) : phase,
      loading,
      automaticSource,
      hasTarget: host.sessionKey !== null || host.requestedSource !== null,
      errorText: checkingSource ? null : errorText,
      noticeText: unresolvedSource ? null : noticeText,
      takeoverText:
        controlTakeoverRecoveryUsed && (phase === "connecting" || phase === "connected")
          ? noticeText
          : null,
      transition: connectionTransition,
      availability: sessionSource.desktopAvailability,
      picker: {
        automatic: automaticPicker,
        knownTarget: host.requestedSource !== null && noticeText === null && errorText === null,
        notice: checkingSource ? (errorText ?? noticeText) : null,
        onDisconnect: actions.onDisconnect,
        environments,
        hostSetup,
        onRefresh:
          checkingSource && phase === "inventory-error" ? actions.onRetry : actions.onRefresh,
        onConnect: actions.onConnect,
      },
      credentials: {
        ardAccount,
        username,
        onSubmit: actions.onCredentialsSubmit,
        onBack: actions.onBack,
      },
      recovery: {
        kind: connectionFailure,
        reason: disconnectedReason,
        onRetry: actions.onRetry,
      },
    },
    controlling,
    desktopApps,
    launcher: controls.launcher,
    startup: sessionSource.startupEnvironment,
    sizing: {
      mode: sizingMode,
      canResize: canResize && controlling && phase === "connected",
      onChange: actions.onSizingChange,
    },
    mobileKeyboard: controls.mobileKeyboard,
    pictureInPicture: controls.pictureInPicture,
    audio: controls.audio,
    fullscreenMode: controls.fullscreenMode,
    dockLayout,
    onControlToggle: actions.onControlToggle,
    onTakeControl: actions.onTakeControl,
    onLaunch: actions.onLaunch,
    onClose: actions.onClose,
    onDocumentClose: actions.onDocumentClose,
    focusTarget: actions.focusTarget,
    onDisconnect: actions.onDisconnect,
  };
}
