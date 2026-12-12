import type { AnnotationStroke } from "./browser-annotation.ts";
import type {
  BrowserLoginAction,
  BrowserInspectedNode,
  BrowserPanelTab,
  BrowserSelectMenu,
} from "./browser-client.ts";
import type { BrowserPanelView } from "./browser-panel-surface.ts";

export type BrowserPanelMode = "interact" | "annotate" | "inspect";
export type BrowserPanelState = {
  running: boolean | null;
  canAutoResizeViewport: boolean;
  tabs: BrowserPanelTab[];
  /** Stable tab handle (plugin alias when available), not a raw CDP target id. */
  activeTargetId: string | null;
  view: BrowserPanelView | null;
  loading: boolean;
  passkeyPending: boolean;
  selectMenu: (BrowserSelectMenu & { x: number; y: number; dismiss(): void }) | null;
  errorText: string | null;
  errorRetry: (() => Promise<unknown>) | null;
  noticeText: string | null;
  mode: BrowserPanelMode;
  strokes: AnnotationStroke[];
  inspected: BrowserInspectedNode | null;
  inspectPointer: { x: number; y: number } | null;
  evaluateUnavailable: boolean;
  screenshotUnavailable: boolean;
  /** This panel's connection holds operator control; other browser input is paused. */
  controlling: boolean;
  login: {
    sourceTargetId: string;
    privateTargetId?: string;
    reviewingLogin?: true;
    pendingAction?: BrowserLoginAction;
  } | null;
  /** The Gateway confirmed this route reaches a browser the panel can take control of. */
  controlAvailable: boolean;
  urlDraft: string;
  pendingNewTab: boolean;
  urlDraftEditing: boolean;
  addressInput: HTMLInputElement | undefined;
};

export type BrowserPanelStateWriter<Keys extends keyof BrowserPanelState> = Pick<
  BrowserPanelState,
  Keys
> & {
  setState<Key extends Keys>(key: Key, value: BrowserPanelState[Key]): void;
};

export function initialBrowserPanelState(): BrowserPanelState {
  return {
    running: null,
    canAutoResizeViewport: false,
    tabs: [],
    activeTargetId: null,
    view: null,
    loading: false,
    passkeyPending: false,
    selectMenu: null,
    errorText: null,
    errorRetry: null,
    noticeText: null,
    mode: "interact",
    strokes: [],
    inspected: null,
    inspectPointer: null,
    evaluateUnavailable: false,
    screenshotUnavailable: false,
    controlling: false,
    login: null,
    controlAvailable: false,
    urlDraft: "",
    pendingNewTab: false,
    urlDraftEditing: false,
    addressInput: undefined,
  };
}
