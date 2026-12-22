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
const SWITCH_HOLD_TIMEOUT_MS = 5_000;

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
    release: (revealVisible?: boolean) => void;
    cancelPending: () => void;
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
      listen(window, "popstate", this.handlePopstate),
      listen(window, SESSION_NAVIGATION_INTENT_EVENT, this.handleNavigationIntent),
    ];
  }

  disconnect(): void {
    this.sessionsByPane.clear();
    this.unbound.clear();
    this.pendingAtFocus = new WeakSet();
    this.stopEvents.splice(0).forEach((stop) => stop());
    this.switchHold?.release(false);
    this.cancelPreview();
  }

  private publish(): void {
    this.render?.();
  }

  private readonly refreshRetention = () => this.publish();

  private readonly handlePopstate = () => {
    this.switchHold?.release(false);
    this.cancelPreview();
  };

  suspend(): void {
    this.switchHold?.release(false);
    this.cancelPreview();
  }

  settleRoute(): void {
    if (this.switchHold) {
      const active = findPane(this.bindings.layout(), this.switchHold.paneId)?.pane;
      if (!active || !areUiSessionKeysEquivalent(active.sessionKey, this.switchHold.sessionKey)) {
        this.switchHold.release(false);
      }
    }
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
        const candidate = [...retained].find(
          ([key]) =>
            !this.isSwitchHoldSource(pane.id, key) &&
            !this.findPane(pane.id, key)?.hasQueuedMessageEdit,
        );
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
      if (
        key === retainedKey ||
        this.isSwitchHoldSource(pane.id, key) ||
        this.findPane(pane.id, key)?.hasQueuedMessageEdit
      ) {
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
    if (this.switchHold?.paneId === paneId) {
      this.switchHold.release(false);
    }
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
      this.switchHold?.paneId === paneId &&
      (areUiSessionKeysEquivalent(this.switchHold.sessionKey, sessionKey) ||
        areUiSessionKeysEquivalent(this.switchHold.source.sessionKey ?? "", sessionKey))
    ) {
      this.switchHold.release(false);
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
      if (
        this.switchHold &&
        (!activePane || this.switchHold.paneId === activePane.id) &&
        !areUiSessionKeysEquivalent(this.switchHold.sessionKey, intent.sessionKey)
      ) {
        this.switchHold.release(false);
      }
      return;
    }
    if (
      activePane &&
      this.unbound.has(activePane.id) &&
      (!isUiGlobalSessionKey(intent.sessionKey) || intent.agentId)
    ) {
      if (this.switchHold?.paneId === activePane.id) {
        this.switchHold.release(false);
      }
      event.preventDefault();
      if (intent.commit() && this.bindings.presented() && this.bindings.layout() === layout) {
        this.bindings.adoptNavigation(activePane.id, intent.sessionKey, intent.agentId);
      }
      return;
    }
    if (!activePane || areUiSessionKeysEquivalent(activePane.sessionKey, intent.sessionKey)) {
      if (
        activePane &&
        this.switchHold?.paneId === activePane.id &&
        !areUiSessionKeysEquivalent(this.switchHold.sessionKey, intent.sessionKey)
      ) {
        this.switchHold.release(false);
      }
      return;
    }
    const retainedKey = [...(this.sessionsByPane.get(activePane.id)?.keys() ?? [])].find((key) =>
      areUiSessionKeysEquivalent(key, intent.sessionKey),
    );
    const retainedPane = retainedKey ? this.findPane(activePane.id, retainedKey) : undefined;
    const retainedUnsettled =
      intent.face === "chat" &&
      Boolean(retainedPane?.hasChatThread) &&
      !this.hasSettledFrame(retainedPane!);
    if (
      !retainedKey ||
      !retainedPane ||
      (retainedPane.routeFace ?? "chat") !== intent.face ||
      retainedUnsettled
    ) {
      if (intent.face === "chat") {
        const source =
          this.switchHold?.paneId === activePane.id
            ? this.switchHold.source
            : this.findPane(activePane.id, activePane.sessionKey);
        if (source && (source.routeFace ?? "chat") === "chat" && source.hasChatThread) {
          this.holdSwitch(source, activePane.id, intent.sessionKey);
        } else if (this.switchHold?.paneId === activePane.id) {
          this.switchHold.release(false);
        }
        if (!retainedKey) {
          // A new pane paints its stored snapshot in its mount frame only if the read finished first.
          const warming = this.bindings.warmSnapshot(intent.sessionKey, intent.agentId);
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
        }
      } else if (this.switchHold?.paneId === activePane.id) {
        this.switchHold.release(false);
      }
      return;
    }
    if (this.switchHold?.paneId === activePane.id) {
      this.switchHold.release(false);
    }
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
    const activeHold =
      this.switchHold?.paneId === paneId &&
      areUiSessionKeysEquivalent(this.switchHold.sessionKey, sessionKey)
        ? this.switchHold
        : undefined;
    for (const pane of chatPanesWithin(this.host)) {
      if (pane.paneId !== paneId) {
        continue;
      }
      const selected = areUiSessionKeysEquivalent(pane.sessionKey ?? "", sessionKey);
      const holdingOutgoing = !selected && activeHold?.source === pane;
      const holdingIncoming = selected && activeHold !== undefined && activeHold.source !== pane;
      const presented = this.bindings.presented() && visible && selected;
      const interactive = presented && !holdingIncoming;
      const keepPainted = this.bindings.presented() && visible && (selected || holdingOutgoing);
      const wasVisible = pane.classList.contains("chat-pane-cache__pane--visible");
      pane.classList.toggle("chat-pane-cache__pane--visible", selected);
      pane.toggleAttribute("data-switch-incoming", Boolean(holdingIncoming));
      if (selected && !holdingIncoming && !wasVisible) {
        this.markPaneSwitchRevealed(pane);
      }
      pane.visuallyPresented = keepPainted;
      if (preview) {
        pane.toggleAttribute("inert", true);
        continue;
      }
      pane.toggleAttribute("inert", !interactive);
      pane.setAttribute("aria-hidden", interactive ? "false" : "true");
      pane.presented = keepPainted;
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

  private markPaneSwitchRevealed(pane: ChatPaneElement): void {
    pane.dataset.switchRevealedAt = String(performance.now());
    pane.cancelSwitchRevealAnimations?.();
  }

  private hasSettledFrame(pane: ChatPaneElement): boolean {
    if (pane.switchFrameSettled !== undefined) {
      return pane.switchFrameSettled;
    }
    return (
      Boolean(pane.transcriptReady) &&
      !pane.transcriptLoading &&
      pane.transcriptPositionSettled !== false &&
      (pane.routeFace ?? "chat") === "chat"
    );
  }

  private isSwitchHoldSource(paneId: string, key: string): boolean {
    return (
      this.switchHold?.paneId === paneId &&
      areUiSessionKeysEquivalent(this.switchHold.source.sessionKey ?? "", key)
    );
  }

  private holdSwitch(source: ChatPaneElement, paneId: string, sessionKey: string): void {
    const reusingSource =
      this.switchHold?.paneId === paneId && this.switchHold.source === source && source.isConnected;
    if (reusingSource) {
      this.switchHold?.cancelPending?.();
      for (const pane of chatPanesWithin(this.host)) {
        if (
          pane.paneId === paneId &&
          pane !== source &&
          !areUiSessionKeysEquivalent(pane.sessionKey ?? "", sessionKey)
        ) {
          pane.removeAttribute("data-switch-incoming");
        }
      }
    } else {
      this.switchHold?.release(false);
    }
    source.setAttribute("data-switch-outgoing", "");
    source.visuallyPresented = true;
    source.presented = true;
    let frame = 0;
    let settledGeometry: string | undefined;
    const cancelPending = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
    };
    const release = (revealVisible = true) => {
      cancelPending();
      if (this.switchHold?.release === release) {
        this.switchHold = undefined;
      }
      source.removeAttribute("data-switch-outgoing");
      const canInteract =
        this.bindings.presented() &&
        visiblePanesOf(this.bindings.layout(), this.bindings.narrow()).some(
          (pane) => pane.id === paneId,
        ) &&
        !this.preview;
      for (const pane of chatPanesWithin(this.host)) {
        if (pane.paneId === paneId) {
          pane.removeAttribute("data-switch-incoming");
          const isVisible = pane.classList.contains("chat-pane-cache__pane--visible");
          if (isVisible) {
            pane.toggleAttribute("inert", !canInteract);
            pane.setAttribute("aria-hidden", canInteract ? "false" : "true");
            if (revealVisible && pane !== source) {
              this.markPaneSwitchRevealed(pane);
            }
          }
        }
      }
      if (source.isConnected && !source.classList.contains("chat-pane-cache__pane--visible")) {
        source.visuallyPresented = false;
        source.presented = false;
        source.toggleAttribute("inert", true);
        source.setAttribute("aria-hidden", "true");
      }
      const retained = this.sessionsByPane.get(paneId);
      if (retained && retained.size > RETAINED_SESSIONS_PER_PANE) {
        this.render?.();
      }
    };
    const timeout = window.setTimeout(release, SWITCH_HOLD_TIMEOUT_MS);
    const check = () => {
      if (!source.isConnected || !this.bindings.presented()) {
        release(false);
        return;
      }
      const active = findPane(this.bindings.layout(), paneId)?.pane;
      if (
        !active ||
        (!areUiSessionKeysEquivalent(active.sessionKey, sessionKey) &&
          !areUiSessionKeysEquivalent(active.sessionKey, source.sessionKey ?? ""))
      ) {
        release(false);
        return;
      }
      const target = this.findPane(paneId, sessionKey);
      if (target && target !== source) {
        target.setAttribute("data-switch-incoming", "");
        target.toggleAttribute("inert", true);
        target.setAttribute("aria-hidden", "true");
      }
      if (target?.presented && this.hasSettledFrame(target)) {
        const geometry = target.readSwitchFrameGeometry?.() ?? null;
        if (geometry === null) {
          release();
          return;
        }
        if (geometry === settledGeometry) {
          release();
          return;
        }
        settledGeometry = geometry;
      } else {
        settledGeometry = undefined;
      }
      frame = requestAnimationFrame(check);
    };
    this.switchHold = { paneId, sessionKey, source, release, cancelPending };
    frame = requestAnimationFrame(check);
  }
}
