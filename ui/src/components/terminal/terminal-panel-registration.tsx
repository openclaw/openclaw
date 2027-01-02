import { onSettled } from "solid-js";
import { nativeTerminalToolbar } from "../../app/native-terminal-toolbar.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import { nativeDockPanelCss as dockStyles } from "../dock-panel-styles.ts";
import { nativePanelTabStripCss as tabStyles } from "../panel-tab-strip-styles.ts";
import { retainShadowStyles } from "../solid/shadow-styles.ts";
import type { TerminalInputs } from "./terminal-panel-session-types.ts";
import { TerminalPanelHostedActions } from "./terminal-panel-view-chrome.tsx";
import { TerminalPanelView } from "./terminal-panel-view.tsx";
import {
  createTerminalPanel,
  type TerminalPanelOwner,
  type TerminalPanelMethods,
} from "./terminal-panel.ts";
import androidStyles from "../../styles/native-android.css?inline";
import terminalStyles from "./terminal-panel.css?inline";

type Host = SolidBridgeElement<TerminalInputs, TerminalPanelMethods>;

const owners = new WeakMap<HTMLElement, TerminalPanelOwner>();
const connections = new WeakMap<HTMLElement, () => void>();
function ownerFor(host: Host) {
  const retained = owners.get(host);
  if (retained) {
    return retained;
  }
  const owner = createTerminalPanel(host, onSettled);
  owners.set(host, owner);
  for (const key of [
    "hostedTabs",
    "activeHostedTabId",
    "hostedActions",
    "terminalPanelOpen",
  ] as const) {
    Object.defineProperty(host, key, { configurable: true, get: () => owner[key] });
  }
  return owner;
}
const styles = `${dockStyles}\n${tabStyles}\n${terminalStyles}`;
export const TerminalPanelHost = defineSolidBridge<TerminalInputs, TerminalPanelMethods>(
  "openclaw-terminal-panel",
  (_props, host) => {
    const content = terminalPanel(ownerFor(host));
    return (
      <>
        <style>{styles}</style>
        {content}
      </>
    );
  },
  {
    connected: (host) => connections.get(host)?.(),
    properties: {
      mobile: { default: false, type: Boolean },
      client: { default: null, attribute: false },
      gatewayConnected: { default: true, type: Boolean },
      agentId: { default: null, attribute: false },
      sessionKey: { default: null, attribute: false },
      available: { default: false, type: Boolean },
      suppressed: { default: false, type: Boolean },
      themeMode: { default: "dark", attribute: false },
      basePath: { default: "", attribute: false },
      fullscreen: { default: false, type: Boolean, reflect: true },
      embedded: { default: false, type: Boolean, reflect: true },
      openingInput: { default: undefined, attribute: false },
      onClose: { default: undefined, attribute: false },
      tabsInHeader: { default: false, type: Boolean },
      page: { default: false, type: Boolean },
      routeTarget: { default: null, attribute: false },
      toolbar: { default: undefined, attribute: false },
      onReconnect: { default: undefined, attribute: false },
    },
    propertyChanged: (host, key) => owners.get(host)?.inputsChanged(key),
    updateComplete: (host) => owners.get(host)?.updateComplete,
    methods: {
      activateTerminalHost: (host) => ownerFor(host).activateTerminalHost(),
      toggle: (host) => ownerFor(host).toggle(),
      closeTerminalPanel: (host) => ownerFor(host).closeTerminalPanel(),
      hideTerminalPanelForUnavailableSurface: (host) =>
        ownerFor(host).hideTerminalPanelForUnavailableSurface(),
      restoreTerminalPanelOpenState: (host) => ownerFor(host).restoreTerminalPanelOpenState(),
      resetTerminalSessionPicker: (host) => ownerFor(host).resetTerminalSessionPicker(),
      findTerminalPanelViewport: (host) => ownerFor(host).findTerminalPanelViewport(),
      selectHostedTab: (host, id, event) => ownerFor(host).selectHostedTab(id, event),
      closeHostedTab: (host, id) => ownerFor(host).closeHostedTab(id),
      handleToggleRequest: (host, event) => ownerFor(host).handleToggleRequest(event),
    },
  },
);

function terminalPanel(owner: TerminalPanelOwner) {
  const application = useOptionalApplication();
  owner.bindPresentation();
  const state = projectOwner(owner, (current) => current.viewState);
  onSettled(() => {
    let attached = false;
    let detach: (() => void) | undefined;
    const connect = () => {
      if (!attached && owner.inputs.isConnected) {
        attached = true;
        detach = owner.attach(application);
      }
    };
    connections.set(owner.inputs, connect);
    connect();
    return () => {
      connections.delete(owner.inputs);
      detach?.();
    };
  });
  <TerminalPanelHostedActions
    view={state.read}
    ref={(element) => {
      owner.hostedActionsContent = element;
    }}
  />;
  return <TerminalPanelView view={state.read} />;
}

export function FocusTerminalPanel(props: Parameters<typeof TerminalPanelHost>[0]) {
  const toolbar = nativeTerminalToolbar();
  onSettled(() => (toolbar ? retainShadowStyles(document, [androidStyles]) : undefined));
  return <TerminalPanelHost {...props} fullscreen={true} toolbar={toolbar} />;
}
