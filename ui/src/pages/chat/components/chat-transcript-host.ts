import type { ApplicationContext } from "../../../app/context.ts";
import {
  createMcpAppUnmountGate,
  findMcpAppUnmountTargets,
} from "../../../components/mcp-app-unmount.ts";
import type { PresentationValue } from "../../../lib/presentation.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { resolveScrollBehavior } from "../../../lib/scroll-behavior.ts";
import type { AssistantMessageExpansionState } from "../chat-message-recovery.ts";
import type { ChatScrollToEndOptions } from "../scroll.ts";
import { SIDEBAR_GEOMETRY_COMMIT_EVENT } from "../sidebar-layout.ts";
import { ChatMessageEntryAnimations } from "./chat-message-entry.ts";
import { ChatMessageReveal } from "./chat-message-reveal.ts";
import {
  TranscriptAnnouncementState,
  type TranscriptAnnouncement,
} from "./chat-transcript-announcement.ts";
import { createPositionRailGutter } from "./chat-transcript-geometry.ts";
import { observeTranscriptInput } from "./chat-transcript-input.ts";
import { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import { ChatTranscriptRenderer } from "./chat-transcript-layout-solid.tsx";
import type { TranscriptContent, TranscriptRow } from "./chat-transcript-layout.ts";
import { createTranscriptMessageElements } from "./chat-transcript-message-elements.ts";
import {
  CHAT_TRANSCRIPT_END_THRESHOLD_PX,
  publishTranscriptScroll,
  type ChatSessionScrollPosition,
} from "./chat-transcript-scroll-events.ts";
import { TranscriptScrollOwner } from "./chat-transcript-scroll-owner.ts";
import { TranscriptSearchReturn } from "./chat-transcript-search-return.ts";
import type {
  ChatTranscriptSession,
  TranscriptCallbacks,
  TranscriptHeader,
  TranscriptMessageTarget,
  TranscriptProjectionSource,
} from "./chat-transcript-session.ts";
import { transcriptGap, TranscriptRowWindow } from "./chat-transcript-window.ts";

const LAZY_ROW_FRAMES = 30;
const ADJACENT_SCREENS = 4;
const DEEPER_THAN_ROW_CONTENT = 64;

type SecondLook = {
  root: HTMLElement;
  target: HTMLElement;
  start: () => void;
  request: () => void;
};

function createSecondLook(): SecondLook {
  const root = document.createElement("div");
  root.style.cssText = "position:fixed;visibility:hidden;contain:strict;width:2px;height:2px";
  let target: HTMLElement = root;
  for (let depth = 0; depth < DEEPER_THAN_ROW_CONTENT; depth++) {
    target = target.appendChild(document.createElement("div"));
  }
  let looks = 0;
  const resize = (element: HTMLElement) => {
    element.style.width = `${1 + (++looks % 64) / 4}px`;
  };
  return {
    root,
    target,
    start: () => resize(root),
    request: () => resize(target),
  };
}

type JumpTarget = {
  rowKey: () => string | undefined;
  find: () => HTMLElement | undefined;
  top: number | "center";
  behavior: ScrollBehavior;
  attempts: number;
  found?: (element: HTMLElement) => void;
  settled: () => void;
};

export class ChatTranscriptHost implements ChatTranscriptSession {
  readonly renderer = new ChatTranscriptRenderer();
  readonly entryAnimations = new ChatMessageEntryAnimations();
  readonly messageElements = createTranscriptMessageElements(
    this.entryAnimations.refFor,
    (indicator) => this.position.holdIndicator(indicator),
  );
  expandedAssistantMessages = new Map<string, AssistantMessageExpansionState>();
  readonly position: TranscriptScrollOwner;
  readonly layout = new TranscriptLayoutOwner(() => this.position.settle());
  readonly searchReturn = new TranscriptSearchReturn(
    this.messageElements.elements,
    ({ messageKey, top }) =>
      this.#jump({
        rowKey: () => this.#reveal.rowKey({ messageKey }),
        find: () => this.#reveal.find(this.contentElement, { messageKey }),
        top,
        behavior: "auto",
        attempts: 0,
        settled: () => {},
      }),
  );
  connected = false;
  #placed = false;
  #reaching = false;
  #frameWork = false;
  #steps: { direction: "up" | "down"; reach: number; until: number; first: boolean } | null = null;
  #skipped: { rowKey: string; top: number } | null = null;
  #programmatic = false;
  #focusedRowKey: string | null = null;
  #headerHeight = 0;
  #paintedRetainedOffset = 0;
  #revealFrame: number | "done" | null = null;
  #inner: HTMLDivElement | null = null;
  #viewport: HTMLDivElement | null = null;
  #detach?: () => void;
  #stopGeometry?: () => void;
  #attachQueued = false;
  #observer: ResizeObserver | null = null;
  #secondLook: SecondLook | null = null;
  #target: JumpTarget | null = null;
  #paint: (() => HTMLDivElement) | null = null;
  readonly #rowIndexes = new Map<string, number>();
  readonly #window = new TranscriptRowWindow();
  readonly #reveal = new ChatMessageReveal(this.messageElements.elements);
  readonly #announcement = new TranscriptAnnouncementState();
  readonly #positionRail = createPositionRailGutter(
    () => this.scrollElement,
    () => this.#inner,
  );
  readonly #mcpAppUnmountGate: ReturnType<typeof createMcpAppUnmountGate>;

  constructor(
    private readonly invalidate: () => void,
    private saved: ChatSessionScrollPosition | null = null,
    private readonly onSavedSettled?: (position: ChatSessionScrollPosition) => void,
    private readonly callbacks: TranscriptCallbacks = {},
  ) {
    this.#mcpAppUnmountGate = createMcpAppUnmountGate(invalidate);
    const indicators = this.messageElements.workingIndicators;
    const read = <T>(value: (host: ChatTranscriptHost) => T) => value(this);
    this.position = new TranscriptScrollOwner({
      get scrollElement() {
        return read((host) => host.scrollElement);
      },
      get contentElement() {
        return read((host) => (host.#placed ? host.contentElement : null));
      },
      get canFollowEnd() {
        return read((host) => host.canFollowEnd);
      },
      get unmountedAbove() {
        return read((host) =>
          host.#window.current.start ? host.#window.heightAbove() + host.#headerHeight : 0,
        );
      },
      indicators,
      arriving: this.entryAnimations.arriving,
      get messages() {
        return read((host) => host.messageElements.elements.values());
      },
      updateWindow: (moving) => this.#updateWindow(moving),
      leaveEnd: () => this.callbacks.onReaderScroll?.(false),
    });
  }

  get scrollElement(): HTMLDivElement | null {
    const parent = this.#inner?.parentElement;
    const viewport = parent?.classList.contains("chat-thread-content")
      ? parent.parentElement
      : parent;
    return this.connected && viewport instanceof HTMLDivElement && viewport.isConnected
      ? viewport
      : null;
  }

  get contentElement(): HTMLDivElement | null {
    return this.#inner;
  }

  get liveAnnouncement() {
    return this.#announcement.current;
  }

  get canFollowEnd(): boolean {
    return this.#target === null && (this.callbacks.canFollowEnd?.() ?? true);
  }

  get isProgrammaticScroll(): boolean {
    return this.#target !== null || this.#programmatic || this.position.gliding;
  }

  get hasMessageRows(): boolean {
    return this.#window.rows.some((row) => row.kind === "item");
  }

  get isPositionSettled(): boolean {
    return this.layout.ready && this.#placed && this.#target === null;
  }

  get isFramePlaced(): boolean {
    return (this.layout.ready || this.layout.restoring) && this.#placed && this.#target === null;
  }

  get startDistance(): number {
    return this.position.startDistance + this.#window.heightAbove();
  }

  get readingRow(): Pick<ChatSessionScrollPosition, "rowKey" | "rowTop"> {
    return this.position.readingRow;
  }

  readonly scrollElementRef = (element?: Element) => {
    this.#inner = element instanceof HTMLDivElement ? element : null;
    if (this.#attachQueued) {
      return;
    }
    this.#attachQueued = true;
    queueMicrotask(() => {
      this.#attachQueued = false;
      this.renderer.connect();
      if (this.connected && this.#viewport !== this.scrollElement) {
        this.#didCommit();
      }
    });
  };

  connect(): void {
    if (this.connected) {
      return;
    }
    this.connected = true;
    this.renderer.connect();
    const target = this.callbacks.geometryEventTarget;
    this.#stopGeometry =
      target &&
      listen(target, SIDEBAR_GEOMETRY_COMMIT_EVENT, () => {
        this.#positionRail.sync();
        this.position.settle();
      });
  }

  update(): void {
    if (this.#inner) {
      this.renderer.commit();
    } else if (this.connected) {
      this.#didCommit();
    }
  }

  syncViewportGeometry(): void {
    this.layout.sync();
    this.#positionRail.sync();
  }

  syncMessageRows(
    messageRowKeysById: ReadonlyMap<string, string>,
    messageRowsByKey: ReadonlyMap<string, string>,
    source?: TranscriptProjectionSource,
  ): void {
    this.#reveal.candidate = { byId: messageRowKeysById, byKey: messageRowsByKey };
    this.searchReturn.project(messageRowsByKey, source, this.scrollElement, this.canFollowEnd);
  }

  render<T>(
    rows: readonly TranscriptRow<T>[],
    renderRow: (row: TranscriptRow<T>) => TranscriptContent,
    announcement: TranscriptAnnouncement | null,
    announce: boolean,
    header: TranscriptHeader | null = null,
    presented: PresentationValue = true,
    applicationContext?: ApplicationContext,
  ): HTMLDivElement {
    const revealRows = this.#reveal.candidate;
    const entryKeys = this.entryAnimations.projectedKeys;
    const paint = () => {
      const previous = this.#window.accept(rows);
      let painted = false;
      const element = this.#mcpAppUnmountGate.render(
        this.#mountedKeys(),
        () => {
          painted = true;
          this.entryAnimations.sync(entryKeys, announce && !this.saved);
          this.#announcement.sync(announcement, announce);
          this.#reveal.committed = revealRows;
          this.searchReturn.commit(revealRows.byKey);
          this.#headerHeight = header?.height ?? 0;
          if (previous.rows !== rows) {
            this.#rowIndexes.clear();
            rows.forEach((row, index) => this.#rowIndexes.set(row.key, index));
          }
          const retainedOffset = this.#retainedOffset();
          this.#paintedRetainedOffset = retainedOffset;
          return this.renderer.render({
            applicationContext,
            messageElements: this.messageElements,
            header,
            presented,
            initialPositionPending: () => !this.#placed,
            onCommit: () => this.connected && this.#didCommit(),
            rows,
            window: this.#window.current,
            retainedIndex: this.#retainedIndex(),
            retainedOffset,
            getContent: this.renderer.contentFor(rows, renderRow),
            scrollElementRef: this.scrollElementRef,
            captureInteractionResize: this.#captureInteraction,
          });
        },
        () => this.#leavingAppRows(),
        { afterCommit: (effect) => void this.renderer.afterCommit(effect) },
        // SAFETY: Both gate branches return this session's Solid root while MCP views retire.
      ) as HTMLDivElement;
      if (!painted) {
        this.#window.restore(previous);
      }
      return element;
    };
    this.#paint = paint;
    return paint();
  }

  activeMessageId(messageIds: readonly string[]): string | null {
    const viewport = this.scrollElement;
    const { byId } = this.#reveal.committed;
    if (!viewport || !this.#inner || messageIds.length === 0) {
      return null;
    }
    if (this.position.endDistance <= 1) {
      return messageIds.findLast((messageId) => byId.has(messageId)) ?? null;
    }
    const middle = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
    let active: number | undefined;
    for (const row of this.#inner.children) {
      if (row instanceof HTMLElement && row.dataset.index && !row.dataset.retained) {
        if (row.getBoundingClientRect().top > middle) {
          break;
        }
        active = Number(row.dataset.index);
      }
    }
    if (active === undefined) {
      return null;
    }
    let preceding: string | null = null;
    for (const messageId of messageIds) {
      const index = this.#rowIndexes.get(byId.get(messageId) ?? "");
      if (index === undefined) {
        continue;
      }
      if (index > active) {
        return preceding ?? messageId;
      }
      preceding = messageId;
    }
    return preceding;
  }

  scrollToEnd({ source = "manual", behavior = "auto" }: ChatScrollToEndOptions = {}): boolean {
    if (source === "auto") {
      if (!this.canFollowEnd) {
        return false;
      }
      this.position.requestFollow();
      return true;
    }
    this.searchReturn.setSearchReturn();
    this.#clearJump();
    this.position.toEnd(behavior);
    return true;
  }

  cancelScroll(): void {
    this.searchReturn.clear();
    this.#clearJump();
    this.position.stop();
  }

  revealMessage(target: TranscriptMessageTarget): boolean {
    if (!this.#reveal.rowKey(target)) {
      return false;
    }
    if (typeof target === "string") {
      this.searchReturn.setSearchReturn(target);
    }
    const behavior = resolveScrollBehavior();
    this.#jump({
      rowKey: () => this.#reveal.rowKey(target),
      find: () => this.#reveal.find(this.#inner, target),
      top: "center",
      behavior,
      attempts: 0,
      found: (element) => this.#inner && this.#reveal.mark(this.#inner, element, target, behavior),
      settled: () =>
        this.callbacks.onReaderScroll?.(
          this.position.endDistance <= CHAT_TRANSCRIPT_END_THRESHOLD_PX,
        ),
    });
    return true;
  }

  restoreScrollOffset(
    offset: number,
    onSettled?: (position: ChatSessionScrollPosition) => void,
  ): void {
    this.#restore({ scrollTop: offset, anchorToEnd: false }, onSettled);
  }

  readonly handleFocusIn = (event: FocusEvent): void => this.#recordFocus(event.target);
  readonly handleFocusOut = (event: FocusEvent): void => this.#recordFocus(event.relatedTarget);

  disconnect(): void {
    this.connected = false;
    if (typeof this.#revealFrame === "number") {
      cancelAnimationFrame(this.#revealFrame);
    }
    this.#revealFrame = null;
    this.#clearJump();
    this.#attach(null);
    this.#stopGeometry?.();
    this.#stopGeometry = undefined;
    this.#positionRail.disconnect();
    this.renderer.disconnect(() => this.connected);
    this.layout.disconnect();
    this.entryAnimations.disconnect();
    this.expandedAssistantMessages.clear();
    this.expandedAssistantMessages = new Map();
    this.searchReturn.clear();
    this.#reveal.clear();
    this.#inner = null;
    this.#placed = false;
    this.#frameWork = false;
    this.#steps = null;
    this.#skipped = null;
  }

  dispose(): void {
    this.disconnect();
    this.renderer.dispose();
    this.messageElements.dispose();
    this.#reveal.resetRows();
    this.searchReturn.reset();
    this.#window.reset();
    this.#rowIndexes.clear();
    this.#focusedRowKey = null;
    this.#paint = null;
    this.saved = null;
  }

  readonly #didCommit = () => {
    this.entryAnimations.didCommit();
    const viewport = this.scrollElement;
    this.layout.connect(viewport, this.callbacks);
    this.#attach(viewport);
    if (this.#frameWork && this.#extend()) {
      return;
    }
    this.#positionRail.update();
    this.searchReturn.commitSearchReturn(
      this.callbacks.onRequestEnd ?? (() => this.scrollToEnd({ source: "auto" })),
    );
    if (!this.#place()) {
      return;
    }
    this.#secondLook?.start();
    if (this.#frameWork) {
      if (!this.#advance()) {
        this.#frameWork = false;
        this.position.finishFrame();
      }
      return;
    }
    this.#reach();
    if (!this.renderer.committing) {
      this.position.settle();
    }
  };

  #attach(viewport: HTMLDivElement | null): void {
    if (viewport === this.#viewport) {
      for (const child of this.#inner?.parentElement?.children ?? []) {
        this.#observer?.observe(child);
      }
      return;
    }
    this.#detach?.();
    this.#detach = undefined;
    this.#observer?.disconnect();
    this.#observer = null;
    this.#viewport = viewport;
    if (!viewport || !this.#inner) {
      return;
    }
    this.position.attach(viewport);
    const stopInput = observeTranscriptInput(viewport, this.#input());
    const stopNestedScroll = listen(
      viewport,
      "scroll",
      (event) => {
        if (event.target !== viewport) {
          this.position.nestedScroll(event.target);
        }
      },
      { capture: true, passive: true },
    );
    let size = "";
    const secondLook = createSecondLook();
    this.#secondLook = secondLook;
    viewport.ownerDocument.body.append(secondLook.root);
    this.#observer = new ResizeObserver((entries) => {
      if (viewport.isConnected && !this.#inner?.isConnected) {
        this.#attach(null);
        return;
      }
      if (entries.some(({ target }) => target !== secondLook.target)) {
        secondLook.request();
      }
      if (!this.#placed) {
        this.#didCommit();
        return;
      }
      this.position.settle();
      const next = `${viewport.clientWidth}:${viewport.clientHeight}`;
      if (viewport.clientHeight && size !== next) {
        const resized = size !== "";
        size = next;
        if (resized) {
          this.#positionRail.sync();
          this.callbacks.onViewportResize?.();
        }
      }
    });
    this.#observer.observe(viewport);
    this.#observer.observe(this.#inner);
    this.#observer.observe(secondLook.root);
    this.#observer.observe(secondLook.target);
    this.#detach = () => {
      stopInput();
      stopNestedScroll();
      secondLook.root.remove();
      this.#secondLook = null;
      this.position.detach();
    };
  }

  #input() {
    const { position, callbacks } = this;
    return {
      get touching() {
        return position.touching;
      },
      set touching(touching: boolean) {
        position.touching = touching;
      },
      onInput: (event: Event) => {
        this.cancelScroll();
        position.readerInput(event);
        if (
          event instanceof WheelEvent &&
          event.deltaY < 0 &&
          this.#viewport &&
          this.#viewport.scrollHeight <= this.#viewport.clientHeight
        ) {
          callbacks.onReaderScroll?.("lock");
        }
      },
      onReaderScroll: (towardEnd?: boolean) => callbacks.onReaderScroll?.(towardEnd),
      onRequestEnd: callbacks.onRequestEnd,
      onRequestStart: () => {
        callbacks.onRequestStart?.();
        this.#restore({ scrollTop: 0, anchorToEnd: false }, undefined, resolveScrollBehavior());
      },
      onTouchEnd: () => position.touchEnded(),
      onScroll: (event: Event) => this.#onScroll(event),
    };
  }

  #onScroll(event: Event): void {
    const viewport = this.#viewport;
    if (!viewport || event.target !== viewport) {
      return;
    }
    const offset = this.position.scrolled();
    if (!offset) {
      return;
    }
    const { delta, programmatic, leavesEnd } = offset;
    if (leavesEnd) {
      this.position.readerInput();
      this.callbacks.onReaderScroll?.(false);
    }
    this.position.settle();
    this.#programmatic = programmatic;
    if (delta && !programmatic) {
      this.searchReturn.readerMoved();
    }
    publishTranscriptScroll(viewport, {
      type: "offset",
      delta,
      scrolling: true,
      touching: this.position.touching,
      programmatic: this.isProgrammaticScroll,
    });
    this.callbacks.onNativeScroll?.(event);
    this.#programmatic = false;
  }

  readonly #captureInteraction = (event: Event) => {
    const control =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("button[aria-expanded], button[aria-pressed], summary")
        : null;
    if (
      control?.closest(".chat-virtual-row") &&
      !control.closest("openclaw-message-reaction-picker, [popover]") &&
      !control.matches(
        '[aria-haspopup], .chat-footer-btn, .code-block-json-mode[aria-pressed="true"]',
      ) &&
      !(
        control.tagName === "SUMMARY" &&
        event.target instanceof Element &&
        event.target.closest("a[href]")
      )
    ) {
      this.cancelScroll();
      this.position.holdControl(control);
    }
  };

  #recordFocus(target: EventTarget | null): void {
    const row =
      target instanceof Element && this.#inner?.contains(target)
        ? target.closest<HTMLElement>(".chat-virtual-row[data-virtual-row-key]")
        : null;
    this.#focusedRowKey = row?.dataset.virtualRowKey ?? null;
  }

  #retainedIndex(): number | null {
    const index = this.#rowIndexes.get(this.#focusedRowKey ?? "");
    return index === undefined || this.#window.contains(index) ? null : index;
  }

  #retainedOffset(): number {
    const index = this.#retainedIndex();
    const header = this.#window.current.start === 0 ? this.#headerHeight : 0;
    return index === null ? 0 : header + this.#window.offsetOf(index);
  }

  #mountedKeys(): string[] {
    const { rows } = this.#window;
    return rows
      .filter((row, index) => this.#window.contains(index) || row.key === this.#focusedRowKey)
      .map((row) => row.key);
  }

  #leavingAppRows(): HTMLElement[] {
    const mounted = new Set(this.#mountedKeys());
    const apps = this.#inner ? findMcpAppUnmountTargets([this.#inner]) : [];
    const rows = apps.flatMap((app) => app.closest<HTMLElement>(".chat-virtual-row") ?? []);
    return [...new Set(rows)].filter((row) => !mounted.has(row.dataset.virtualRowKey ?? ""));
  }

  #repaint(): boolean {
    const { current } = this.#window;
    this.#paint?.();
    this.renderer.commit();
    return current === this.#window.current;
  }

  #updateWindow(moving: boolean): boolean {
    const viewport = this.scrollElement;
    if (!viewport?.clientHeight || !this.#inner || !this.#placed) {
      return false;
    }
    this.#frameWork = true;
    if (this.renderer.committing || this.#advance()) {
      return true;
    }
    const step = this.#window.update({
      viewport,
      content: this.#inner,
      following: this.position.following,
      moving,
    });
    if (!step) {
      const retainedOffset = this.#retainedOffset();
      if (retainedOffset !== this.#paintedRetainedOffset) {
        this.#paintedRetainedOffset = retainedOffset;
        this.#repaint();
        return true;
      }
      this.#frameWork = false;
      return false;
    }
    if (step.direction) {
      this.#steps = {
        direction: step.direction,
        reach: step.reach,
        until: performance.now() + step.budget,
        first: true,
      };
    }
    if (step.moved) {
      this.#repaint();
    } else {
      this.#extend();
    }
    return true;
  }

  #advance(): boolean {
    const viewport = this.scrollElement;
    if (!viewport?.clientHeight || this.#extend()) {
      return true;
    }
    this.#reach();
    if (!this.renderer.committing) {
      this.#mountSkipped(viewport);
    }
    return this.renderer.committing;
  }

  #extend(): boolean {
    const steps = this.#steps;
    if (
      steps &&
      !this.#target &&
      (steps.first ||
        (performance.now() < steps.until && !this.#window.reached(steps.direction, steps.reach))) &&
      this.#window.extend(steps.direction)
    ) {
      steps.first = false;
      return this.#repaint();
    }
    this.#steps = null;
    return false;
  }

  #mountSkipped(viewport: HTMLElement): void {
    const content = this.#inner;
    if (!content || this.position.gliding) {
      this.#skipped = null;
      return;
    }
    const placing = this.#skipped;
    if (placing) {
      const target = this.#rowElement(placing.rowKey);
      if (target && this.#fillAround(viewport, target)) {
        return;
      }
      this.#skipped = null;
      if (target) {
        this.position.holdRow(target, placing.top);
      }
      return;
    }
    this.position.compensate();
    const view = viewport.getBoundingClientRect().top;
    if (this.#stopAtStart(view)) {
      return;
    }
    const skipped = content.getBoundingClientRect().top - view;
    if (skipped <= 0 || !this.#window.current.start) {
      return;
    }
    if (skipped <= ADJACENT_SCREENS * viewport.clientHeight) {
      this.#window.measure(content);
      if (this.#window.cover(skipped, viewport.clientHeight)) {
        this.#repaint();
      }
      return;
    }
    this.#mountPlace(this.#window.rowAbove(skipped));
  }

  #mountPlace(place: { rowKey: string; top: number } | undefined): void {
    if (place) {
      this.#window.moveTo(this.#rowIndexes.get(place.rowKey) ?? 0);
      this.#skipped = this.#repaint() ? place : null;
    }
  }

  #stopAtStart(view: number): boolean {
    const hit = this.position.takeStartHit();
    if (this.position.following) {
      return false;
    }
    const first = this.#rowAtOffset(0);
    if (this.#window.current.start) {
      if (hit) {
        this.#mountPlace(first);
      }
      return hit;
    }
    const row = first && this.#rowElement(first.rowKey);
    if (row && (hit || row.getBoundingClientRect().top - view > first.top + 1)) {
      this.position.holdRow(row, first.top);
    }
    return true;
  }

  #fillAround(viewport: HTMLElement, row: HTMLElement): boolean {
    const content = this.#inner;
    if (!content) {
      return false;
    }
    const screen = viewport.clientHeight;
    const list = content.getBoundingClientRect();
    const bounds = row.getBoundingClientRect();
    if (bounds.top - list.top < screen && this.#window.extend("up") && this.#repaint()) {
      return true;
    }
    const { end, tail } = this.#window.current;
    const bottom =
      end < tail
        ? (transcriptGap(content)?.getBoundingClientRect().top ?? list.bottom)
        : list.bottom;
    return (
      Number(row.dataset.index) < end &&
      bottom - bounds.bottom < screen &&
      this.#window.extend("down") &&
      this.#repaint()
    );
  }

  #place(): boolean {
    const viewport = this.scrollElement;
    if (!viewport?.clientHeight || !this.#inner) {
      return false;
    }
    if (this.#placed) {
      return true;
    }
    const { saved } = this;
    if (saved && !this.#window.rows.length && !this.layout.ready) {
      return false;
    }
    if (saved && !this.layout.ready && !this.#rowIndexes.has(saved.rowKey ?? "")) {
      return false;
    }
    if (!saved && !this.#window.rows.length && !this.layout.ready) {
      return false;
    }
    if (!saved && this.#deferReveal()) {
      return false;
    }
    if (
      this.#inner.offsetHeight < viewport.clientHeight &&
      this.#window.extend("up") &&
      this.#repaint()
    ) {
      return false;
    }
    const gutter = this.#positionRail.read();
    this.#placed = true;
    this.position.fitBox();
    this.#positionRail.sync(gutter);
    this.saved = null;
    if (saved && this.#window.rows.length) {
      this.#restore(saved, this.onSavedSettled);
    }
    this.messageElements.applyInitialLayout();
    this.renderer.syncInitialPosition();
    this.invalidate();
    return true;
  }

  #deferReveal(): boolean {
    if (this.#revealFrame === "done" || !this.canFollowEnd || !this.#window.rows.length) {
      return false;
    }
    if (this.#revealFrame === null) {
      if (!this.callbacks.deferInitialReveal?.()) {
        this.#revealFrame = "done";
        return false;
      }
      this.#revealFrame = requestAnimationFrame(() => {
        this.#revealFrame = "done";
        this.#didCommit();
      });
    }
    return true;
  }

  #restore(
    position: ChatSessionScrollPosition,
    onSettled?: (position: ChatSessionScrollPosition) => void,
    behavior: ScrollBehavior = "auto",
  ): void {
    if (this.#inner) {
      this.#window.measure(this.#inner);
    }
    const place =
      position.rowKey && this.#rowIndexes.has(position.rowKey)
        ? { rowKey: position.rowKey, top: position.rowTop ?? 0 }
        : this.#rowAtOffset(position.scrollTop);
    if (!place) {
      onSettled?.({ scrollTop: 0, anchorToEnd: true });
      return;
    }
    this.#jump({
      rowKey: () => place.rowKey,
      find: () => this.#rowElement(place.rowKey),
      top: place.top,
      behavior,
      attempts: 0,
      settled: () => {
        const atEnd = this.position.endDistance <= CHAT_TRANSCRIPT_END_THRESHOLD_PX;
        onSettled?.({
          scrollTop: this.scrollElement?.scrollTop ?? 0,
          anchorToEnd: atEnd,
          rowKey: place.rowKey,
          rowTop: place.top,
        });
        this.callbacks.onReaderScroll?.();
      },
    });
  }

  #rowAtOffset(scrollTop: number) {
    const padding = Number.parseFloat(this.scrollElement?.style.paddingTop ?? "") || 0;
    return this.#window.rowAt(scrollTop - padding - this.#headerHeight);
  }

  #clearJump(): void {
    this.#target = null;
  }

  #jump(target: JumpTarget): void {
    this.position.stop();
    this.#target = target;
    if (this.#placed) {
      this.#reach();
    }
  }

  #rowElement(key: string): HTMLElement | undefined {
    for (const row of this.#inner?.children ?? []) {
      if (
        row instanceof HTMLElement &&
        row.dataset.virtualRowKey === key &&
        !row.dataset.retained
      ) {
        return row;
      }
    }
    return undefined;
  }

  #reach(): void {
    if (!this.#reaching && this.#target) {
      this.#reaching = true;
      try {
        this.#moveToTarget(this.#target);
      } finally {
        this.#reaching = false;
      }
    }
  }

  #moveToTarget(target: JumpTarget): void {
    const viewport = this.scrollElement;
    const content = this.#inner;
    const rowKey = target.rowKey();
    const index = this.#rowIndexes.get(rowKey ?? "");
    if (
      this.position.gliding ||
      !viewport?.clientHeight ||
      !content ||
      !rowKey ||
      index === undefined
    ) {
      return;
    }
    if (!this.#window.contains(index)) {
      this.#window.moveTo(index);
      this.#repaint();
      return;
    }
    const row = this.#rowElement(rowKey);
    const element =
      target.find() ?? (target.attempts++ < LAZY_ROW_FRAMES ? undefined : this.#rowElement(rowKey));
    if (!row || !element) {
      this.position.schedule();
      return;
    }
    if (this.#fillAround(viewport, row)) {
      return;
    }
    this.position.fitBox();
    target.found?.(element);
    this.position.glideTo(
      () => this.position.place(element, target.top),
      target.behavior,
      () => {
        if (this.#target === target) {
          this.#target = null;
          this.position.landed(element, target.top);
          target.settled();
        }
      },
    );
  }
}
