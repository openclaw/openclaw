import { Virtualizer } from "@tanstack/virtual-core";
import type { ApplicationContext } from "../../../app/context.ts";
import { createMcpAppUnmountGate } from "../../../components/mcp-app-unmount.ts";
import { cancelLayout } from "../../../lib/layout-frame.ts";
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
import {
  CHAT_SEND_NEAR_BOTTOM_PX,
  isNearTranscriptBottom,
  type ChatSessionScrollPosition,
} from "./chat-transcript-scroll-events.ts";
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
  readonly messageElements = createTranscriptMessageElements(this.entryAnimations.refFor);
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
  readonly #messageReveal = new ChatMessageReveal(this.messageElements.elements);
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
        ? event.target.closest("button[aria-expanded], button[aria-pressed], summary")
        : null;
    const row = control?.closest<HTMLElement>(".chat-virtual-row");
    if (!control || !row) {
      return;
    }
    this.layout.rowLayout?.invalidateRow(row.dataset.virtualRowKey);
    this.#endAnchor.clear();
    this.searchReturn.clear();
    this.#position.pin(control);
  };
  readonly #handleGeometryCommit = (ev: Event) => {
    this.#position.reconcile();
    this.#viewportRect.commit(!(ev instanceof CustomEvent) || ev.detail?.widthChanged !== false);
  };
  #rowKeys: readonly string[] = [];
  #acceptedRows: readonly TranscriptRow[] | null = null;
  #sendFloorStartKey: string | null = null;
  #sendFloorMessageKey: string | null = null;
  #sendFloorStartOffset: number | null = null;
  #sendFloorLockedKey: string | null = null;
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
      (element, entry) => this.#presentation.measureElement(element, entry),
      (effect) => this.renderer.queueAfterCommit(effect),
      () => this.#presentation.measureRowsWithoutScrollAdjustment(),
      this.#position.rowsMeasured,
      (index, mode) => this.renderer.prewarmRow(index, mode),
      () => this.#presentation.commitChange(invalidate, true),
    );
    this.#mcpAppUnmountGate = createMcpAppUnmountGate(invalidate);
    this.#positionRail = createPositionRailGutter(
      () => this.scrollElement,
      () => this.#threadInnerElement,
      () => this.renderer.columnElement,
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
        this.#syncSendFloorPadding();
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
            onWheel: (delta) => this.initialRange.recordWheel(delta),
            onComposerLayout: (changed) => this.#commitComposerResize(changed),
            onReaderScroll: (towardEnd) => this.callbacks.onReaderScroll?.(towardEnd),
            onRequestEnd: callbacks.onRequestEnd,
            onNativeScroll: (event) => {
              this.#presentation.flushChange();
              this.#position.onScroll();
              callbacks.onNativeScroll?.(event);
            },
          },
          instance,
          callback,
        ),
      measureElement: this.initialRange.measureElement,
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
    this.#syncSendFloorPadding(true);
    const { _willUpdate: updateVirtualizer } = this.virtualizer;
    updateVirtualizer();
    if (this.contentElement && !this.initialRange.pending) {
      const rangeChanged = this.layout.commitRange(
        this.contentElement,
        this.virtualizer.getTotalSize() + this.headerHeight,
      );
      if (
        this.#sendFloorStartKey &&
        this.scrollElement &&
        this.followsEnd &&
        !this.offsetState.hasPendingCommand &&
        !this.offsetState.touchActive
      ) {
        const floorIndex = this.#rowKeys.indexOf(this.#sendFloorStartKey);
        const floorStart =
          floorIndex >= 0 ? this.virtualizer.measurementsCache[floorIndex]?.start : undefined;
        if (typeof floorStart === "number") {
          const previousFloorStart = this.#sendFloorStartOffset;
          this.#sendFloorStartOffset = floorStart;
          if (
            previousFloorStart !== null &&
            floorStart > previousFloorStart &&
            floorStart - previousFloorStart <= this.scrollElement.clientHeight
          ) {
            const delta = floorStart - previousFloorStart;
            const max = Math.max(
              0,
              this.scrollElement.scrollHeight - this.scrollElement.clientHeight,
            );
            const target = Math.min(max, this.scrollElement.scrollTop + delta);
            if (Math.abs(target - this.scrollElement.scrollTop) >= 1) {
              this.offsetState.maintenanceScrollOffset = target;
              this.scrollElement.scrollTop = target;
              this.virtualizer.scrollOffset = target;
              this.#endAnchor.capture(this.scrollElement);
            }
          }
        }
      } else {
        this.#sendFloorStartOffset = null;
      }
      if (
        rangeChanged &&
        this.canFollowEnd &&
        !this.#position.ownsReader &&
        this.offsetState.pendingScrollOffset === null &&
        !this.offsetState.touchActive &&
        this.#endAnchor.holdsEnd(this.scrollElement)
      ) {
        this.#endAnchor.reconcile(this.scrollElement, true, false, this.#followEnd);
      }
    }
    this.#rowRefs.observeConnected();
    this.searchReturn.commitSearchReturn(this.callbacks.onRequestEnd ?? this.#followEnd);
    this.#position.queueReconcile();
    if (this.virtualizer.isScrolling && this.#position.ownsReader) {
      this.renderer.queueAfterCommit(this.#measureVisibleRows);
    }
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

  readonly #measureVisibleRows = () => {
    const { virtualizer, layout } = this;
    const range = virtualizer.calculateRange();
    if (!range || !this.#position.ownsReader) {
      return;
    }
    const measurements = [];
    let refresh = false;
    for (const { index, key, size } of virtualizer.getVirtualItems()) {
      const row = virtualizer.elementsCache.get(key);
      const visible = index >= range.startIndex && index <= range.endIndex;
      if (!row?.isConnected || (row.dataset.preparedRow && !row.dataset.preparingRow)) {
        refresh ||= visible;
        continue;
      }
      if (
        layout.rowHeights.get(row) === size ||
        (row.dataset.preparedRow ? !visible : row.offsetHeight === size)
      ) {
        continue;
      }
      const height = transcriptRowLayoutHeight(row);
      layout.rowHeights.set(row, height);
      if (height !== size) {
        measurements.push({ index, height });
      }
      refresh ||= Boolean(row.dataset.preparedRow);
    }
    for (const { index, height } of measurements) {
      virtualizer.resizeItem(index, height);
    }
    if (refresh || measurements.length) {
      this.#renderPreviousRows?.();
    }
  };

  disconnect(): void {
    this.#sendFloorStartKey = null;
    this.#sendFloorMessageKey = null;
    this.#sendFloorStartOffset = null;
    this.#sendFloorLockedKey = null;
    if (this.virtualizer.options.paddingEnd) {
      this.virtualizer.setOptions({ ...this.virtualizer.options, paddingEnd: 0 });
    }
    this.initialRange.disconnect();
    this.renderer.disconnect(() => this.connected);
    this.layout.disconnect();
    this.#endAnchor.disconnect();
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
    this.#sendFloorStartKey = null;
    this.#sendFloorMessageKey = null;
    this.#sendFloorStartOffset = null;
    this.#sendFloorLockedKey = null;
    if (this.virtualizer.options.paddingEnd) {
      this.virtualizer.setOptions({ ...this.virtualizer.options, paddingEnd: 0 });
    }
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
        const sentKey =
          !this.initialRange.pending && snapshot.announce && !this.offsetState.pendingScrollOffset
            ? this.entryAnimations.latestPendingKey
            : undefined;
        if (sentKey) {
          const scrollEl = this.scrollElement;
          const nearBottomForSendFloor =
            isNearTranscriptBottom(scrollEl, CHAT_SEND_NEAR_BOTTOM_PX) ||
            Boolean(this.callbacks.hasPendingManualScroll?.());
          const sentRowKey = nearBottomForSendFloor
            ? (messageRows.get(sentKey) ?? renderKeyRows.get(sentKey))
            : undefined;
          const previousTurnStreaming = this.#acceptedRows?.some((row) => row.streaming) === true;
          const activeFloorStillOpen =
            previousTurnStreaming &&
            Boolean(this.#sendFloorStartKey) &&
            nextKeys.includes(this.#sendFloorStartKey!) &&
            (this.virtualizer.options.paddingEnd ?? 0) > 120;
          if (sentRowKey && nextKeys.includes(sentRowKey) && !activeFloorStillOpen) {
            if (this.#sendFloorStartKey !== sentRowKey) {
              this.#sendFloorStartOffset = null;
              this.#sendFloorLockedKey = null;
            }
            this.#sendFloorStartKey = sentRowKey;
            this.#sendFloorMessageKey = sentKey;
          }
        }
        if (this.#sendFloorStartKey && !nextKeys.includes(this.#sendFloorStartKey)) {
          const remapped = this.#sendFloorMessageKey
            ? (messageRows.get(this.#sendFloorMessageKey) ??
              renderKeyRows.get(this.#sendFloorMessageKey))
            : undefined;
          if (remapped && nextKeys.includes(remapped)) {
            if (this.#sendFloorLockedKey === this.#sendFloorStartKey) {
              this.#sendFloorLockedKey = remapped;
            }
            this.#sendFloorStartKey = remapped;
          } else {
            const previousIndex = this.#rowKeys.indexOf(this.#sendFloorStartKey);
            const fallbackKey =
              previousIndex >= 0 && previousIndex < nextKeys.length
                ? nextKeys[previousIndex]
                : null;
            if (this.#sendFloorLockedKey === this.#sendFloorStartKey) {
              this.#sendFloorLockedKey = fallbackKey ?? null;
            }
            this.#sendFloorStartKey = fallbackKey ?? null;
            if (!this.#sendFloorStartKey) {
              this.#sendFloorMessageKey = null;
            }
          }
        }
        this.#acceptedRows = rows;
        this.#messageReveal.committed = { byId: messageRows, byKey: renderKeyRows };
        this.#position.remap(renderKeyRows, nextKeys);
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
          this.#syncSendFloorPadding(false);
        } else {
          this.#appliedHeaderHeight = reconcileTranscriptHeaderMargin(
            this.virtualizer,
            this.headerHeight,
            this.#appliedHeaderHeight,
            this.#position.ownsReader,
          );
        }
        this.#announcement.sync(snapshot.announcement, snapshot.announce);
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
          ...this.initialRange.presentation(rows),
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
            ? previewTranscriptRowKeys(this.virtualizer, rows, this.#position.focusedRowKey)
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

  #syncSendFloorPadding(allowShrink = true): void {
    const viewportHeight = this.scrollElement?.clientHeight ?? 0;
    const startIndex = this.#sendFloorStartKey
      ? this.#rowKeys.indexOf(this.#sendFloorStartKey)
      : -1;
    const currentPaddingEnd = this.virtualizer.options.paddingEnd ?? 0;
    let paddingEnd = 0;
    let hasUnmeasured = false;
    if (startIndex > 0 && viewportHeight > 0) {
      let turnHeight = 0;
      const measurements = this.virtualizer.measurementsCache;
      const lockedForCurrentKey =
        this.#sendFloorLockedKey === this.#sendFloorStartKey && currentPaddingEnd > 0;
      for (let i = startIndex; i < this.#rowKeys.length; i++) {
        const key = this.#rowKeys[i];
        let measured = key !== undefined ? this.virtualizer.itemSizeCache.get(key) : undefined;
        if (measured === undefined && key !== undefined) {
          const domRow =
            this.virtualizer.elementsCache.get(key) ?? this.#rowRefs.elementForKey(key);
          const rectHeight =
            domRow?.isConnected &&
            (!this.#threadInnerElement || this.#threadInnerElement.contains(domRow))
              ? domRow.getBoundingClientRect().height
              : 0;
          if (rectHeight > 0) {
            measured = rectHeight;
          }
        }
        if (measured !== undefined) {
          turnHeight += measured;
          continue;
        }
        hasUnmeasured = true;
        // Avoid overestimating a freshly mounted prompt/indicator before its first DOM measurement,
        // which would otherwise under-allocate paddingEnd and cause an upward jump once measured.
        turnHeight +=
          i === startIndex
            ? 56
            : Math.min(
                measurements[i]?.size ??
                  this.#acceptedRows?.[i]?.estimatedSize ??
                  CHAT_TRANSCRIPT_ESTIMATED_ROW_PX,
                60,
              );
      }
      paddingEnd = Math.max(0, Math.round(viewportHeight * 0.75) - Math.round(turnHeight));
      if (lockedForCurrentKey && paddingEnd > currentPaddingEnd) {
        paddingEnd = currentPaddingEnd;
      }
      if ((!allowShrink || hasUnmeasured) && paddingEnd < currentPaddingEnd) {
        paddingEnd = currentPaddingEnd;
      }
      if (paddingEnd > 0 && !lockedForCurrentKey) {
        this.#sendFloorLockedKey = this.#sendFloorStartKey;
      } else if (paddingEnd === 0) {
        this.#sendFloorLockedKey = null;
      }
    } else {
      this.#sendFloorLockedKey = null;
    }
    if (currentPaddingEnd !== paddingEnd) {
      this.virtualizer.setOptions({ ...this.virtualizer.options, paddingEnd });
      const { _willUpdate: updateVirtualizer } = this.virtualizer;
      updateVirtualizer();
      if (this.contentElement) {
        this.layout.commitRange(
          this.contentElement,
          this.virtualizer.getTotalSize() + this.headerHeight,
        );
      }
    }
  }

  #queueLayout(): void {
    const initial = this.initialRange.pending && this.#rowKeys.length > 0;
    if (initial || this.offsetState.scrollCommand?.target === "message") {
      const yieldToBrowser =
        initial && !this.offsetState.pendingScrollOffset && this.layout.canYieldInitialPlacement;
      this.renderer.queueAfterCommit(this.#completeLayout, yieldToBrowser);
    }
  }

  readonly #completeLayout = () => {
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
    this.#messageReveal.complete(
      this.#threadInnerElement,
      this.offsetState,
      this.virtualizer,
      this.initialRange.rowIndexes,
    );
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
        this.canFollowEnd &&
        !this.offsetState.touchActive &&
        this.callbacks.deferInitialReveal?.()
      ) {
        return;
      }
      applyRail?.();
      this.initialRange.complete();
      this.renderer.syncInitialPosition();
    }
    this.invalidate();
  };
}
