import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { readDeletedSessionStartup } from "../../app/deleted-session-startup.ts";
import { hasModalSurface } from "../../components/overlay-registry.ts";
import {
  focusComposerInput,
  readComposerEditor,
  selectComposerInput,
} from "../../lib/composer-input.ts";
import { listen } from "../../lib/reactive/listener.ts";
import {
  SESSION_NAVIGATION_INTENT_EVENT,
  type SessionNavigationIntent,
} from "../../lib/sessions/navigation-handoff.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
} from "../../lib/sessions/session-key.ts";
import { chatPanesWithin } from "./chat-pane-elements.ts";
import type { ChatPaneElement } from "./chat-pane-elements.ts";
import {
  clearPaneSessionHandoff,
  clearPaneSessionHandoffs,
  focusChatComposerFromKeydown,
} from "./chat-pane-shared.ts";
import type { ChatSplitLayout, ChatSplitPane } from "./split-layout-types.ts";
import { findPane, visiblePanesOf } from "./split-layout.ts";

export const QUEUED_EDIT_RETENTION_CHANGE_EVENT = "openclaw:queued-edit-retention-change";

const RETAINED_SESSIONS_PER_PANE = 3;
const SESSION_NAVIGATION_PREVIEW_TIMEOUT_MS = 5_000;
// Longest the current pane stays up while the target's stored snapshot is read.
const SESSION_SNAPSHOT_HOLD_MS = 150;
const SWITCH_HOLD_TIMEOUT_MS = 1_000;

type RetentionBindings = {
  context: () => ApplicationContext | undefined;
  presented: () => boolean;
  routeHref: () => string;
  layout: () => ChatSplitLayout;
  narrow: () => boolean;
  selectReplacement: (paneId: string, sourceSessionKey: string, sessionKey: string) => void;
  adoptNavigation: (paneId: string, sessionKey: string, agentId?: string) => void;
  warmSnapshot: (sessionKey: string, agentId?: string) => Promise<unknown> | undefined;
};

export class ChatPageRetainedSessions {
  private render?: () => void;
  private readonly sessionsByPane = new Map<string, Map<string, number>>();
  private readonly unbound = new Set<string>();
  private pendingAtFocus = new WeakSet<AbortController>();
  private preview: (SessionNavigationIntent & { href: string; paneId: string }) | null = null;
  private previewFrame: number | undefined;
  private previewTimer: number | undefined;
  private snapshotHold: number | undefined;
  private finishTyping?: () => (() => void) | undefined;
  private switchHold?: {
    paneId: string;
    sessionKey: string;
    source: ChatPaneElement;
    stop: () => void;
  };
  private stopEvents: (() => void)[] = [];

  constructor(
    private readonly host: HTMLElement,
    private readonly bindings: RetentionBindings,
  ) {}

  subscribe(listener: () => void): () => void {
    this.render = listener;
    return () => {
      this.render = undefined;
    };
  }

  get unboundPaneIds(): ReadonlySet<string> {
    return this.unbound;
  }

  restore(panes: readonly ChatSplitPane[]): void {
    this.unbound.clear();
    this.pendingAtFocus = new WeakSet();
    for (const pane of panes) {
      if (isUiGlobalSessionKey(pane.sessionKey)) {
        this.unbound.add(pane.id);
      }
    }
    if (this.unbound.has(this.bindings.layout().activePaneId)) {
      this.capturePendingNavigation();
    }
  }

  bindPane(paneId: string): void {
    this.unbound.delete(paneId);
  }

  capturePendingNavigation(): void {
    const context = this.bindings.context();
    if (!context) {
      return;
    }
    const { matches, pendingMatches } = context.router.getState();
    this.pendingAtFocus = new WeakSet(
      [...matches, ...pendingMatches]
        .filter((match) => match.isFetching || match.status === "pending")
        .map((match) => match.abortController),
    );
  }

  wasPendingAtFocus(): boolean {
    return (
      this.bindings
        .context()
        ?.router.getState()
        .matches.some((match) => this.pendingAtFocus.has(match.abortController)) === true
    );
  }

  connect(): void {
    this.stopEvents = [
      listen(this.host, QUEUED_EDIT_RETENTION_CHANGE_EVENT, this.refreshRetention),
      listen(window, "popstate", () => this.suspend()),
      listen(window, SESSION_NAVIGATION_INTENT_EVENT, this.handleNavigationIntent),
    ];
  }

  disconnect(): void {
    this.sessionsByPane.clear();
    this.unbound.clear();
    this.pendingAtFocus = new WeakSet();
    this.stopEvents.splice(0).forEach((stop) => stop());
    this.suspend();
  }

  private publish(): void {
    this.render?.();
  }

  private readonly refreshRetention = () => this.publish();

  suspend(): void {
    this.releaseSwitch();
    this.cancelPreview();
  }

  settleRoute(): void {
    if (this.preview) {
      const apply = this.finishTyping?.();
      this.finishTyping = undefined;
      this.cancelPreview();
      apply?.();
    }
  }

  private captureTyping(paneId: string, key: string) {
    const pane = this.findPane(paneId, key);
    const input = pane?.composerElement;
    if (!pane || !input) {
      return undefined;
    }
    const ownsInput = () => {
      const context = this.bindings.context();
      return (
        this.bindings.presented() &&
        this.bindings.layout().activePaneId === paneId &&
        (!context || chatInputOwnerForContext(context).current === "page") &&
        pane.composerElement === input &&
        input.isConnected &&
        !input.disabled &&
        !input.readOnly
      );
    };
    let field: HTMLTextAreaElement | undefined;
    let edited = false;
    const { value, selectionStart: start, selectionEnd: end } = input;
    const stop = listen(
      document,
      "keydown",
      (event) => {
        if (event.key.length !== 1 || !ownsInput()) {
          return;
        }
        if (!field) {
          field = document.createElement("textarea");
          field.tabIndex = -1;
          field.ariaLabel = input.ariaLabel ?? input.placeholder;
          field.style.cssText = "position:fixed;opacity:0;pointer-events:none";
          if (input.maxLength >= 0) {
            field.maxLength = Math.max(0, input.maxLength - value.length + end - start);
          }
          this.host.append(field);
          listen(
            field,
            "input",
            () => {
              edited = true;
            },
            { once: true },
          );
        }
        focusChatComposerFromKeydown(this.host, event, field);
      },
      true,
    );
    return () => {
      stop();
      const draft = field;
      if (!draft) {
        return undefined;
      }
      const focused = document.activeElement === draft;
      draft.remove();
      return () => {
        if (
          !edited ||
          this.preview ||
          !ownsInput() ||
          !pane.presented ||
          (pane.routeFace ?? "chat") !== "chat" ||
          input.value !== value ||
          this.findPane(paneId, key) !== pane
        ) {
          return;
        }
        const editor = readComposerEditor(input);
        if (editor) {
          editor.replace(draft.value, start, end);
        } else {
          input.setRangeText(draft.value, start, end, "end");
          input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
        }
        if (focused && document.activeElement === document.body && !hasModalSurface(document)) {
          focusComposerInput(input, { preventScroll: true });
          selectComposerInput(
            input,
            start + draft.selectionStart,
            start + draft.selectionEnd,
            draft.selectionDirection,
          );
        }
      };
    };
  }

  retain(panes: readonly ChatSplitPane[]): ReadonlyMap<string, readonly (string | undefined)[]> {
    for (const paneId of this.unbound) {
      if (!panes.some((pane) => pane.id === paneId && isUiGlobalSessionKey(pane.sessionKey))) {
        this.unbound.delete(paneId);
      }
    }
    const bound = panes.filter((pane) => !this.unbound.has(pane.id));
    const paneIds = new Set(bound.map((pane) => pane.id));
    for (const paneId of this.sessionsByPane.keys()) {
      if (!paneIds.has(paneId)) {
        this.sessionsByPane.delete(paneId);
      }
    }
    return new Map(bound.map((pane) => [pane.id, this.retainPane(pane)]));
  }

  retainProvisional(
    panes: readonly ChatSplitPane[],
  ): ReadonlyMap<string, readonly (string | undefined)[]> {
    return new Map(
      panes.map((pane) => {
        const slots: (string | undefined)[] = Array.from(
          { length: RETAINED_SESSIONS_PER_PANE },
          () => undefined,
        );
        for (const [key, slot] of this.sessionsByPane.get(pane.id) ?? []) {
          slots[slot] = key;
        }
        if (!slots.some((key) => key && areUiSessionKeysEquivalent(key, pane.sessionKey))) {
          const emptySlot = slots.indexOf(undefined);
          slots[emptySlot < 0 ? slots.length : emptySlot] = pane.sessionKey;
        }
        return [pane.id, slots];
      }),
    );
  }

  private retainPane(pane: ChatSplitPane): (string | undefined)[] {
    let retained = this.sessionsByPane.get(pane.id);
    if (!retained) {
      retained = new Map();
      this.sessionsByPane.set(pane.id, retained);
    }
    const slots: (string | undefined)[] = Array.from(
      { length: RETAINED_SESSIONS_PER_PANE },
      () => undefined,
    );
    for (const [key, slot] of retained) {
      slots[slot] = key;
    }
    const retainedKey =
      [...retained.keys()].find(
        (key) => key === pane.sessionKey || areUiSessionKeysEquivalent(key, pane.sessionKey),
      ) ?? pane.sessionKey;
    let slot = retained.get(retainedKey);
    if (slot === undefined) {
      slot = slots.indexOf(undefined);
      if (slot < 0) {
        const candidate = [...retained].find(([key]) => !this.mustRetain(pane.id, key));
        if (candidate) {
          const [evictedKey, evictedSlot] = candidate;
          this.findPane(pane.id, evictedKey)?.prepareForEviction?.();
          retained.delete(evictedKey);
          slot = evictedSlot;
        } else {
          slot = slots.length;
        }
      }
      slots[slot] = retainedKey;
    }
    retained.delete(retainedKey);
    retained.set(retainedKey, slot);
    for (const [key, retainedSlot] of retained) {
      if (retained.size <= RETAINED_SESSIONS_PER_PANE) {
        break;
      }
      if (key === retainedKey || this.mustRetain(pane.id, key)) {
        continue;
      }
      this.findPane(pane.id, key)?.prepareForEviction?.();
      retained.delete(key);
      slots[retainedSlot] = undefined;
    }
    while (slots.length > RETAINED_SESSIONS_PER_PANE && slots.at(-1) === undefined) {
      slots.pop();
    }
    return slots;
  }

  discardPane(paneId: string): void {
    for (const pane of chatPanesWithin(this.host)) {
      if (pane.paneId === paneId) {
        pane.discardStagedAttachments?.();
      }
    }
    const context = this.bindings.context();
    context?.chatAttachmentHandoff.clearPane(paneId);
    this.unbound.delete(paneId);
    if (context) {
      clearPaneSessionHandoffs(context, paneId);
    }
    this.sessionsByPane.delete(paneId);
  }

  readonly removeSession = (
    paneId: string,
    sessionKey: string,
    replacementSessionKey: string,
    preserveDraft = false,
  ): void => {
    const context = this.bindings.context();
    if (context && readDeletedSessionStartup(context, sessionKey)) {
      this.publish();
      return;
    }
    const deletedPane = this.findPane(paneId, sessionKey);
    if (!preserveDraft) {
      deletedPane?.discardStagedAttachments?.();
    }
    const retained = this.sessionsByPane.get(paneId);
    const retainedKey =
      retained && [...retained.keys()].find((key) => areUiSessionKeysEquivalent(key, sessionKey));
    if (retainedKey !== undefined) {
      retained?.delete(retainedKey);
    }
    if (context && !preserveDraft) {
      clearPaneSessionHandoff(context, paneId, sessionKey);
    }
    if (
      this.preview?.paneId === paneId &&
      areUiSessionKeysEquivalent(this.preview.sessionKey, sessionKey)
    ) {
      this.cancelPreview();
    }
    const selectedSessionKey = findPane(this.bindings.layout(), paneId)?.pane.sessionKey;
    if (selectedSessionKey && areUiSessionKeysEquivalent(selectedSessionKey, sessionKey)) {
      this.bindings.selectReplacement(paneId, sessionKey, replacementSessionKey);
    } else {
      this.publish();
    }
  };

  findPane(paneId: string, sessionKey: string): ChatPaneElement | undefined {
    return chatPanesWithin(this.host).find(
      (pane) =>
        pane.paneId === paneId && areUiSessionKeysEquivalent(pane.sessionKey ?? "", sessionKey),
    );
  }

  private readonly handleNavigationIntent = (event: Event) => {
    if (!(event instanceof CustomEvent)) {
      return;
    }
    this.cancelPreview();
    if (!this.bindings.presented()) {
      return;
    }
    const intent = event.detail as SessionNavigationIntent;
    const layout = this.bindings.layout();
    const activePane = findPane(layout, layout.activePaneId)?.pane;
    if (
      window.location.href !== this.bindings.routeHref() &&
      (!activePane || !this.unbound.has(activePane.id))
    ) {
      this.releaseSwitch(intent.sessionKey);
      return;
    }
    if (
      activePane &&
      this.unbound.has(activePane.id) &&
      (!isUiGlobalSessionKey(intent.sessionKey) || intent.agentId)
    ) {
      this.releaseSwitch();
      event.preventDefault();
      if (intent.commit() && this.bindings.presented() && this.bindings.layout() === layout) {
        this.bindings.adoptNavigation(activePane.id, intent.sessionKey, intent.agentId);
      }
      return;
    }
    if (!activePane || areUiSessionKeysEquivalent(activePane.sessionKey, intent.sessionKey)) {
      this.releaseSwitch(intent.sessionKey);
      return;
    }
    const retainedKey = [...(this.sessionsByPane.get(activePane.id)?.keys() ?? [])].find((key) =>
      areUiSessionKeysEquivalent(key, intent.sessionKey),
    );
    const retainedPane = retainedKey && this.findPane(activePane.id, retainedKey);
    if (
      !retainedKey ||
      !retainedPane ||
      (retainedPane.routeFace ?? "chat") !== intent.face ||
      (retainedPane.hasChatThread && !retainedPane.switchFrameSettled)
    ) {
      const source =
        this.switchHold?.paneId === activePane.id
          ? this.switchHold.source
          : this.findPane(activePane.id, activePane.sessionKey);
      if (intent.face !== "chat" || !source?.hasChatThread) {
        this.releaseSwitch();
      } else {
        this.holdSwitch(source, activePane, intent.sessionKey);
      }
      // A new pane paints its stored snapshot in its mount frame only if the read finished first.
      const warming =
        intent.face === "chat" && !retainedKey
          ? this.bindings.warmSnapshot(intent.sessionKey, intent.agentId)
          : undefined;
      if (warming) {
        event.preventDefault();
        const href = window.location.href;
        const release = () => {
          if (this.snapshotHold !== hold) {
            return;
          }
          window.clearTimeout(hold);
          this.snapshotHold = undefined;
          if (this.host.isConnected && window.location.href === href) {
            intent.commit();
          }
        };
        const hold = window.setTimeout(release, SESSION_SNAPSHOT_HOLD_MS);
        this.snapshotHold = hold;
        void warming.finally(release);
      }
      return;
    }
    this.releaseSwitch();
    this.present(activePane.id, retainedKey, true);
    const preview = {
      ...intent,
      href: window.location.href,
      paneId: activePane.id,
      sessionKey: retainedKey,
    };
    this.preview = preview;
    if (preview.face === "chat") {
      this.finishTyping = this.captureTyping(activePane.id, retainedKey);
    }
    this.previewFrame = requestAnimationFrame(() => {
      if (this.preview !== preview) {
        return;
      }
      this.previewFrame = requestAnimationFrame(() => {
        this.previewFrame = undefined;
        if (
          this.preview === preview &&
          (!this.host.isConnected || window.location.href !== preview.href || !preview.commit())
        ) {
          this.cancelPreview();
        }
      });
    });
    this.previewTimer = window.setTimeout(
      this.cancelPreview,
      SESSION_NAVIGATION_PREVIEW_TIMEOUT_MS,
    );
    event.preventDefault();
  };

  private present(paneId: string, sessionKey: string, preview = false): void {
    const visible = visiblePanesOf(this.bindings.layout(), this.bindings.narrow()).some(
      (pane) => pane.id === paneId,
    );
    const hold = this.switchHold?.paneId === paneId ? this.switchHold : undefined;
    const outgoing =
      hold && !areUiSessionKeysEquivalent(hold.source.sessionKey ?? "", sessionKey)
        ? hold.source
        : undefined;
    for (const pane of chatPanesWithin(this.host)) {
      if (pane.paneId !== paneId) {
        continue;
      }
      const selected = areUiSessionKeysEquivalent(pane.sessionKey ?? "", sessionKey);
      const presented = this.bindings.presented() && visible && (selected || pane === outgoing);
      pane.classList.toggle("chat-pane-cache__pane--visible", selected);
      pane.visuallyPresented = presented;
      if (selected && !outgoing) {
        pane.cancelSwitchRevealAnimations?.();
      }
      if (preview) {
        pane.toggleAttribute("inert", true);
        continue;
      }
      const interactive = presented && selected && !outgoing;
      pane.toggleAttribute("inert", !interactive);
      pane.setAttribute("aria-hidden", interactive ? "false" : "true");
      pane.presented = presented;
    }
  }

  private readonly cancelPreview = () => {
    const layout = this.bindings.layout();
    const paneId = this.preview?.paneId ?? layout.activePaneId;
    if (this.previewFrame !== undefined) {
      cancelAnimationFrame(this.previewFrame);
      this.previewFrame = undefined;
    }
    if (this.previewTimer !== undefined) {
      window.clearTimeout(this.previewTimer);
      this.previewTimer = undefined;
    }
    // A newer intent, history step, suspension or disposal retires a held open.
    window.clearTimeout(this.snapshotHold);
    this.snapshotHold = undefined;
    this.preview = null;
    this.finishTyping?.();
    this.finishTyping = undefined;
    const pane = findPane(layout, paneId)?.pane;
    if (pane) {
      this.present(pane.id, pane.sessionKey);
    }
  };

  private mustRetain(paneId: string, key: string): boolean | undefined {
    const pane = this.findPane(paneId, key);
    return pane && (pane === this.switchHold?.source || pane.hasQueuedMessageEdit);
  }

  private releaseSwitch(keepSessionKey?: string): void {
    const hold = this.switchHold;
    if (!hold || (keepSessionKey && areUiSessionKeysEquivalent(hold.sessionKey, keepSessionKey))) {
      return;
    }
    hold.stop();
    this.switchHold = undefined;
    hold.source.removeAttribute("data-switch-outgoing");
    const pane = findPane(this.bindings.layout(), hold.paneId)?.pane;
    if (pane) {
      this.present(pane.id, pane.sessionKey);
    }
    if ((this.sessionsByPane.get(hold.paneId)?.size ?? 0) > RETAINED_SESSIONS_PER_PANE) {
      this.publish();
    }
  }

  private holdSwitch(
    source: ChatPaneElement,
    { id: paneId, sessionKey: fromSessionKey }: ChatSplitPane,
    sessionKey: string,
  ): void {
    if (this.switchHold?.source === source) {
      this.switchHold.stop();
    } else {
      this.releaseSwitch();
    }
    source.setAttribute("data-switch-outgoing", "");
    let frame = 0;
    const timeout = window.setTimeout(() => this.releaseSwitch(), SWITCH_HOLD_TIMEOUT_MS);
    const check = () => {
      const active = findPane(this.bindings.layout(), paneId)?.pane.sessionKey ?? "";
      const target = this.findPane(paneId, sessionKey);
      if (
        !source.isConnected ||
        !this.bindings.presented() ||
        ![sessionKey, fromSessionKey].some((key) => areUiSessionKeysEquivalent(key, active)) ||
        (target?.presented && target.switchFrameSettled)
      ) {
        this.releaseSwitch();
        return;
      }
      this.present(paneId, active);
      frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    const stopKeys = listen(
      window,
      "keydown",
      (event) => {
        if (event.key.length === 1 && this.findPane(paneId, sessionKey)?.presented) {
          this.releaseSwitch();
        }
      },
      true,
    );
    this.switchHold = {
      paneId,
      sessionKey,
      source,
      stop: () => {
        cancelAnimationFrame(frame);
        clearTimeout(timeout);
        stopKeys();
      },
    };
  }
}
