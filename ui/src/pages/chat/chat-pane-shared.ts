import {
  isApplePlatform,
  matchesKeyboardShortcut,
  resolveAsciiShortcutKey,
} from "../../../../src/shared/keyboard-shortcuts.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { capturePlacementStartupConnection } from "../../app/session-placement-startup.ts";
import { activeElement } from "../../components/focus-navigation.ts";
import { findMenuSearch, menuOwnsShortcut } from "../../components/menu-shortcuts.ts";
import { hasModalSurface, registryFor } from "../../components/overlay-registry.ts";
import type { BoardProvider } from "../../lib/board/provider.ts";
import type { BoardFace } from "../../lib/board/settings.ts";
import type { BoardSnapshot } from "../../lib/board/types.ts";
import type { ChatAttachment, HumanMention } from "../../lib/chat/chat-types.ts";
import { focusComposerInput } from "../../lib/composer-input.ts";
import { composedAncestors } from "../../lib/navigation-click.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import {
  PANE_SESSION_HANDOFF_TTL_MS,
  paneSessionHandoffs,
  removePaneSessionHandoffs,
  type PaneSessionHandoff,
  type PendingPaneSessionHandoff,
} from "./chat-pane-handoff-lifecycle.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { ChatSplitLayout, SplitPaneSource } from "./split-layout-types.ts";

export type SplitPaneRestore = {
  attachments: ChatAttachment[];
  mentions?: readonly HumanMention[];
  dictate?: boolean;
};
export type PendingSplitPane = {
  id: string;
  hasPane: (paneId: string) => boolean;
  visible: () => boolean;
  activate: () => void;
  selected: () => boolean;
  isOpen: () => boolean;
  open: (draft: string, foreground?: boolean, restore?: SplitPaneRestore) => void;
  close: () => void;
  select: (sessionKey: string) => void;
};
export type SplitPanePage = {
  forget: (paneId: string, sessionKey: string) => void;
  focus: (paneId: string, sessionKey: string) => void;
  context: () => ApplicationContext;
  paneId: string;
  sourceSessionKey: string;
  sessionKey: string;
  next: ChatSplitLayout;
  sources: Map<string, SplitPaneSource>;
  layout: () => ChatSplitLayout | undefined;
  narrow: () => boolean;
  navigable: () => boolean;
  routeSessionKey: () => string;
  persist: (layout: ChatSplitLayout) => void;
  navigate: (sessionKey: string) => void;
  /** `keepStaged` leaves the pane's attachments for a later pane with the same id, until `discard`. */
  close: (
    layout: ChatSplitLayout,
    paneId: string,
    provisional: boolean,
    keepStaged?: boolean,
  ) => void;
  discard: (paneId: string) => void;
};
export type PaneSessionChangeOptions = {
  replace?: boolean;
  splitRight?: (page: SplitPanePage) => boolean;
  /** Take over this pane instead of opening one beside it. */
  takeOver?: (page: SplitPanePage) => boolean;
};
const PANE_SESSION_HANDOFF_LIMIT = 4;

function paneHandoffs(
  context: ApplicationContext,
  paneId: string,
  create: boolean,
): PendingPaneSessionHandoff[] | undefined {
  let byPane = paneSessionHandoffs.get(context);
  if (!byPane && create) {
    byPane = new Map();
    paneSessionHandoffs.set(context, byPane);
  }
  let pending = byPane?.get(paneId);
  if (!pending && create) {
    pending = [];
    byPane?.set(paneId, pending);
  }
  if (pending) {
    const now = Date.now();
    removePaneSessionHandoffs(pending, (handoff) => handoff.expiresAt <= now);
  }
  return pending;
}

export function preparePaneSessionHandoff(
  context: ApplicationContext,
  paneId: string,
  sessionKey: string,
  handoff: PaneSessionHandoff,
): void {
  const pending = paneHandoffs(context, paneId, true)!;
  removePaneSessionHandoffs(pending, (candidate) =>
    areUiSessionKeysEquivalent(candidate.sessionKey, sessionKey),
  );
  const owner = context.gateway.snapshot.client;
  const sameConnection = capturePlacementStartupConnection(context.gateway, {
    gatewayUrl: context.gateway.connection.gatewayUrl,
    recoveryScope: owner?.recoveryScope || undefined,
  });
  const stored = {
    sessionKey,
    value: { ...handoff },
    isCurrent: () => context.gateway.snapshot.client === owner && sameConnection(),
    expiresAt: Date.now() + PANE_SESSION_HANDOFF_TTL_MS,
  };
  pending.push(stored);
  globalThis.setTimeout(() => {
    paneHandoffs(context, paneId, false);
  }, PANE_SESSION_HANDOFF_TTL_MS);
  while (pending.length > PANE_SESSION_HANDOFF_LIMIT) {
    pending.shift();
  }
}

export function consumePaneSessionHandoff(
  context: ApplicationContext,
  paneId: string,
  sessionKey: string,
): PaneSessionHandoff | null {
  const pending = paneHandoffs(context, paneId, false);
  const index = pending?.findIndex(
    (candidate) =>
      candidate.isCurrent() && areUiSessionKeysEquivalent(candidate.sessionKey, sessionKey),
  );
  if (!pending || index === undefined || index < 0) {
    return null;
  }
  return pending.splice(index, 1)[0]!.value;
}

export function clearPaneSessionHandoff(
  context: ApplicationContext,
  paneId: string,
  sessionKey: string,
): void {
  removePaneSessionHandoffs(paneHandoffs(context, paneId, false), (handoff) =>
    areUiSessionKeysEquivalent(handoff.sessionKey, sessionKey),
  );
}

export function clearPaneSessionHandoffs(context: ApplicationContext, paneId: string): void {
  const byPane = paneSessionHandoffs.get(context);
  if (!byPane?.delete(paneId)) {
    return;
  }
  if (byPane.size === 0) {
    paneSessionHandoffs.delete(context);
  }
}

export type ResolvedBoardView = {
  provider: BoardProvider;
  snapshot: BoardSnapshot;
  available: boolean;
  hasBoard: boolean;
  face: BoardFace;
  activeTabId: string;
};

export const CHAT_HISTORY_FIRST_EDGE_PX = 1200;
export const CHAT_HISTORY_PREFETCH_SCREENS = 6;
export const CHAT_HISTORY_INTENT_IDLE_MS = 200;

export type ChatPaneConnectionScope = {
  context: ApplicationContext;
  state: ChatPageHost;
  client: GatewayBrowserClient;
  generation: number;
  headerOutcomeOwner: string;
  sessions: ApplicationContext["sessions"];
};
const CHAT_PRINTABLE_KEY_TARGET_SELECTOR =
  "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='combobox'], [role='listbox'], [role='textbox'], [data-chat-autotype-exempt]";
const CHAT_SPACE_KEY_TARGET_SELECTOR =
  "a[href], button, summary, [role='button'], [role='checkbox'], [role='link'], [role='listbox'], [role='menu'], [role='menuitem'], [role='menuitemcheckbox'], [role='menuitemradio'], [role='option'], [role='radio'], [role='switch'], [role='tab'], .chat-thread";
const CHAT_DROPDOWN_KEYS = new Set([
  " ",
  "Enter",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "Escape",
]);

function questionOwnsNumericShortcut(target: HTMLElement, key: string): boolean {
  return (
    /^[1-9]$/u.test(key) &&
    target.matches(
      `[data-chat-autotype-shortcuts="active"]:has([data-shortcut="${key}"]:not(:disabled))`,
    )
  );
}

export function chatEditorHasFocus(root: HTMLElement): boolean {
  return composedAncestors(activeElement(root)).some(
    (node) => node instanceof HTMLElement && node.matches(CHAT_PRINTABLE_KEY_TARGET_SELECTOR),
  );
}

function keyboardEventPathHasInteractiveTarget(event: KeyboardEvent): boolean {
  return event
    .composedPath()
    .some(
      (target) =>
        target instanceof HTMLElement &&
        (target.matches("dialog[open], [aria-modal='true']") ||
          target.matches(CHAT_PRINTABLE_KEY_TARGET_SELECTOR) ||
          menuOwnsShortcut(target, event.key) ||
          (!(event.target instanceof HTMLAnchorElement) &&
            questionOwnsNumericShortcut(target, event.key)) ||
          (event.key === " " && target.matches(CHAT_SPACE_KEY_TARGET_SELECTOR))),
    );
}

function openDropdownOwnsKey(root: HTMLElement, key: string): boolean {
  const surface = root.closest("openclaw-app, openclaw-app-shell") ?? root;
  return [...registryFor(root.ownerDocument).members.keys()].some(
    (overlay) =>
      surface.contains(overlay.surface) &&
      overlay.open &&
      overlay.surface.matches('[role="menu"][popover]') &&
      !overlay.surface.closest("[inert]") &&
      (CHAT_DROPDOWN_KEYS.has(key) ||
        menuOwnsShortcut(overlay.surface, key) ||
        (key.length === 1 && Boolean(findMenuSearch(overlay.surface)))),
  );
}

export function stopChatRunFromEscape(
  root: HTMLElement,
  event: KeyboardEvent,
  stopRun: (() => boolean) | null,
): void {
  const doc = root.ownerDocument;
  const target = event.target;
  if (
    event.key !== "Escape" ||
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey ||
    !(target === doc.body || (target instanceof Node && root.contains(target))) ||
    openDropdownOwnsKey(root, event.key) ||
    registryFor(doc).stack.length > 0 ||
    keyboardEventPathHasInteractiveTarget(event) ||
    root.closest("[inert]") ||
    hasModalSurface(doc)
  ) {
    return;
  }
  if (stopRun?.()) {
    event.preventDefault();
  }
}

export function focusChatComposerFromKeydown(
  root: HTMLElement,
  event: KeyboardEvent,
  composer: HTMLTextAreaElement | null,
  options: { allowPaste?: boolean } = {},
): void {
  const nativePaste =
    options.allowPaste === true &&
    matchesKeyboardShortcut(
      { modifiers: event.shiftKey ? ["mod", "shift"] : ["mod"], key: "v", platformSpecific: true },
      event,
      isApplePlatform(),
      resolveAsciiShortcutKey(event),
    );
  if (
    event.defaultPrevented ||
    event.isComposing ||
    (!nativePaste && (event.metaKey || event.ctrlKey || event.altKey || event.key.length !== 1)) ||
    openDropdownOwnsKey(root, event.key) ||
    keyboardEventPathHasInteractiveTarget(event) ||
    root.closest("[inert]") ||
    hasModalSurface(root.ownerDocument)
  ) {
    return;
  }
  if (!composer || composer.disabled || composer.readOnly) {
    return;
  }
  focusComposerInput(composer, { preventScroll: true });
  event.stopImmediatePropagation();
}
