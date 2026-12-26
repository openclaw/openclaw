import { Virtualizer } from "@tanstack/virtual-core";
import type { ApplicationContext } from "../../../app/context.ts";
import { createMcpAppUnmountGate } from "../../../components/mcp-app-unmount.ts";
import { cancelLayout, scheduleLayout } from "../../../lib/layout-frame.ts";
import type { PresentationValue } from "../../../lib/presentation.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import type { AssistantMessageExpansionState } from "../chat-message-recovery.ts";
import type { ChatScrollToEndOptions } from "../scroll.ts";
import { SIDEBAR_GEOMETRY_COMMIT_EVENT } from "../sidebar-layout.ts";
import { ChatMessageEntryAnimations } from "./chat-message-entry.ts";
import { ChatMessageReveal } from "./chat-message-reveal.ts";
import {
  TranscriptAnnouncementState,
  type TranscriptAnnouncement,
} from "./chat-transcript-announcement.ts";
import { TranscriptEndAnchor } from "./chat-transcript-end-anchor.ts";
import {
  initialTranscriptRect,
  isTranscriptRangeCommitted,
  createPositionRailGutter,
  transcriptRowLayoutHeight,
} from "./chat-transcript-geometry.ts";
import { commitTranscriptRows, reconcileTranscriptHeaderMargin } from "./chat-transcript-header.ts";
import { TranscriptInitialRange } from "./chat-transcript-initial-range.ts";
import { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import { ChatTranscriptRenderer } from "./chat-transcript-layout-solid.tsx";
import type { TranscriptContent, TranscriptRow } from "./chat-transcript-layout.ts";
import { createTranscriptMessageElements } from "./chat-transcript-message-elements.ts";
import {
  isTranscriptMaintenanceScroll,
  isTranscriptProgrammaticScroll,
  observeTranscriptOffset,
  scrollTranscriptOffset,
  scrollTranscriptToEnd,
  TranscriptOffsetState,
} from "./chat-transcript-offset-observer.ts";
import { activeTranscriptMessageId } from "./chat-transcript-position.ts";
import { leavingTranscriptMcpAppRows, previewTranscriptRowKeys } from "./chat-transcript-range.ts";
import { TranscriptReadingPosition } from "./chat-transcript-reading-position.ts";
import { TranscriptRowRefs } from "./chat-transcript-row-refs.ts";
import type { ChatSessionScrollPosition } from "./chat-transcript-scroll-events.ts";
import {
  applyPendingScrollOffset,
  type TranscriptScrollRestoreHost,
} from "./chat-transcript-scroll-restore.ts";
import { TranscriptSearchReturn } from "./chat-transcript-search-return.ts";
import {
  CHAT_TRANSCRIPT_ESTIMATED_ROW_PX,
  CHAT_TRANSCRIPT_OVERSCAN,
  createTranscriptPresentation,
  type ChatTranscriptSession,
  type TranscriptCallbacks,
  type TranscriptMessageTarget,
  type TranscriptHeader,
  type TranscriptRenderSnapshot,
  type TranscriptProjectionSource,
} from "./chat-transcript-session.ts";
import { TranscriptViewportRect } from "./chat-transcript-viewport-rect.ts";

export class ChatSessionVirtualizerHost implements ChatTranscriptSession {
  readonly renderer = new ChatTranscriptRenderer();
  readonly offsetState = new TranscriptOffsetState();
  readonly entryAnimations = new ChatMessageEntryAnimations();
  readonly messageElements = createTranscriptMessageElements(
    this.entryAnimations.refFor,
    (indicator) => this.#position.holdIndicator(indicator),
  );
  expandedAssistantMessages = new Map<string, AssistantMessageExpansionState>();
  readonly #positionRail: ReturnType<typeof createPositionRailGutter>;
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLElement>;
  readonly #viewportRect: TranscriptViewportRect;
  readonly #presentation: ReturnType<typeof createTranscriptPresentation>;
  #cleanupVirtualizer?: () => void;
  #threadInnerElement: HTMLDivElement | null = null;
  connected = false;
  headerHeight = 0;
  #appliedHeaderHeight = 0;
  readonly initialRange: TranscriptInitialRange;
  readonly #endAnchor = new TranscriptEndAnchor(
    (fn) => this.canFollowEnd && this.renderer.queueAfterCommit(fn),
  );
  #lastContentSize: number | null = null;
  readonly #recordEndLayoutCorrection = (before: number, after: number) => {
    this.#endAnchor.recordLayoutCorrection(before, after);
    this.#scheduleEndReconcile();
  };
  readonly layout = new TranscriptLayoutOwner(this.#recordEndLayoutCorrection);
  readonly #followEnd = (behavior = this.offsetState.scrollCommand?.behavior ?? "auto") =>
    this.scrollToEnd({ source: "auto", behavior });
  readonly #reconcilePosition = () => {
    const { offsetState } = this;
    if (this.connected) {
      this.#position.reconcile();
      this.#commitComposerResize(true);
      if (!this.initialRange.pending) {
        const held = offsetState.pendingScrollOffset !== null || offsetState.touchActive;
        this.#endAnchor.reconcile(this.scrollElement, this.canFollowEnd, held, this.#followEnd);
      }
    }
  };
  readonly #scrollRestoreHost: TranscriptScrollRestoreHost;
  readonly #messageReveal = new ChatMessageReveal(this.messageElements.elements, this.renderer);
  get scrollElement(): HTMLDivElement | null {
    const parent = this.#threadInnerElement?.parentElement;
    const viewport = parent?.classList.contains("chat-thread-content")
      ? parent.parentElement
      : parent;
    return this.connected && viewport instanceof HTMLDivElement && viewport.isConnected
      ? viewport
      : null;
  }
  get contentElement(): HTMLDivElement | null {
    return this.#threadInnerElement;
  }
  #scrollElementAttachQueued = false;
  readonly scrollElementRef = (element?: Element) => {
    this.#threadInnerElement = element instanceof HTMLDivElement ? element : null;
    if (this.#scrollElementAttachQueued) {
      return;
    }
    this.#scrollElementAttachQueued = true;
    queueMicrotask(() => {
      this.#scrollElementAttachQueued = false;
      this.renderer.connect();
      if (this.connected && this.virtualizer.scrollElement !== this.scrollElement) {
        this.layout.connect(this.scrollElement, this.callbacks);
        const { _willUpdate: updateVirtualizer } = this.virtualizer;
        updateVirtualizer();
        this.invalidate();
      }
    });
  };
  readonly #rowRefs: TranscriptRowRefs;
  readonly #position = new TranscriptReadingPosition(this);
  readonly #captureInteractionResize = (event: Event) => {
    const control =
      event.target instanceof Element
        ? event.target.closest(
            "button[aria-expanded]:not([aria-haspopup]):not(.chat-footer-btn), button[aria-pressed]:not([aria-haspopup]):not(.chat-footer-btn), summary",
          )
        : null;
    const nestedLink =
      control?.tagName === "SUMMARY" && event.target instanceof Element
        ? event.target.closest("a[href]")
        : null;
    if (
      !control ||
      control.closest("openclaw-message-reaction-picker, [popover]") ||
      control.matches('.code-block-json-mode[aria-pressed="true"]') ||
      (nestedLink && control.contains(nestedLink))
    ) {
      return;
    }
    const row = control.closest<HTMLElement>(".chat-virtual-row");
    if (!row) {
      return;
    }
    this.layout.rowLayout?.invalidateRow(row.dataset.virtualRowKey);
    this.cancelScroll();
    this.searchReturn.clear();
    this.#position.pin(control);
    this.#lastContentSize = this.virtualizer.getTotalSize() + this.headerHeight;
    this.callbacks.onReaderScroll?.("lock");
  };
  readonly #handleGeometryCommit = (ev: Event) => {
    this.#position.reconcile();
    this.#viewportRect.commit(!(ev instanceof CustomEvent) || ev.detail?.widthChanged !== false);
  };
  #rowKeys: readonly string[] = [];
  #measuringRows = false;
  #acceptedRows: readonly TranscriptRow[] | null = null;
  readonly searchReturn = new TranscriptSearchReturn(
    this.messageElements.elements,
    ({ messageKey, rowKey, top }) => {
      this.cancelScroll();
      this.#position.pinMessage(messageKey, rowKey, top);
    },
  );
  #renderPreviousRows: (() => HTMLDivElement) | null = null;
  readonly #announcement = new TranscriptAnnouncementState();
  readonly #mcpAppUnmountGate: ReturnType<typeof createMcpAppUnmountGate>;

  constructor(
    private readonly invalidate: () => void,
    initialOffset: number | null = null,
    onInitialOffsetSettled?: (position: ChatSessionScrollPosition) => void,
    private readonly callbacks: TranscriptCallbacks = {},
  ) {
    this.initialRange = new TranscriptInitialRange(
      initialOffset,
      () => this.virtualizer,
      (...range) => this.#position.extractRange(...range),
      invalidate,
      this.layout.rowMinimum,
      () => this.connected && this.renderer.isPresented(),
      (effect) => this.renderer.queueAfterCommit(effect),
      () => this.#presentation.measureRowsWithoutScrollAdjustment(),
      this.#position.rowsMeasured,
      (index, mode) => this.renderer.prewarmRow(index, mode),
      () => !this.offsetState.touchActive || !this.followsEnd,
    );
    this.#mcpAppUnmountGate = createMcpAppUnmountGate(invalidate);
    this.#positionRail = createPositionRailGutter(
      () => this.scrollElement,
      () => this.#threadInnerElement,
    );
    this.#viewportRect = new TranscriptViewportRect({
      getScrollElement: () => this.scrollElement,
      getHeaderHeight: () => this.#appliedHeaderHeight - this.layout.rowShift,
      positionRail: this.#positionRail,
      commitComposerResize: () => this.#commitComposerResize(true),
      measureConnectedRows: () => this.#presentation.measureRows(),
      queueRowMeasure: () => this.#presentation.queueRowMeasure(),
      onViewportResize: () => {
        this.#scheduleEndReconcile();
        this.callbacks.onViewportResize?.();
      },
      layout: this.layout,
      invalidate,
    });
    this.virtualizer = new Virtualizer({
      onChange: (view, sync) => {
        if (this.#measuringRows) {
          return;
        }
        const redraw = view.isScrolling && this.isPositionSettled && !this.searchReturn.hasPrepend;
        const { contentElement: inner, headerHeight: top, offsetState } = this;
        const moved = redraw && inner && this.layout.commitRange(inner, view.getTotalSize() + top);
        const defer = redraw && !(moved || this.canFollowEnd || offsetState.hasPendingCommand);
        this.#presentation.commitChange(
          () => (redraw ? (this.#renderPreviousRows ?? invalidate) : invalidate)(),
          offsetState.measuringOffset || (defer && !sync),
        );
        this.#scheduleEndReconcile(view.getTotalSize() + top - this.layout.rowShift);
        if (offsetState.scrollCommand?.target !== "end") {
          this.#position.syncVirtual();
        }
        this.#position.queueReconcile();
        const nextSize = view.getTotalSize() + top;
        const prevSize = this.#lastContentSize;
        this.#lastContentSize = nextSize;
        if (
          !this.canFollowEnd &&
          !this.initialRange.pending &&
          prevSize !== null &&
          prevSize !== nextSize
        ) {
          this.callbacks.onViewportResize?.();
        }
        if (!view.isScrolling) {
          this.#position.settle();
        }
      },
      count: 0,
      getScrollElement: () => this.scrollElement,
      estimateSize: (index) =>
        this.#acceptedRows?.[index]?.estimatedSize ?? CHAT_TRANSCRIPT_ESTIMATED_ROW_PX,
      initialRect: initialTranscriptRect(),
      initialOffset: initialOffset ?? Number.MAX_SAFE_INTEGER,
      anchorTo: "start",
      scrollToFn: (offset, options, instance) =>
        options.behavior === undefined &&
        !this.initialRange.pending &&
        !this.offsetState.hasPendingCommand
          ? this.followsEnd
            ? this.#scheduleEndReconcile()
            : this.#position.queueReconcile()
          : scrollTranscriptOffset(
              this.offsetState,
              this,
              this.headerHeight,
              offset,
              options,
              instance,
            ),
      observeElementRect: this.#viewportRect.observe,
      observeElementOffset: (instance, callback) =>
        observeTranscriptOffset(
          {
            state: this.offsetState,
            getScrollElement: () => this.scrollElement,
            hasPrepend: () => this.searchReturn.hasPrepend,
            readerMoved: () => this.searchReturn.readerMoved(),
            releaseAnchor: () => this.#position.release(),
            pinMessage: ({ messageKey, rowKey, top }) =>
              this.#position.pinMessage(messageKey, rowKey, top),
            motionSettled: () => this.#position.settle(),
            endAnchor: this.#endAnchor,
            canFollowEnd: () => this.canFollowEnd,
            isProgrammaticScroll: () => this.isProgrammaticScroll,
            cancelScroll: (preserveEnd) => this.cancelScroll(preserveEnd),
            onLayoutCorrection: this.#recordEndLayoutCorrection,
            invalidate,
            onOffset: (delta) => delta && this.initialRange.recordReaderMovement(delta),
            onComposerLayout: (changed) => this.#commitComposerResize(changed),
            onReaderScroll: (towardEnd) => this.callbacks.onReaderScroll?.(towardEnd),
            onRequestEnd: callbacks.onRequestEnd,
            onNativeScroll: (event) => {
              this.#presentation.flushChange();
              this.#position.onScroll();
              callbacks.onNativeScroll?.(event);
            },
            onNestedScroll: (target) => {
              this.#position.refreshNestedScroll(target);
            },
          },
          instance,
          callback,
        ),
      measureElement: (element, entry) => this.#presentation.measureElement(element, entry),
      useAnimationFrameWithResizeObserver: true,
      rangeExtractor: (range) => this.initialRange.extract(range),
      scrollEndThreshold: -1,
      overscan: CHAT_TRANSCRIPT_OVERSCAN,
    });
    this.virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;
    const syncOffset = () => this.initialRange.reading && this.offsetState.syncNativeOffset?.(true);
    this.#presentation = createTranscriptPresentation(
      () => this.scrollElement,
      this.virtualizer,
      () => this.#rowRefs.elements,
      syncOffset,
      this.layout.measureRow,
    );
    this.#rowRefs = new TranscriptRowRefs(this.virtualizer, {
      isCurrentRow: (element, key) =>
        this.initialRange.rowIndexes.has(key) && this.contentElement?.contains(element) === true,
      beforeMeasure: syncOffset,
      onMount: () => this.#queueLayout(),
      rows: this.#position,
    });
    this.#scrollRestoreHost = {
      offsetState: this.offsetState,
      virtualizer: this.virtualizer,
      getScrollElement: () => this.scrollElement,
      isContentReady: () => this.layout.ready,
      getRowCount: () => this.#rowKeys.length,
      isConnected: () => this.connected,
      onReaderScroll: () => {
        this.#endAnchor.cancelComposerResize();
        this.#endAnchor.recordViewport(this.scrollElement);
        if (this.initialRange.pending) {
          this.initialRange.finish();
          this.invalidate();
        }
        this.callbacks.onReaderScroll?.();
      },
    };
    if (initialOffset !== null) {
      this.offsetState.pendingScrollOffset = {
        offset: initialOffset,
        stableFrames: 0,
        zeroMaxFrames: 0,
        onSettled: onInitialOffsetSettled,
      };
    }
  }

  get liveAnnouncement() {
    return this.#announcement.current;
  }

  #stopGeometry?: () => void;

  connect(): void {
    if (this.connected) {
      return;
    }
    this.connected = true;
    this.renderer.connect();
    const target = this.callbacks.geometryEventTarget;
    this.#stopGeometry =
      target && listen(target, SIDEBAR_GEOMETRY_COMMIT_EVENT, this.#handleGeometryCommit);
    const { _didMount: mountVirtualizer } = this.virtualizer;
    this.#cleanupVirtualizer = mountVirtualizer();
    if (this.offsetState.pendingScrollOffset) {
      this.invalidate();
    }
  }

  syncViewportGeometry(): void {
    this.layout.sync();
    this.#viewportRect.sync();
  }

  #commitComposerResize(changed: boolean): void {
    const correction = this.#endAnchor.commitComposerResize(
      this.scrollElement,
      changed,
      this.canFollowEnd,
      this.offsetState.pendingScrollOffset !== null ||
        (this.offsetState.scrollCommand?.target ?? "end") !== "end" ||
        this.offsetState.touchActive,
    );
    if (correction?.resumeFollow) {
      this.callbacks.onReaderScroll?.(true);
    }
  }

  readonly #scheduleEndReconcile = (contentSize?: number) =>
    this.connected && this.#endAnchor.scheduleReconcile(this.#reconcilePosition, contentSize);

  update(): void {
    if (this.#threadInnerElement) {
      this.renderer.commit();
    } else if (this.connected) {
      this.#didCommit();
    }
  }

  readonly #didCommit = () => {
    this.entryAnimations.didCommit();
    this.layout.connect(this.scrollElement, this.callbacks);
    this.#positionRail.update();
    const { _willUpdate: updateVirtualizer } = this.virtualizer;
    updateVirtualizer();
    this.#rowRefs.observeConnected();
    this.searchReturn.commitSearchReturn(this.callbacks.onRequestEnd ?? this.#followEnd);
    this.#position.queueReconcile();
    if (!this.initialRange.pending || (this.layout.ready && this.#rowKeys.length === 0)) {
      applyPendingScrollOffset(this.#scrollRestoreHost);
      if (this.initialRange.pending) {
        this.initialRange.finish();
        this.renderer.syncInitialPosition();
      }
    }
    this.#queueLayout();
    this.initialRange.didCommit();
    this.layout.persistRows(this.virtualizer, this.initialRange.pending);
  };

  refreshCandidateRange(): void {
    this.initialRange.refresh();
    this.invalidate();
  }

  measureMountedRows(): void {
    const { virtualizer, layout } = this;
    if (this.initialRange.pending) {
      return;
    }
    const remeasure = virtualizer.isScrolling && this.#position.ownsReader;
    const measurements = [];
    for (const { index, key, size } of virtualizer.getVirtualItems()) {
      const row = virtualizer.elementsCache.get(key);
      if (
        !row?.isConnected ||
        (!remeasure && virtualizer.itemSizeCache.has(key)) ||
        layout.rowHeights.get(row) === size ||
        row.offsetHeight === size
      ) {
        continue;
      }
      const height = transcriptRowLayoutHeight(row);
      layout.rowHeights.set(row, height);
      if (Math.abs(height - size) >= 0.01) {
        measurements.push({ index, height });
      }
    }
    if (measurements.length) {
      const visibleStart = virtualizer.range?.startIndex ?? 0;
      const holdsEnd =
        !this.offsetState.touchActive &&
        this.followsEnd &&
        measurements.every(({ index }) => index < visibleStart);
      this.#measuringRows = true;
      for (const { index, height } of measurements) {
        virtualizer.resizeItem(index, height);
      }
      this.#measuringRows = false;
      virtualizer.options.onChange(virtualizer, false);
      this.#renderPreviousRows?.();
      if (holdsEnd) {
        this.#position.holdEnd();
      }
    }
  }

  disconnect(): void {
    this.initialRange.disconnect();
    this.renderer.disconnect(() => this.connected);
    this.layout.disconnect();
    this.#endAnchor.disconnect();
    this.#lastContentSize = null;
    this.entryAnimations.disconnect();
    this.expandedAssistantMessages.clear();
    this.expandedAssistantMessages = new Map();
    this.offsetState.scrollCommand = null;
    this.searchReturn.clear();
    this.offsetState.touching = false;
    this.offsetState.touchScrolling = false;
    this.#position.reset();
    this.#renderPreviousRows = null;
    this.#messageReveal.clear();
    cancelLayout(this.#scrollRestoreHost);
    cancelLayout(this.#completeLayout);
    this.#threadInnerElement = null;
    this.connected = false;
    this.#stopGeometry?.();
    this.#stopGeometry = undefined;
    this.#positionRail.disconnect();
    this.#cleanupVirtualizer?.();
    this.#cleanupVirtualizer = undefined;
    this.#presentation.disconnect();
    queueMicrotask(() => {
      if (!this.connected) {
        this.#acceptedRows = null;
        this.initialRange.releaseRows();
      }
    });
  }

  dispose(): void {
    this.disconnect();
    Object.assign(this.layout, { rows: [], rowLayout: undefined });
    this.renderer.dispose();
    this.messageElements.dispose();
    this.#rowRefs.clear();
    this.#rowKeys = [];
    this.#acceptedRows = null;
    this.initialRange.releaseRows();
    this.initialRange.rowIndexes.clear();
    this.#messageReveal.resetRows();
    this.searchReturn.reset();
    this.#position.focusedRowKey = null;
    this.offsetState.pendingScrollOffset = null;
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
    this.offsetState.renderedTouchActive = this.offsetState.touchActive;
    if (
      this.searchReturn.hasPrepend &&
      (this.offsetState.touchActive || this.virtualizer.isScrolling) &&
      !this.offsetState.hasPendingCommand &&
      this.#renderPreviousRows
    ) {
      return this.#renderPreviousRows();
    }
    return this.#renderCommittedRows(
      {
        rows,
        renderRow,
        announcement,
        announce,
        header,
        messageRows: this.#messageReveal.candidate.byId,
        renderKeyRows: this.#messageReveal.candidate.byKey,
        entryKeys: this.entryAnimations.projectedKeys,
        presented,
        applicationContext,
      },
      true,
    );
  }

  #renderCommittedRows<T>(
    snapshot: TranscriptRenderSnapshot<T>,
    capturePrepend: boolean,
  ): HTMLDivElement {
    this.#presentation.cancelChange();
    const { rows, renderRow, header, messageRows, renderKeyRows } = snapshot;
    const rowModelChanged =
      rows !== this.#acceptedRows &&
      (rows.length !== this.#rowKeys.length ||
        rows.some((row, index) => row.key !== this.#rowKeys[index]));
    const nextKeys = rowModelChanged ? rows.map((row) => row.key) : this.#rowKeys;
    const nextRowKeys = rowModelChanged
      ? nextKeys
      : this.virtualizer.getVirtualItems().map(({ index }) => rows[index]!.key);
    return this.#mcpAppUnmountGate.render(
      nextRowKeys,
      () => {
        this.entryAnimations.sync(
          snapshot.entryKeys,
          snapshot.announce && !this.offsetState.pendingScrollOffset,
        );
        this.#acceptedRows = rows;
        this.#messageReveal.committed = { byId: messageRows, byKey: renderKeyRows };
        this.#position.remap(renderKeyRows, nextKeys, rows);
        this.layout.rows = rows;
        this.#renderPreviousRows = () => this.#renderCommittedRows(snapshot, false);
        if (capturePrepend) {
          this.searchReturn.commit(renderKeyRows);
        }
        if (rowModelChanged || this.headerHeight !== (header?.height ?? 0)) {
          this.#scheduleEndReconcile();
        }
        this.headerHeight = header?.height ?? 0;
        if (rowModelChanged || this.searchReturn.returningReader) {
          this.#rowKeys = nextKeys;
          this.initialRange.updateRows(rows);
          const headerDelta = this.headerHeight - this.#appliedHeaderHeight;
          this.#appliedHeaderHeight = this.headerHeight;
          const extractRange = this.initialRange.extract.bind(this.initialRange);
          commitTranscriptRows(this.virtualizer, nextKeys, headerDelta, extractRange);
        } else {
          this.#appliedHeaderHeight = reconcileTranscriptHeaderMargin(
            this.virtualizer,
            this.headerHeight,
            this.#appliedHeaderHeight,
            this.#position.ownsReader,
          );
        }
        this.#announcement.sync(snapshot.announcement, snapshot.announce);
        this.initialRange.acceptRows(rows);
        return this.renderer.render({
          applicationContext: snapshot.applicationContext,
          messageElements: this.messageElements,
          layout: this.layout,
          headerHeight: this.headerHeight,
          presented: snapshot.presented,
          initialPositionPending: () => this.initialRange.pending,
          onCommit: () => this.connected && this.#didCommit(),
          rows,
          getContent: this.renderer.contentFor(rows, renderRow),
          virtualizer: this.virtualizer,
          header: header?.content ?? null,
          scrollElementRef: this.scrollElementRef,
          captureInteractionResize: this.#captureInteractionResize,
          measureRowRefFor: (key) => this.#rowRefs.forKey(key),
        });
      },
      () =>
        leavingTranscriptMcpAppRows(this.#threadInnerElement, () =>
          rowModelChanged
            ? previewTranscriptRowKeys(this.virtualizer, rows, [
                this.#position.focusedRowKey,
                ...this.initialRange.retainedRowKeys,
              ])
            : new Set(nextRowKeys),
        ),
      {
        afterCommit: (effect) => void this.renderer.afterCommit(effect),
      },
      // SAFETY: Both gate branches return this session's Solid root while MCP views retire.
    ) as HTMLDivElement;
  }

  get isMaintenanceScroll(): boolean {
    return (
      (this.offsetState.scrollCommand?.target === "end" && this.canFollowEnd) ||
      (this.#endAnchor.isResizeAnchor(this.scrollElement) && this.canFollowEnd) ||
      isTranscriptMaintenanceScroll(this.offsetState, this.scrollElement)
    );
  }

  get isProgrammaticScroll(): boolean {
    return isTranscriptProgrammaticScroll(this.offsetState, this.scrollElement);
  }

  get hasMessageRows(): boolean {
    return this.#acceptedRows?.some((row) => row.kind === "item") ?? false;
  }

  get observedScrollTop(): number | null {
    return this.offsetState.readNativeOffset?.() ?? null;
  }

  get isPositionSettled(): boolean {
    return this.layout.ready && !this.initialRange.pending && !this.offsetState.pendingScrollOffset;
  }

  get followsEnd(): boolean {
    return this.canFollowEnd && this.#endAnchor.holdsEnd(this.scrollElement);
  }

  get canFollowEnd(): boolean {
    const command = this.offsetState.scrollCommand;
    return (!command || command.target === "end") && (this.callbacks.canFollowEnd?.() ?? true);
  }

  scrollToEnd({ source = "manual", behavior = "auto" }: ChatScrollToEndOptions = {}): boolean {
    if (source !== "auto") {
      this.searchReturn.setSearchReturn();
      this.initialRange.finish(true);
    } else if (this.offsetState.pendingScrollOffset || !this.canFollowEnd) {
      return false;
    }
    scrollTranscriptToEnd(
      this.offsetState,
      this.virtualizer,
      { source, behavior },
      (preserveEnd) => this.cancelScroll(preserveEnd),
      () => this.#presentation.queueRowMeasure(),
      this.#endAnchor,
      this.initialRange.prepareEnd,
      this.initialRange.preparingEnd,
    );
    return true;
  }

  cancelScroll(preserveEnd = false): void {
    this.#position.release(preserveEnd);
    if (preserveEnd) {
      this.initialRange.finishEndWhenSettled();
      this.#endAnchor.capture(this.scrollElement);
    } else {
      this.initialRange.finishEnd();
      this.#endAnchor.clear();
      this.virtualizer.cancelScroll();
    }
    this.searchReturn.clear();
    if (!this.offsetState.hasPendingCommand) {
      return;
    }
    const measureSkippedRows = this.offsetState.scrollCommand?.behavior === "smooth";
    this.offsetState.scrollCommand = null;
    this.offsetState.pendingScrollOffset = null;
    cancelLayout(this.#scrollRestoreHost);
    if (measureSkippedRows) {
      this.#presentation.measureRowsWithoutScrollAdjustment();
    }
    if (preserveEnd && this.layout.rowShift !== 0) {
      this.#position.syncVirtual(true);
    }
    const element = this.scrollElement;
    if (element) {
      this.virtualizer.scrollToOffset(element.scrollTop, { behavior: "instant" });
    }
  }

  syncMessageRows(
    messageRowKeysById: ReadonlyMap<string, string>,
    messageRowsByKey: ReadonlyMap<string, string>,
    source?: TranscriptProjectionSource,
  ): void {
    this.#messageReveal.candidate = { byId: messageRowKeysById, byKey: messageRowsByKey };
    this.searchReturn.project(messageRowsByKey, source, this.scrollElement, this.canFollowEnd);
  }

  activeMessageId(messageIds: readonly string[]): string | null {
    return activeTranscriptMessageId(
      this.scrollElement,
      this.virtualizer,
      messageIds,
      this.#messageReveal.committed.byId,
      this.initialRange.rowIndexes,
    );
  }

  revealMessage(target: TranscriptMessageTarget): boolean {
    const started = this.#messageReveal.start(
      target,
      this.offsetState,
      this.virtualizer,
      this.initialRange.rowIndexes,
      () => {
        if (typeof target === "string") {
          this.searchReturn.setSearchReturn(target);
        }
        this.initialRange.finish();
        this.cancelScroll();
      },
    );
    if (started) {
      this.invalidate();
      this.#queueLayout();
    }
    return started;
  }

  restoreScrollOffset(
    offset: number,
    onSettled?: (position: ChatSessionScrollPosition) => void,
  ): void {
    this.cancelScroll();
    this.#position.reset();
    this.initialRange.finish();
    this.offsetState.pendingScrollOffset = { offset, stableFrames: 0, zeroMaxFrames: 0, onSettled };
    if (this.connected) {
      this.invalidate();
    }
  }

  readonly handleFocusIn = this.#position.handleFocusIn;
  readonly handleFocusOut = this.#position.handleFocusOut;

  #queueLayout(): void {
    const initial = this.initialRange.pending && this.#rowKeys.length > 0;
    if (initial || this.offsetState.scrollCommand?.target === "message") {
      const yieldToBrowser =
        initial && !this.offsetState.pendingScrollOffset && this.layout.canYieldInitialPlacement;
      this.renderer.queueAfterCommit(this.#completeLayout, yieldToBrowser);
    }
  }

  readonly #completeLayout = (afterHistoryFrame = false): void => {
    if (!this.connected || this.virtualizer.scrollElement !== this.scrollElement) {
      return;
    }
    if (
      this.offsetState.scrollCommand?.target === "message" &&
      this.#presentation.measureRowsWithoutScrollAdjustment()
    ) {
      this.invalidate();
      return;
    }
    const revealed = this.#messageReveal.complete(
      this.#threadInnerElement,
      this.offsetState,
      this.virtualizer,
      this.initialRange.rowIndexes,
    );
    if (revealed) {
      this.initialRange.refresh();
    }
    if (!this.initialRange.pending || !this.#rowKeys.length || !this.scrollElement?.clientHeight) {
      return;
    }
    const [measured, applyRail] = this.#presentation.measureInitialRows(this.messageElements);
    if ((this.initialRange.pending && this.initialRange.extend(this.scrollElement)) || measured) {
      this.invalidate();
      return;
    }
    if (this.offsetState.pendingScrollOffset) {
      applyPendingScrollOffset(this.#scrollRestoreHost);
      return;
    }
    if (this.canFollowEnd && !this.offsetState.touchActive) {
      this.#followEnd(this.offsetState.scrollCommand?.behavior ?? "instant");
      this.offsetState.syncNativeOffset?.();
    }
    if (isTranscriptRangeCommitted(this.#threadInnerElement, this.virtualizer)) {
      if (
        !afterHistoryFrame &&
        this.canFollowEnd &&
        !this.offsetState.touchActive &&
        this.callbacks.deferInitialReveal?.()
      ) {
        scheduleLayout(this.#completeLayout, () => () => {
          this.renderer.queueAfterCommit(() => {
            if (this.initialRange.pending) {
              this.#completeLayout(true);
            }
          });
        });
        return;
      }
      applyRail?.();
      this.initialRange.complete();
      this.renderer.syncInitialPosition();
    }
    this.invalidate();
  };
}
