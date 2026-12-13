import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { readDeletedSessionStartup } from "../../app/deleted-session-startup.ts";
import { normalizeChatSendShortcut } from "../../app/settings.ts";
import { hasModalSurface } from "../../components/overlay-registry.ts";
import { keepMobileReturnNative } from "../../lib/browser-platform.ts";
import {
  composerInputHasFocus,
  focusComposerInput,
  readComposerEditor,
  selectComposerInput,
} from "../../lib/composer-input.ts";
import { isComposingKeyboardEvent, recordCompositionEnd } from "../../lib/ime.ts";
import { listen } from "../../lib/reactive/listener.ts";
import {
  SESSION_NAVIGATION_INTENT_EVENT,
  type SessionNavigationIntent,
} from "../../lib/sessions/navigation-handoff.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
} from "../../lib/sessions/session-key.ts";
import { CHAT_ROUTE_READY_EVENT } from "./chat-history-events.ts";
import { chatPanesWithin } from "./chat-pane-elements.ts";
import type { ChatPaneElement } from "./chat-pane-elements.ts";
import {
  clearPaneSessionHandoff,
  clearPaneSessionHandoffs,
  focusChatComposerFromKeydown,
} from "./chat-pane-shared.ts";
import type { SessionChatRouteData } from "./session-route-data.ts";
import { type RetainedSelection, SidebarDraft, watchSidebarComposition } from "./sidebar-draft.ts";
import type { ChatSplitLayout, ChatSplitPane } from "./split-layout-types.ts";
import { findPane, visiblePanesOf } from "./split-layout.ts";

export const QUEUED_EDIT_RETENTION_CHANGE_EVENT = "openclaw:queued-edit-retention-change";

const RETAINED_SESSIONS_PER_PANE = 3;
const SESSION_NAVIGATION_PREVIEW_TIMEOUT_MS = 5_000;

type CapturedTyping = {
  draft: HTMLTextAreaElement;
  focused: boolean;
  sameScope: () => boolean;
  selection?: RetainedSelection;
  applyRetained: () => void;
};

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
  private preview: {
    sessionKey: string;
    agentId?: string;
    href: string;
    paneId: string;
    token: symbol;
    committedHref?: string;
    visual?: boolean;
    draft?: SidebarDraft;
    previous?: SidebarDraft;
  } | null = null;
  private stopReady?: () => void;
  private stopScope?: () => void;
  private previewFrame: number | undefined;
  private previewTimer: number | undefined;
  private finishTyping?: () => CapturedTyping | undefined;
  private captureComposition?: ReturnType<typeof watchSidebarComposition>;
  private readonly parked = new Map<SidebarDraft, symbol>();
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
    this.parked.clear();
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
    // A hide can arrive after both the URL and presentation have changed.
    // Only a successful commit grants custody. Back and close cancel separately.
    const preview = this.preview;
    if (preview?.committedHref && preview.draft?.isCurrent()) {
      this.flushCapture(preview.draft);
      // A bound editor still needs protection on return even if its first
      // edit arrives only after resuming, before the pending read finishes.
      if (preview.draft.bound || preview.draft.edited) {
        if (preview.previous) {
          this.parked.delete(preview.previous);
        }
        this.parked.set(preview.draft, preview.token);
      }
    }
    this.cancelPreview();
    this.pruneParked();
  }

  readonly reconcileScope = () => {
    if (this.preview?.draft?.isCurrent() === false) {
      this.cancelPreview();
    }
  };

  private pruneParked(): void {
    for (const entry of this.parked.keys()) {
      if (!entry.isCurrent()) {
        this.parked.delete(entry);
      }
    }
  }

  settleRoute(data: SessionChatRouteData): void {
    this.reconcileScope();
    this.pruneParked();
    // A normal return from another page has no sidebar intent to replay.
    if (!this.preview && this.parked.size && (data.face ?? "chat") === "chat") {
      const paneId = this.bindings.layout().activePaneId;
      const draft = [...this.parked.keys()].find((entry) =>
        entry.matches(paneId, data.sessionKey, data.agentId),
      );
      if (draft && this.ownsDraft(draft)) {
        const token = Symbol("sidebar-draft");
        this.parked.set(draft, token);
        this.preview = {
          paneId,
          sessionKey: data.sessionKey,
          agentId: data.agentId,
          token,
          committedHref: window.location.href,
          href: window.location.href,
          previous: draft,
          draft: draft.resume(),
        };
        this.finishTyping = this.captureTyping(paneId, data.sessionKey);
      }
    }
    const preview = this.preview;
    if (!preview) {
      return;
    }
    const { paneId, sessionKey } = preview;
    if (
      (data.face ?? "chat") !== "chat" ||
      (isUiGlobalSessionKey(sessionKey) && preview.agentId !== data.agentId) ||
      !areUiSessionKeysEquivalent(data.sessionKey, sessionKey)
    ) {
      this.cancelPreview();
      return;
    }
    if (!preview.draft) {
      const pending = this.captureComposition?.pending;
      if (pending) {
        // The route settled; the visual timeout must not interrupt the IME.
        window.clearTimeout(this.previewTimer);
        this.previewTimer = undefined;
        void pending.then(() => {
          if (this.preview === preview) {
            this.settleRoute(data);
          }
        });
        return;
      }
      const typing = this.finishTyping?.();
      this.finishTyping = undefined;
      this.cancelPreview();
      typing?.applyRetained();
      return;
    }
    const draft = preview.draft;
    if (preview.visual) {
      window.clearTimeout(this.previewTimer);
      this.previewTimer = undefined;
      preview.visual = false;
      this.present(paneId, sessionKey);
    }
    if (draft.bound) {
      return;
    }
    const ready = async () => {
      const pane = this.findPane(paneId, sessionKey);
      const input = pane?.composerElement;
      if (!pane?.presented || !input?.isConnected) {
        return;
      }
      this.stopReady?.();
      this.stopReady = undefined;
      const insert = pane.captureDraftInsertion?.({
        draft,
        flush: () => this.flushCapture(draft),
      });
      if (!insert || !draft.isCurrent()) {
        this.cancelPreview();
        return;
      }
      try {
        await pane.composerRestoring;
        while (this.preview === preview) {
          const pending = this.captureComposition?.pending ?? draft.composing;
          if (!pending) {
            break;
          }
          await pending;
        }
      } catch {
        if (this.preview === preview) {
          this.cancelPreview();
        }
        return;
      }
      const active = this.preview === preview;
      if (!active && this.parked.get(draft) !== preview.token) {
        return;
      }
      if (
        !draft.isCurrent() ||
        this.findPane(paneId, sessionKey) !== pane ||
        pane.composerElement !== input ||
        !input.isConnected ||
        (pane.routeFace ?? "chat") !== "chat" ||
        (active && (!this.ownsDraft(draft) || !pane.presented || input.disabled || input.readOnly))
      ) {
        if (active) {
          this.cancelPreview();
        }
        return;
      }
      const direct = active && composerInputHasFocus(input);
      const focused = active && this.flushCapture(draft);
      draft.unbind();
      const caret = draft.apply(insert);
      if (!draft.edited) {
        this.parked.delete(active && preview.previous ? preview.previous : draft);
      }
      if (!active || this.preview !== preview) {
        return;
      }
      if (!caret || (!focused && !direct)) {
        this.cancelPreview();
        return;
      }
      try {
        await pane.updateComplete;
      } catch {
        if (this.preview === preview) {
          this.cancelPreview();
        }
        return;
      }
      if (this.preview !== preview) {
        return;
      }
      this.cancelPreview();
      if (
        !this.ownsDraft(draft) ||
        !this.ownsKeyboard() ||
        !pane.presented ||
        pane.composerElement !== input ||
        !input.isConnected ||
        hasModalSurface(document) ||
        (direct ? !composerInputHasFocus(input) : document.activeElement !== document.body)
      ) {
        return;
      }
      if (!direct) {
        focusComposerInput(input, { preventScroll: true });
      }
      selectComposerInput(
        input,
        caret.selectionStart,
        caret.selectionEnd,
        caret.selectionDirection,
      );
    };
    this.stopReady?.();
    this.stopReady = listen(this.host, CHAT_ROUTE_READY_EVENT, () => void ready());
    void ready();
  }

  private ownsKeyboard(): boolean {
    const context = this.bindings.context();
    return !context || chatInputOwnerForContext(context).current === "page";
  }

  private ownsDraft(draft: SidebarDraft): boolean {
    return (
      draft.isCurrent() &&
      this.bindings.presented() &&
      this.bindings.layout().activePaneId === draft.paneId &&
      window.location.href === this.bindings.routeHref()
    );
  }

  private flushCapture(draft: SidebarDraft): boolean {
    const typing = this.finishTyping?.();
    this.finishTyping = undefined;
    if (!typing?.sameScope()) {
      return false;
    }
    draft.append(typing.draft, typing.selection);
    return typing.focused;
  }

  private captureTyping(paneId: string, key: string, retained?: ChatPaneElement) {
    const original = retained?.composerElement ?? undefined;
    const context = this.bindings.context();
    const { client, hello } = context?.gateway.snapshot ?? {};
    const sameScope = () =>
      this.bindings.context() === context &&
      context?.gateway.snapshot.client === client &&
      context?.gateway.snapshot.hello === hello;
    this.stopScope = context?.gateway.subscribe(() => {
      if (!sameScope()) {
        this.cancelPreview();
      } else {
        this.reconcileScope();
      }
    });
    const ownsInput = () => {
      return (
        this.bindings.presented() &&
        this.bindings.layout().activePaneId === paneId &&
        sameScope() &&
        (!original ||
          (retained?.composerElement === original &&
            original.isConnected &&
            !original.disabled &&
            !original.readOnly))
      );
    };
    const initialFocus = document.activeElement;
    let field: HTMLTextAreaElement | undefined;
    const selection = original && {
      value: original.value,
      start: original.selectionStart,
      end: original.selectionEnd,
    };
    const stop = listen(
      retained ? document : window,
      "keydown",
      (event) => {
        if (field && event.target === field) {
          if (
            keepMobileReturnNative(event) ||
            this.captureComposition?.pending ||
            isComposingKeyboardEvent(event)
          ) {
            return;
          }
          if (event.key === "Enter" && !event.shiftKey) {
            const shortcut = normalizeChatSendShortcut(context?.theme?.settings.chatSendShortcut);
            if (shortcut === "enter" || event.metaKey || event.ctrlKey) {
              event.preventDefault();
            }
            return;
          }
        }
        const imeStart =
          event.key === "Process" ||
          (event.key === "Unidentified" && (event.isComposing || event.keyCode === 229));
        if (
          imeStart &&
          document.activeElement !== initialFocus &&
          document.activeElement !== document.body
        ) {
          return;
        }
        if (event.key.length !== 1 && !imeStart) {
          return;
        }
        if (!ownsInput() || this.preview?.draft?.isCurrent() === false) {
          this.cancelPreview();
          return;
        }
        // A dock keystroke cannot revoke text already accepted by the page.
        if (!this.ownsKeyboard()) {
          return;
        }
        if (!field) {
          field = document.createElement("textarea");
          field.tabIndex = -1;
          field.ariaLabel = original?.ariaLabel ?? original?.placeholder ?? null;
          field.style.cssText = "position:fixed;opacity:0;pointer-events:none";
          if (original && original.maxLength >= 0 && selection) {
            const { value, start, end } = selection;
            field.maxLength = Math.max(0, original.maxLength - value.length + end - start);
          }
          this.host.append(field);
          this.captureComposition = watchSidebarComposition(field);
          listen(field, "compositionend", recordCompositionEnd);
        }
        focusChatComposerFromKeydown(this.host, event, field, { imeStart });
      },
      true,
    );
    return () => {
      stop();
      const edited = this.captureComposition?.edited;
      this.captureComposition?.stop();
      this.captureComposition = undefined;
      const draft = field;
      if (!draft) {
        return undefined;
      }
      const focused = document.activeElement === draft;
      draft.remove();
      if (
        !edited ||
        (original &&
          (!original.isConnected ||
            retained?.composerElement !== original ||
            this.findPane(paneId, key) !== retained))
      ) {
        return undefined;
      }
      const applyRetained = () => {
        const pane = this.findPane(paneId, key);
        const input = pane?.composerElement;
        if (
          !retained ||
          this.preview ||
          !ownsInput() ||
          !pane?.presented ||
          !input?.isConnected ||
          input.disabled ||
          input.readOnly ||
          (pane.routeFace ?? "chat") !== "chat" ||
          pane !== retained ||
          input.value !== selection?.value
        ) {
          return;
        }
        const start = selection?.start ?? input.value.length;
        const end = selection?.end ?? start;
        const editor = readComposerEditor(input);
        if (editor) {
          editor.replace(draft.value, start, end);
        } else {
          input.setRangeText(draft.value, start, end, "end");
          input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
        }
        if (
          focused &&
          this.ownsKeyboard() &&
          document.activeElement === document.body &&
          !hasModalSurface(document)
        ) {
          focusComposerInput(input, { preventScroll: true });
          selectComposerInput(
            input,
            start + draft.selectionStart,
            start + draft.selectionEnd,
            draft.selectionDirection,
          );
        }
      };
      return { draft, focused, sameScope, selection, applyRetained };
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
    if (this.preview?.paneId === paneId) {
      this.cancelPreview();
    }
    for (const draft of this.parked.keys()) {
      if (draft.paneId === paneId) {
        this.parked.delete(draft);
      }
    }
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
    for (const draft of this.parked.keys()) {
      if (draft.paneId === paneId && areUiSessionKeysEquivalent(draft.sessionKey, sessionKey)) {
        this.parked.delete(draft);
      }
    }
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
    const committedHref = this.preview?.committedHref;
    this.suspend();
    if (!this.bindings.presented()) {
      return;
    }
    const intent = event.detail as SessionNavigationIntent;
    const layout = this.bindings.layout();
    const activePane = findPane(layout, layout.activePaneId)?.pane;
    if (
      window.location.href !== this.bindings.routeHref() &&
      window.location.href !== committedHref &&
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
    if (!activePane || areUiSessionKeysEquivalent(activePane.sessionKey, intent.sessionKey)) {
      return;
    }
    const pending = [...this.parked.keys()].find((entry) =>
      entry.matches(activePane.id, intent.sessionKey, intent.agentId),
    );
    const retained =
      retainedKey && !pending ? this.findPane(activePane.id, retainedKey) : undefined;
    if ((retained?.routeFace ?? "chat") !== intent.face) {
      return;
    }
    // A retained slot can precede its pane, and a visual pane can precede
    // its editor. A connected editor supplies the selection, but its durable
    // read must still settle before an edit can change the saved revision.
    const editor = retained?.composerElement?.isConnected ? retained : undefined;
    const needsDraft = intent.face === "chat" && (!editor || editor.composerRestorePending);
    if (retained && retainedKey) {
      // The route remains authoritative for semantic/global ownership. Both
      // presentations stay inert until it settles; only visual ownership moves.
      this.present(activePane.id, retainedKey, true);
    }
    const preview = {
      agentId: intent.agentId,
      href: window.location.href,
      paneId: activePane.id,
      sessionKey: retainedKey ?? intent.sessionKey,
      token: Symbol("sidebar-draft"),
      visual: Boolean(retained),
      previous: pending,
      draft:
        pending?.resume() ??
        (needsDraft
          ? new SidebarDraft(
              activePane.id,
              intent.sessionKey,
              intent.agentId,
              this.bindings.context,
            )
          : undefined),
    };
    this.preview = preview;
    if (intent.face === "chat") {
      this.finishTyping = this.captureTyping(activePane.id, preview.sessionKey, editor);
    }
    event.preventDefault();
    const commit = () => {
      if (this.preview !== preview) {
        return;
      }
      const committed =
        this.host.isConnected && window.location.href === preview.href && intent.commit();
      if (this.preview !== preview) {
        return;
      }
      if (!committed) {
        this.cancelPreview();
        return;
      }
      if (pending) {
        // Fence the previous restore, but keep its accepted edits until this
        // visit applies or parks. Back drops only the working copy.
        this.parked.set(pending, preview.token);
      }
      // History advances before the page publishes route data. Only this
      // exact committed URL may extend the page's custody to the next click.
      this.preview.committedHref = window.location.href;
    };
    if (!preview.visual) {
      // Only a retained visual preview has a rollback deadline. A cold route
      // keeps keyboard ownership until takeover, cancellation or suspension.
      commit();
      return;
    }
    this.previewTimer = window.setTimeout(() => {
      if (this.preview !== preview) {
        return;
      }
      if (preview.draft && this.preview.committedHref) {
        // Roll back only the visual preview. The route still owns its edits.
        preview.visual = false;
        const pane = findPane(this.bindings.layout(), activePane.id)?.pane;
        if (pane) {
          this.present(pane.id, pane.sessionKey);
        }
        return;
      }
      this.cancelPreview();
    }, SESSION_NAVIGATION_PREVIEW_TIMEOUT_MS);
    this.previewFrame = requestAnimationFrame(() => {
      if (this.preview !== preview) {
        return;
      }
      this.previewFrame = requestAnimationFrame(() => {
        this.previewFrame = undefined;
        commit();
      });
    });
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
    this.stopScope?.();
    this.stopScope = undefined;
    this.stopReady?.();
    this.stopReady = undefined;
    const preview = this.preview;
    if (this.previewFrame !== undefined) {
      cancelAnimationFrame(this.previewFrame);
      this.previewFrame = undefined;
    }
    if (this.previewTimer !== undefined) {
      window.clearTimeout(this.previewTimer);
      this.previewTimer = undefined;
    }
    preview?.draft?.unbind();
    this.preview = null;
    this.finishTyping?.();
    this.finishTyping = undefined;
    if (!preview?.visual) {
      return;
    }
    // A commit can focus another split. Restore the pane whose presentation
    // this preview changed using its current authoritative selection.
    const pane = findPane(layout, preview.paneId)?.pane;
    if (pane) {
      this.present(pane.id, pane.sessionKey);
    }
  };
}
