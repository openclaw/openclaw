import type {
  createTerminalDefaultColorQueryResponder,
  GhosttyTerminalController,
} from "@openclaw/libterminal/browser";
import type { NativeTerminalToolbar } from "../../app/native-terminal-toolbar.ts";
import { parseCatalogSessionKey, type CatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import type { TerminalGatewayClient } from "./terminal-connection.ts";
import type { TerminalPanelTab } from "./terminal-panel-tabs.tsx";
import type { TerminalPanelUpload } from "./terminal-panel-upload.ts";
import type { TerminalRestoreInput } from "./terminal-restore-input.ts";
import type { StartupInputBuffer } from "./terminal-startup-input.ts";
import type { TerminalTabReadinessState } from "./terminal-tab-readiness.ts";

export type TerminalStagedInput = {
  text: string;
  attachments: { name: string; path: string }[];
};

export type TerminalSessionListOptions = { preserveError?: boolean };

export type TerminalPanelSessionTab = TerminalPanelTab &
  TerminalTabReadinessState & {
    gatewaySessionId: string;
    pendingInput: StartupInputBuffer;
    defaultColorQueries: ReturnType<typeof createTerminalDefaultColorQueryResponder>;
    controller: GhosttyTerminalController;
    shell: string;
    host: HTMLDivElement;
    stagedInput?: TerminalStagedInput;
    inputSent?: number;
    inputConfirmed?: number;
    pendingOpen?: TerminalPanelOpenAction;
    cancelPendingIntent?: () => void;
    cancelled?: "close" | "lifecycle";
  };

export type TerminalRouteTarget = { sessionId: string } | { catalog: CatalogSessionKey } | null;

export type TerminalInputs = {
  gatewayConnected: boolean;
  mobile: boolean;
  client: TerminalGatewayClient | null;
  agentId: string | null;
  sessionKey: string | null;
  available: boolean;
  suppressed: boolean;
  themeMode: "dark" | "light";
  basePath: string;
  fullscreen: boolean;
  embedded: boolean;
  openingInput?: TerminalRestoreInput;
  onClose: (() => void) | undefined;
  tabsInHeader: boolean;
  page: boolean;
  routeTarget: TerminalRouteTarget;
  toolbar: NativeTerminalToolbar | undefined;
  onReconnect: (() => void) | undefined;
};

export type TerminalOperation = {
  generation: number;
  client: TerminalGatewayClient;
  signal: AbortSignal;
  cancelIntent?: () => void;
};

export type TerminalRestoreBatch = {
  operation: TerminalOperation;
  pending: Map<string, TerminalPanelSessionTab | undefined>;
  userClosedTab: boolean;
  input: TerminalRestoreInput;
  cancelIntent?: () => void;
};

export function resolveTerminalPanelOwnerSessionKey(
  sessionKey: string | null,
  catalog?: CatalogSessionKey,
): string | undefined {
  const key = sessionKey?.trim();
  return !catalog && key && !parseCatalogSessionKey(key) ? key : undefined;
}

export type TerminalPanelAction =
  | { kind: "restore"; agentId: string | null }
  | { kind: "open"; agentId: string | null }
  | { kind: "catalog"; agentId: string | null; catalog: CatalogSessionKey }
  | { kind: "attach"; sessionId: string; agentOwned: boolean };

export type TerminalPanelOpenAction = Extract<TerminalPanelAction, { kind: "catalog" | "open" }>;

export type TerminalPanelError = {
  text: string;
  retryAction?: TerminalPanelOpenAction | { kind: "resume" } | { kind: "restore" };
};

export type TerminalPanelSessionState = {
  tabs: TerminalPanelSessionTab[];
  activeId: string | null;
  booting: boolean;
  error: TerminalPanelError | null;
};

export interface TerminalPanelSessionHost {
  readonly inputs: HTMLElement & TerminalInputs;
  readonly updateComplete: Promise<unknown>;
  publish(): void;
  readonly isConnected: boolean;
  readonly terminalFontFamily: string;
  readonly terminalPanelOpen: boolean;
  readonly terminalPanelUploadController: TerminalPanelUpload;
  closeTerminalPanel(): void;
  findTerminalPanelViewport(): Element | null;
  hideTerminalPanelForUnavailableSurface(): void;
  resetTerminalSessionPicker(): void;
  restoreTerminalPanelOpenState(): boolean;
}

export const TERMINAL_OUTPUT_ENCODER = new TextEncoder();

export function shellBasename(shell: string): string {
  return shell.split(/[\\/]/).pop()?.trim() || "shell";
}

export function hasUnconfirmedTerminalInput(tab: TerminalPanelSessionTab): boolean {
  return Boolean(tab.inputUncertain) || (tab.inputSent ?? 0) > (tab.inputConfirmed ?? 0);
}

export function terminalFolderName(
  tab: TerminalPanelSessionTab,
  tabs: readonly TerminalPanelSessionTab[],
  title: string | undefined,
): string {
  const folder = tab.cwd?.split(/[\\/]/).findLast(Boolean);
  const name = title?.trim() || folder || tab.cwd || shellBasename(tab.shell);
  const taken = (candidate: string) =>
    tabs.some((entry) => entry !== tab && entry.folderName === candidate);
  if (!taken(name)) {
    return name;
  }
  let number = tab.sequence;
  while (taken(`${name} · ${number}`)) {
    number += 1;
  }
  return `${name} · ${number}`;
}

export function forceTerminalRender(controller: GhosttyTerminalController): void {
  const term = controller.terminal;
  if (term.renderer && term.wasmTerm) {
    term.renderer.render(term.wasmTerm, true, term.viewportY, term, 0);
  }
}
