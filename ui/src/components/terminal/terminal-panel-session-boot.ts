import type { GhosttyTerminalController } from "@openclaw/libterminal/browser";
import { t } from "../../i18n/index.ts";
import { registerTerminalEnglish } from "../../i18n/locales/en-terminal.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { CatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { takePreparedCatalogTerminal } from "../../lib/sessions/catalog-terminal-start.ts";
import { resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";
import {
  TerminalOpenTimeoutError,
  TerminalOpenUnusableSessionError,
} from "./terminal-connection.ts";
import type {
  TerminalConnection,
  TerminalGatewayClient,
  TerminalOpenResult,
} from "./terminal-connection.ts";
import { disposeTerminalController } from "./terminal-controller-lifecycle.ts";
import { updateTerminalFont } from "./terminal-fonts.ts";
import { terminalOpenErrorText } from "./terminal-panel-chrome.ts";
import { replaceTerminalController } from "./terminal-panel-session-rendering.ts";
import {
  TERMINAL_OUTPUT_ENCODER,
  resolveTerminalPanelOwnerSessionKey,
  type TerminalOperation,
  type TerminalPanelError,
  type TerminalPanelOpenAction,
  type TerminalRestoreBatch,
  type TerminalStagedInput,
  shellBasename,
  type TerminalPanelSessionHost,
  type TerminalPanelSessionState,
  type TerminalPanelSessionTab,
} from "./terminal-panel-session-types.ts";
import { createIsolatedGhosttyTerminal } from "./terminal-runtime.ts";
import { createTerminalStartupInput } from "./terminal-startup-input.ts";
import { CATALOG_TERMINAL_READY_TIMEOUT_MS } from "./terminal-tab-readiness.ts";
import { terminalDynamicColors, terminalTheme } from "./terminal-theme.ts";

registerTerminalEnglish();

export function createTerminalTabReadiness(options: {
  isCurrent: (tab: TerminalPanelSessionTab) => boolean;
  onReady: (tab: TerminalPanelSessionTab) => void;
  onTimeout: (tab: TerminalPanelSessionTab) => void;
}) {
  function stop(tab: TerminalPanelSessionTab): void {
    if (tab.readyTimer) {
      clearTimeout(tab.readyTimer);
      tab.readyTimer = null;
    }
    tab.awaitFirstOutput = false;
  }
  return {
    stop,
    markReady(tab: TerminalPanelSessionTab): void {
      stop(tab);
      if (tab.status !== "connecting") {
        return;
      }
      tab.status = "live";
      options.onReady(tab);
    },
    arm(tab: TerminalPanelSessionTab): void {
      if (tab.readyTimer || tab.status !== "connecting" || !tab.awaitFirstOutput) {
        return;
      }
      tab.readyTimer = setTimeout(
        () => {
          tab.readyTimer = null;
          if (!options.isCurrent(tab) || tab.status !== "connecting" || !tab.awaitFirstOutput) {
            return;
          }
          tab.awaitFirstOutput = false;
          options.onTimeout(tab);
        },
        resolveUiTimeoutMs("ui.terminal.first-output", CATALOG_TERMINAL_READY_TIMEOUT_MS),
      );
    },
  };
}

type TerminalSink = Parameters<TerminalConnection["open"]>[1];

export function captureTerminalDeliveryError(
  host: TerminalPanelSessionHost,
  state: TerminalPanelSessionState,
  client: TerminalGatewayClient | null,
  tab: TerminalPanelSessionTab,
  setError: (text: string) => void,
): () => void {
  const recoveryScope = client?.recoveryScope;
  return () => {
    if (
      host.isConnected &&
      host.inputs.client === client &&
      client?.recoveryScope === recoveryScope &&
      !client?.offlineRecoveryRetired &&
      state.tabs.includes(tab)
    ) {
      setError(t("terminal.deliveryFailed"));
    }
  };
}

export function adoptTerminalPanelSession(params: {
  tab: TerminalPanelSessionTab;
  result: TerminalOpenResult;
  agentOwned: boolean;
  connection: TerminalConnection | null;
  readiness: ReturnType<typeof createTerminalTabReadiness>;
  onDeliveryError: () => void;
}): void {
  const { tab, result } = params;
  delete tab.cancelPendingIntent;
  tab.gatewaySessionId = result.sessionId;
  tab.shellName = result.title ?? shellBasename(result.shell);
  tab.shell = result.shell;
  tab.agentId = result.agentId;
  tab.cwd = result.cwd;
  tab.agentOwned =
    result.owner !== undefined ? result.owner.startsWith("agent:") : params.agentOwned;
  const pendingInput = tab.pendingInput.drain();
  if (tab.status !== "exited") {
    const { cols, rows } = tab.controller.terminal;
    void params.connection
      ?.resize(result.sessionId, cols || 80, rows || 24)
      .catch(params.onDeliveryError);
    for (const data of pendingInput) {
      void params.connection?.input(result.sessionId, data).catch(params.onDeliveryError);
    }
  }
  if (tab.status === "connecting") {
    if (tab.awaitFirstOutput) {
      params.readiness.arm(tab);
    } else {
      params.readiness.markReady(tab);
    }
  }
}

export async function bootTerminalPanelSession(params: {
  panel: Pick<
    TerminalPanelSessionHost,
    "inputs" | "updateComplete" | "terminalFontFamily" | "findTerminalPanelViewport"
  >;
  connection: TerminalConnection;
  sequence: number;
  awaitFirstOutput: boolean;
  isCurrent: () => boolean;
  shouldFocusOnOpen?: () => boolean;
  onReady: (tab: TerminalPanelSessionTab) => void;
  onExit: (tab: TerminalPanelSessionTab, info: Parameters<TerminalSink["onExit"]>[0]) => void;
  captureDeliveryError: (tab: TerminalPanelSessionTab) => (error: unknown) => void;
}) {
  const { panel, connection } = params;
  const host = document.createElement("div");
  host.className = "tp-host";
  await panel.updateComplete;
  if (!params.isCurrent()) {
    throw new Error("terminal operation cancelled");
  }
  const viewport = panel.findTerminalPanelViewport();
  if (!viewport) {
    throw new Error("terminal viewport unavailable");
  }
  viewport.append(host);
  const tabReference: { current?: TerminalPanelSessionTab } = {};
  const startupInput = createTerminalStartupInput(
    connection,
    () =>
      tabReference.current?.status === "exited"
        ? undefined
        : tabReference.current?.gatewaySessionId,
    () => (tabReference.current ? params.captureDeliveryError(tabReference.current) : () => {}),
    () =>
      panel.inputs.gatewayConnected &&
      panel.inputs.available &&
      !tabReference.current?.controller.readOnly,
  );
  const { createTerminalDefaultColorQueryResponder } =
    await import("@openclaw/libterminal/browser");
  const defaultColorQueries = createTerminalDefaultColorQueryResponder({
    getColors: terminalDynamicColors,
    reply: (data) => startupInput.onData(TERMINAL_OUTPUT_ENCODER.encode(data)),
  });
  const createController = (parent: HTMLElement, controllerOptions?: { readOnly?: boolean }) =>
    createIsolatedGhosttyTerminal(
      {
        parent,
        readOnly: controllerOptions?.readOnly ?? false,
        terminalOptions: {
          fontSize: 11,
          fontFamily: panel.terminalFontFamily,
          cursorBlink: true,
          theme: terminalTheme(panel.inputs.themeMode),
          scrollback: 5000,
        },
        onData: startupInput.onData,
        onResize: startupInput.onResize,
      },
      params.shouldFocusOnOpen &&
        (() => params.isCurrent() && params.shouldFocusOnOpen?.() !== false),
    );
  let controller: GhosttyTerminalController;
  try {
    controller = await createController(host);
  } catch (error) {
    host.remove();
    throw error;
  }
  if (!params.isCurrent()) {
    disposeTerminalController(controller, host);
    throw new Error("terminal operation cancelled");
  }
  const tab: TerminalPanelSessionTab = {
    id: `tab-${params.sequence}`,
    sequence: params.sequence,
    gatewaySessionId: "",
    pendingInput: startupInput.buffer,
    defaultColorQueries,
    shellName: null,
    shell: "",
    agentId: null,
    cwd: null,
    agentOwned: false,
    controller,
    host,
    status: "connecting",
    awaitFirstOutput: params.awaitFirstOutput,
    readyTimer: null,
  };
  tabReference.current = tab;
  const sink: TerminalSink = {
    onData: (data: string) => {
      if (!tab.cancelled) {
        tab.defaultColorQueries.observe(data);
        tab.controller.write(TERMINAL_OUTPUT_ENCODER.encode(data));
        if (data.length > 0) {
          params.onReady(tab);
        }
      }
    },
    onReplay: ({ data, newlyObservedFrom, mode, signal }) => {
      if (tab.cancelled || signal.aborted) {
        return undefined;
      }
      tab.defaultColorQueries.primeFromReplay(data.slice(0, newlyObservedFrom));
      tab.defaultColorQueries.observe(data.slice(newlyObservedFrom));
      if (mode === "resume") {
        const suffix = data.slice(newlyObservedFrom);
        if (suffix) {
          tab.controller.write(TERMINAL_OUTPUT_ENCODER.encode(suffix));
          params.onReady(tab);
        }
        return undefined;
      }
      if (mode === "recovery") {
        return replaceTerminalController(tab, createController, data, signal).then((replaced) => {
          if (replaced && !tab.cancelled && !signal.aborted) {
            updateTerminalFont(tab.controller, panel.terminalFontFamily);
            if (data) {
              params.onReady(tab);
            }
          }
        });
      }
      if (data) {
        tab.controller.write(TERMINAL_OUTPUT_ENCODER.encode(data));
        params.onReady(tab);
      }
      return undefined;
    },
    onExit: (info) => params.onExit(tab, info),
  };
  return {
    tab,
    connection,
    cols: controller.terminal.cols || 80,
    rows: controller.terminal.rows || 24,
    sink,
  };
}

type TerminalSessionBootContext = {
  host: TerminalPanelSessionHost;
  state: TerminalPanelSessionState;
  captureTerminalOperation: (cancelIntent?: () => void) => TerminalOperation | null;
  isTerminalOperationCurrent: (
    operation: TerminalOperation,
    restore?: TerminalRestoreBatch,
    tab?: TerminalPanelSessionTab,
  ) => boolean;
  updateState: (next: Partial<TerminalPanelSessionState>) => void;
  bootTab: (
    operation: TerminalOperation,
    options?: {
      awaitFirstOutput?: boolean;
      restore?: { batch: TerminalRestoreBatch; sessionId: string };
    },
  ) => ReturnType<typeof bootTerminalPanelSession>;
  adoptSession: (
    tab: TerminalPanelSessionTab,
    result: TerminalOpenResult,
    agentOwned?: boolean,
  ) => void;
  discardCancelledTab: (tab: TerminalPanelSessionTab) => void;
  removeTab: (tab: TerminalPanelSessionTab) => void;
  setError: (text: string | null, retryAction?: TerminalPanelError["retryAction"]) => void;
  replaceConnection: (connection: TerminalConnection) => void;
  markExited: (tab: TerminalPanelSessionTab, sessionId: string) => void;
};

export function createTerminalSessionBootOperations(context: TerminalSessionBootContext) {
  const {
    host,
    state,
    captureTerminalOperation,
    isTerminalOperationCurrent,
    updateState,
    bootTab,
    adoptSession,
    discardCancelledTab,
    removeTab,
    setError,
    replaceConnection,
    markExited,
  } = context;
  async function openSessionNow(
    catalog: CatalogSessionKey | undefined,
    agentId: string | null,
    cancelIntent: () => void,
  ): Promise<boolean> {
    const operation = captureTerminalOperation(cancelIntent);
    if (!operation) {
      return false;
    }
    updateState({ booting: true, error: null });
    const action: TerminalPanelOpenAction = catalog
      ? { kind: "catalog", agentId, catalog }
      : { kind: "open", agentId };
    const ownerSessionKey = resolveTerminalPanelOwnerSessionKey(host.inputs.sessionKey, catalog);
    let createdTab: TerminalPanelSessionTab | undefined;
    try {
      const boot = await bootTab(operation, { awaitFirstOutput: Boolean(catalog) });
      createdTab = boot.tab;
      boot.tab.pendingOpen = action;
      const result = await boot.connection.open(
        {
          agentId: agentId ?? undefined,
          ...(ownerSessionKey ? { sessionKey: ownerSessionKey } : {}),
          cols: boot.cols,
          rows: boot.rows,
          ...(catalog ? { catalog } : {}),
        },
        boot.sink,
      );
      if (!isTerminalOperationCurrent(operation) || boot.tab.cancelled) {
        const cancelledByUser = boot.tab.cancelled === "close";
        void boot.connection.close(result.sessionId);
        discardCancelledTab(boot.tab);
        return cancelledByUser;
      }
      adoptSession(boot.tab, result, ownerSessionKey !== undefined);
      if (!host.findTerminalPanelViewport()?.hasAttribute("inert")) {
        boot.tab.controller.terminal.focus();
      }
      return true;
    } catch (error) {
      if (createdTab && !createdTab.gatewaySessionId && state.tabs.includes(createdTab)) {
        removeTab(createdTab);
      }
      if (!isTerminalOperationCurrent(operation)) {
        return false;
      }
      if (createdTab?.cancelled !== "close") {
        setError(
          terminalOpenErrorText(error),
          error instanceof TerminalOpenTimeoutError ||
            error instanceof TerminalOpenUnusableSessionError
            ? action
            : undefined,
        );
      }
      return true;
    } finally {
      if (isTerminalOperationCurrent(operation)) {
        updateState({ booting: false });
      }
    }
  }

  async function attachSession(
    sessionId: string,
    operation: TerminalOperation,
    agentOwned = false,
    restore?: TerminalRestoreBatch,
    stagedInput?: TerminalStagedInput,
  ): Promise<boolean> {
    let createdTab: TerminalPanelSessionTab | undefined;
    let createdConnection: TerminalConnection | undefined;
    const prepared = host.inputs.page
      ? takePreparedCatalogTerminal(sessionId, operation.client)
      : null;
    try {
      if (prepared) {
        replaceConnection(prepared.connection);
      }
      const boot = await bootTab(operation, {
        awaitFirstOutput: prepared !== null,
        restore: restore && { batch: restore, sessionId },
      });
      createdTab = boot.tab;
      boot.tab.stagedInput = stagedInput;
      createdConnection = boot.connection;
      if (prepared) {
        prepared.bind(boot.sink);
      }
      const result = prepared?.result ?? (await boot.connection.attach(sessionId, boot.sink));
      if (!isTerminalOperationCurrent(operation, restore) || boot.tab.cancelled) {
        if (boot.tab.cancelled === "close") {
          void boot.connection.close(result.sessionId);
        }
        discardCancelledTab(boot.tab);
        return false;
      }
      adoptSession(boot.tab, result, agentOwned);
      return true;
    } catch (error) {
      if (prepared) {
        void prepared.connection.close(prepared.result.sessionId);
      }
      if (!isTerminalOperationCurrent(operation, restore, createdTab)) {
        return false;
      }
      const sessions =
        restore && createdConnection ? await createdConnection.list().catch(() => null) : null;
      if (!isTerminalOperationCurrent(operation, restore, createdTab)) {
        return false;
      }
      if (createdTab && !createdTab.gatewaySessionId && state.tabs.includes(createdTab)) {
        if (sessions && !sessions.some((session) => session.sessionId === sessionId)) {
          markExited(createdTab, sessionId);
        } else {
          removeTab(createdTab);
        }
      }
      if (!restore) {
        setError(`${t("terminal.attachFailed")}: ${formatUiError(error)}`);
      }
      return false;
    }
  }

  return { openSessionNow, attachSession };
}
