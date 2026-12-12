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

type RetentionBindings = {
  context: () => ApplicationContext | undefined;
  presented: () => boolean;
  routeHref: () => string;
  layout: () => ChatSplitLayout;
  narrow: () => boolean;
  selectReplacement: (paneId: string, sourceSessionKey: string, sessionKey: string) => void;
  adoptNavigation: (paneId: string, sessionKey: string, agentId?: string) => void;
};

export class ChatPageRetainedSessions {
  private render?: () => void;
  private readonly sessionsByPane = new Map<string, Map<string, number>>();
  private readonly unbound = new Set<string>();
  private pendingAtFocus = new WeakSet<AbortController>();
  private preview: (SessionNavigationIntent & { href: string; paneId: string }) | null = null;
  private previewFrame: number | undefined;
  private previewTimer: number | undefined;
  private stopPreviewInput?: () => void;
  private previewDraft?: {
    field: HTMLTextAreaElement;
    edited: boolean;
    input: HTMLTextAreaElement;
    value: string;
    start: number;
    end: number;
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
      listen(window, "popstate", this.cancelPreview),
      listen(window, SESSION_NAVIGATION_INTENT_EVENT, this.handleNavigationIntent),
    ];
  }

  disconnect(): void {
    // Pane disconnects stage their scoped composer packages for a later chat
    // remount. Only an explicit pane/session close is terminal.
    this.sessionsByPane.clear();
    this.unbound.clear();
    this.pendingAtFocus = new WeakSet();
    this.stopEvents.splice(0).forEach((stop) => stop());
    this.cancelPreview();
  }

  private publish(): void {
    this.render?.();
  }

  private readonly refreshRetention = () => this.publish();

  suspend(): void {
    this.cancelPreview();
  }

  settleRoute(): void {
    const preview = this.preview;
    if (!preview) {
      return;
    }
    const draft = this.previewDraft;
    const focused = draft && document.activeElement === draft.field;
    this.cancelPreview();
    if (!draft?.edited || this.preview || !this.ownsPreviewInput(preview.paneId)) {
      return;
    }
    const { field, input, value, start, end } = draft;
    const pane = this.findPane(preview.paneId, preview.sessionKey);
    if (
      !pane?.presented ||
      (pane.routeFace ?? "chat") !== preview.face ||
      pane.composerElement !== input ||
      !input.isConnected ||
      input.disabled ||
      input.readOnly ||
      input.value !== value
    ) {
      return;
    }
    const editor = readComposerEditor(input);
    if (editor) {
      editor.replace(field.value, start, end);
    } else {
      input.setRangeText(field.value, start, end, "end");
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    }
    if (focused && document.activeElement === document.body && !hasModalSurface(document)) {
      focusComposerInput(input, { preventScroll: true });
      selectComposerInput(
        input,
        start + field.selectionStart,
        start + field.selectionEnd,
        field.selectionDirection,
      );
    }
  }

  private ownsPreviewInput(paneId: string): boolean {
    const context = this.bindings.context();
    return (
      this.host.isConnected &&
      this.bindings.presented() &&
      this.bindings.layout().activePaneId === paneId &&
      (!context || chatInputOwnerForContext(context).current === "page")
    );
  }

  private readonly handlePreviewKeydown = (event: KeyboardEvent) => {
    const preview = this.preview;
    if (!preview || event.target === this.previewDraft?.field) {
      return;
    }
    focusChatComposerFromKeydown(this.host, event, () => {
      if (!this.ownsPreviewInput(preview.paneId)) {
        return null;
      }
      if (this.previewDraft) {
        return this.previewDraft.field;
      }
      const input = this.findPane(preview.paneId, preview.sessionKey)?.composerElement;
      if (!input || input.disabled || input.readOnly) {
        return null;
      }
      const { value, selectionStart: start, selectionEnd: end } = input;
      const field = document.createElement("textarea");
      field.tabIndex = -1;
      field.ariaLabel = input.ariaLabel ?? input.placeholder;
      field.style.cssText = "position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none";
      if (input.maxLength >= 0) {
        field.maxLength = Math.max(0, input.maxLength - value.length + end - start);
      }
      this.host.append(field);
      const draft = { field, input, value, start, end, edited: false };
      field.addEventListener(
        "input",
        () => {
          draft.edited = true;
        },
        { once: true },
      );
      this.previewDraft = draft;
      return field;
    });
  };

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
    // Provisional keys are display-only: rollback must not start their chats,
    // and admission alone owns eviction and saved pane binding.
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
    // Map order owns eviction recency; fixed slots keep surviving panes from
    // disconnecting when Lit removes or moves a sibling.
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
          ([key]) => !this.findPane(pane.id, key)?.hasQueuedMessageEdit,
        );
        if (candidate) {
          const [evictedKey, evictedSlot] = candidate;
          this.findPane(pane.id, evictedKey)?.prepareForEviction?.();
          retained.delete(evictedKey);
          slot = evictedSlot;
        } else {
          // Unsaved corrections keep custody; ordinary navigation can use an
          // overflow slot until an edit resolves rather than discarding work.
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
      if (key === retainedKey || this.findPane(pane.id, key)?.hasQueuedMessageEdit) {
        continue;
      }
      this.findPane(pane.id, key)?.prepareForEviction?.();
      retained.delete(key);
      slots[retainedSlot] = undefined;
    }
    // Only trim empty tail slots: moving survivors would remount their panes.
    while (slots.length > RETAINED_SESSIONS_PER_PANE && slots.at(-1) === undefined) {
      slots.pop();
    }
    return slots;
  }

  discardPane(paneId: string): void {
    // Retire every mounted presentation before clearing its handoff so a delayed
    // disconnect cannot restage attachments under a later reused logical pane id.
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
    // A committed preview can still be waiting for route data after history
    // advances. New navigation retires it even when this page no longer owns
    // the URL and cannot preview the replacement itself.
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
      return;
    }
    if (
      activePane &&
      this.unbound.has(activePane.id) &&
      (!isUiGlobalSessionKey(intent.sessionKey) || intent.agentId)
    ) {
      event.preventDefault();
      if (intent.commit() && this.bindings.presented() && this.bindings.layout() === layout) {
        this.bindings.adoptNavigation(activePane.id, intent.sessionKey, intent.agentId);
      }
      return;
    }
    const retainedKey = [...(this.sessionsByPane.get(activePane?.id ?? "")?.keys() ?? [])].find(
      (key) => areUiSessionKeysEquivalent(key, intent.sessionKey),
    );
    if (
      !activePane ||
      !retainedKey ||
      (this.findPane(activePane.id, retainedKey)?.routeFace ?? "chat") !== intent.face ||
      areUiSessionKeysEquivalent(activePane.sessionKey, retainedKey)
    ) {
      return;
    }
    this.present(activePane.id, retainedKey, true);
    // The route remains authoritative for semantic/global ownership. Both
    // presentations stay inert until it settles; only visual ownership moves.
    const preview = {
      ...intent,
      href: window.location.href,
      paneId: activePane.id,
      sessionKey: retainedKey,
    };
    this.preview = preview;
    if (preview.face === "chat") {
      this.stopPreviewInput = listen(document, "keydown", this.handlePreviewKeydown, true);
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
    for (const pane of chatPanesWithin(this.host)) {
      if (pane.paneId !== paneId) {
        continue;
      }
      const selected = areUiSessionKeysEquivalent(pane.sessionKey ?? "", sessionKey);
      const presented = this.bindings.presented() && visible && selected;
      pane.classList.toggle("chat-pane-cache__pane--visible", selected);
      pane.visuallyPresented = presented;
      if (preview) {
        pane.toggleAttribute("inert", true);
        continue;
      }
      pane.toggleAttribute("inert", !presented);
      pane.setAttribute("aria-hidden", presented ? "false" : "true");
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
    this.preview = null;
    this.stopPreviewInput?.();
    this.stopPreviewInput = undefined;
    this.previewDraft?.field.remove();
    this.previewDraft = undefined;
    // A commit can focus another split. Restore the pane whose presentation
    // this preview changed using its current authoritative selection.
    const pane = findPane(layout, paneId)?.pane;
    if (pane) {
      this.present(pane.id, pane.sessionKey);
    }
  };
}
