import type { Browser, BrowserContext, CDPSession, Dialog, Frame, Page } from "playwright-core";
import type { BridgeDownloadReader } from "./bridge-download-registry.js";
import type { BrowserDownloadCandidate, BrowserDownloadResult } from "./download-types.js";
import type { BrowserEngineId } from "./engines/types.js";
import type { PendingBrowserDownload } from "./pw-download-capture.js";

export type BrowserConsoleMessage = {
  type: string;
  text: string;
  timestamp: string;
  location?: { url?: string; lineNumber?: number; columnNumber?: number };
};

export type BrowserPageError = {
  message: string;
  name?: string;
  stack?: string;
  timestamp: string;
};

export type BrowserNetworkRequest = {
  id: string;
  timestamp: string;
  method: string;
  url: string;
  resourceType?: string;
  status?: number;
  ok?: boolean;
  failureText?: string;
};

export type BrowserObservationSource = readonly string[];

export type ObservedEntry<T> = T & { observationSource?: BrowserObservationSource };

export type BrowserObservedDialogRecord = {
  id: string;
  type: string;
  message: string;
  defaultValue?: string;
  openedAt: string;
  closedAt?: string;
  closedBy?: "agent" | "armed" | "auto" | "timeout" | "remote";
};

export type BrowserObservedState = {
  dialogs: {
    pending: BrowserObservedDialogRecord[];
    recent: BrowserObservedDialogRecord[];
  };
};

export type RetainedBrowserObservedState = {
  dialogs: {
    pending: ObservedEntry<BrowserObservedDialogRecord>[];
    recent: ObservedEntry<BrowserObservedDialogRecord>[];
  };
};

export class BrowserObservedDialogBlockedError extends Error {
  readonly browserState: RetainedBrowserObservedState;

  constructor(browserState: RetainedBrowserObservedState) {
    super("Browser action blocked by a modal dialog.");
    this.name = "BrowserObservedDialogBlockedError";
    this.browserState = browserState;
  }
}

export function isBrowserObservedDialogBlockedError(
  err: unknown,
): err is BrowserObservedDialogBlockedError {
  return err instanceof BrowserObservedDialogBlockedError;
}

export type PendingObservedDialog = ObservedEntry<BrowserObservedDialogRecord> & {
  dialog: Dialog;
};

export type ArmedDialogResponse = {
  accept: boolean;
  promptText?: string;
  expiresAtMonotonicMs: number;
  timer?: ReturnType<typeof setTimeout>;
};

export type ConnectedBrowser = {
  browser: Browser;
  engine?: BrowserEngineId;
  headless?: boolean;
  onDisconnected?: () => void;
};

export type ActionDownloadCapture = {
  beforeSave?: (download: BrowserDownloadCandidate) => Promise<void> | void;
  lastEventAtMs?: number;
  pending: Array<Promise<BrowserDownloadResult>>;
  waiters: Array<() => void>;
};

export type PageState = {
  console: ObservedEntry<BrowserConsoleMessage>[];
  errors: ObservedEntry<BrowserPageError>[];
  readNetworkRequests?: (clear?: boolean) => ObservedEntry<BrowserNetworkRequest>[];
  armIdUpload: number;
  armIdDownload: number;
  downloadWaiterDepth: number;
  takeDownload?: BridgeDownloadReader;
  unreportedDownloads?: PendingBrowserDownload[];
  actionDownloadCapture?: ActionDownloadCapture;
  nextObservedDialogId: number;
  pendingDialogs: PendingObservedDialog[];
  recentDialogs: ObservedEntry<BrowserObservedDialogRecord>[];
  armedDialogResponse?: ArmedDialogResponse;
  dialogAbortControllers: Set<AbortController>;
  emulation?: {
    session?: Promise<CDPSession>;
    transitionTail?: Promise<void>;
    transitionAbort?: AbortController;
    metricsOwner?: { session: CDPSession; viewport: { width: number; height: number } };
    touch?: { session: CDPSession; enabled: boolean };
  };
  roleRefs?: Record<string, { role: string; name?: string; nth?: number; domMarker?: boolean }>;
  roleRefsMode?: "role" | "aria";
  roleRefsFrame?: Frame;
  roleRefsTargetKey?: string;
  roleRefsInvalidated?: boolean;
};

export type RoleRefs = NonNullable<PageState["roleRefs"]>;
export type RoleRefsCacheEntry = {
  refs: RoleRefs;
  mode?: NonNullable<PageState["roleRefsMode"]>;
};

export type ContextState = {
  traceActive: boolean;
  traceStarting?: ReturnType<BrowserContext["tracing"]["start"]>;
  traceStopping?: Promise<string>;
  stoppedTrace?: string;
};

export const pageStates = new WeakMap<Page, PageState>();
export const contextStates = new WeakMap<BrowserContext, ContextState>();
export const observedContexts = new WeakSet<BrowserContext>();

export const MAX_CONSOLE_MESSAGES = 500;
export const MAX_PAGE_ERRORS = 200;
export const MAX_NETWORK_REQUESTS = 500;
export const MAX_RECENT_DIALOGS = 20;
export const OBSERVED_DIALOG_TIMEOUT_MS = 120_000;

export type PlaywrightConnectionRetirement = {
  readonly retired: boolean;
  refresh?: () => boolean;
  close: () => Promise<void>;
};

export const cachedByCdpUrl = new Map<string, ConnectedBrowser>();
export const connectingByCdpUrl = new Map<string, Promise<ConnectedBrowser>>();
export const closeConnectionPromises = new WeakMap<ConnectedBrowser, Promise<void>>();
export const PLAYWRIGHT_CONNECTION_CLOSE_TIMEOUT_MS = 2_000;
export const blockedTargetsByCdpUrl = new Set<string>();
export const blockedPageRefsByCdpUrl = new Map<string, WeakSet<Page>>();
