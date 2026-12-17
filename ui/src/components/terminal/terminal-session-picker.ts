import { createMemo, createSignal, isPending, onSettled } from "solid-js";
import { listen } from "../../lib/reactive/listener.ts";
import type { TerminalGatewayClient, TerminalSessionInfo } from "./terminal-connection.ts";
import type {
  TerminalPanelSessionTab,
  TerminalSessionListOptions,
} from "./terminal-panel-session-types.ts";
import {
  observeTerminalRestoreInput,
  type TerminalRestoreInput,
} from "./terminal-restore-input.ts";

export function createTerminalSessionPicker(deps: {
  client: () => TerminalGatewayClient | null;
  available: () => boolean;
  hosted: () => boolean;
  connected: () => boolean;
  initialOpen: () => boolean;
  openingInput: () => TerminalRestoreInput | undefined;
  soleChatShell: () => TerminalPanelSessionTab | undefined;
  standalone: () => boolean;
  presented: () => boolean;
  tabCount: () => number;
  currentSessionIds: () => ReadonlySet<string>;
  list: (options?: TerminalSessionListOptions) => Promise<TerminalSessionInfo[] | null>;
  showError: (error: unknown) => void;
  attach: (sessionId: string, agentOwned: boolean) => Promise<void>;
}) {
  const [open, setOpenState] = createSignal<false | "initial" | "explicit">(false);
  let initialInput: TerminalRestoreInput | undefined;
  function setOpen(next: false | "explicit") {
    initialInput?.stop();
    setOpenState(next);
  }
  let acceptedSessions: TerminalSessionInfo[] = [];
  const [request, setRequest] = createSignal<{
    key: number;
    value: TerminalSessionInfo[] | Promise<TerminalSessionInfo[]>;
  }>({ key: 0, value: acceptedSessions });
  const sessions = createMemo<TerminalSessionInfo[]>(() => request().value);
  const loading = () => isPending(sessions);
  let generation = 0;
  let reading = false;
  let discoveredSessionCount: number | undefined;
  let inlineTrigger: HTMLButtonElement | undefined;
  let hostedTrigger: HTMLButtonElement | undefined;
  const trigger = () => (deps.hosted() ? hostedTrigger : inlineTrigger);
  let menu: HTMLDivElement | undefined;
  let refresh: HTMLButtonElement | undefined;

  async function load(options?: TerminalSessionListOptions) {
    const key = ++generation;
    const client = deps.client();
    if (!client || !deps.available()) {
      reading = false;
      setRequest({ key, value: acceptedSessions });
      return;
    }
    const isCurrent = () => key === generation && client === deps.client() && deps.available();
    reading = true;
    const initialShell = open() === "initial" ? deps.soleChatShell() : undefined;
    let restoreFocus = false;
    const value = (async () => {
      try {
        const result = await deps.list(options);
        if (isCurrent() && result !== null) {
          acceptedSessions = result;
          if (initialShell && open() === "initial") {
            const [only] = result;
            const reveal =
              result.length === 1 &&
              only?.attached &&
              only.sessionId === initialShell.gatewaySessionId &&
              deps.soleChatShell() === initialShell;
            setOpen(reveal ? false : "explicit");
            if (reveal && !initialInput?.interacted) {
              onSettled(() => {
                if (
                  isCurrent() &&
                  !open() &&
                  deps.presented() &&
                  deps.soleChatShell() === initialShell
                ) {
                  initialShell.controller.terminal.focus();
                }
              });
            }
          }
          reconcileVisibility(result);
        }
      } catch (error) {
        if (isCurrent()) {
          if (open()) {
            dismiss(false);
            restoreFocus = true;
          }
          deps.showError(error);
        }
      }
      return acceptedSessions;
    })();
    if (acceptedSessions.length === 0) {
      setRequest({ key, value });
    }
    await value;
    if (key === generation) {
      reading = false;
      setRequest({ key, value: acceptedSessions });
    }
    if (restoreFocus && isCurrent()) {
      onSettled(() => trigger()?.focus());
    }
  }

  function dismiss(restoreFocus: boolean) {
    setOpen(false);
    if (restoreFocus) {
      onSettled(() => trigger()?.focus());
    }
  }

  function hiddenFor(current: readonly TerminalSessionInfo[]) {
    const session = current[0];
    return (
      deps.standalone() &&
      deps.tabCount() <= 1 &&
      current.length === 1 &&
      session !== undefined &&
      deps.currentSessionIds().has(session.sessionId)
    );
  }

  function reconcileVisibility(current = acceptedSessions) {
    if (hiddenFor(current)) {
      dismiss(false);
    }
  }

  function inside(target: EventTarget | null) {
    return target instanceof Node && (target === trigger() || menu?.contains(target));
  }

  onSettled(() => {
    if (deps.initialOpen()) {
      initialInput = deps.openingInput() ?? observeTerminalRestoreInput(document);
      setOpenState("initial");
    } else {
      deps.openingInput()?.stop();
    }
    const stop = listen(
      document,
      "pointerdown",
      (event) => {
        if (
          !deps.hosted() &&
          open() &&
          !event.composedPath().some((node) => node === trigger() || node === menu)
        ) {
          dismiss(false);
        }
      },
      true,
    );
    return () => {
      generation += 1;
      initialInput?.stop();
      stop();
    };
  });

  return {
    get connected() {
      return deps.connected();
    },
    get hosted() {
      return deps.hosted();
    },
    get currentSessionIds() {
      return deps.currentSessionIds();
    },
    open: () => Boolean(open()),
    sessions,
    requestKey: () => request().key,
    hidden: () => {
      loading();
      return hiddenFor(acceptedSessions);
    },
    syncPresentation() {
      const count =
        deps.presented() && (deps.standalone() || open()) ? deps.currentSessionIds().size : 0;
      const changed = count !== discoveredSessionCount;
      discoveredSessionCount = count;
      if (changed && count > 0) {
        void load({ preserveError: true });
      }
      reconcileVisibility();
    },
    triggerRef: (element: HTMLButtonElement) => {
      inlineTrigger = element;
    },
    hostedTriggerRef: (element: HTMLButtonElement) => {
      hostedTrigger = element;
    },
    menuRef: (element: HTMLDivElement) => {
      menu = element;
    },
    refreshRef: (element: HTMLButtonElement) => {
      refresh = element;
    },
    onToggle() {
      if (open()) {
        return dismiss(true);
      }
      setOpen("explicit");
      void load();
      onSettled(() => {
        if (open()) {
          refresh?.focus();
        }
      });
    },
    onDismiss: dismiss,
    onFocusOut(event: FocusEvent) {
      if (deps.hosted()) {
        return;
      }
      if (inside(event.relatedTarget)) {
        return;
      }
      queueMicrotask(() => {
        if (open() && !inside(document.activeElement)) {
          dismiss(false);
        }
      });
    },
    refresh: load,
    onRefresh() {
      setOpen("explicit");
      void load();
    },
    onDiscover() {
      if (!reading && !open()) {
        void load({ preserveError: true });
      }
    },
    onAttach(sessionId: string, owner: TerminalSessionInfo["owner"]) {
      setOpen(false);
      void deps.attach(sessionId, owner?.startsWith("agent:") === true);
    },
    reset() {
      generation += 1;
      reading = false;
      discoveredSessionCount = undefined;
      setOpen(false);
      acceptedSessions = [];
      setRequest({ key: generation, value: acceptedSessions });
    },
  };
}
