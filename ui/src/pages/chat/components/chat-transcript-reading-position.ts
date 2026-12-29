import type { Range, Virtualizer } from "@tanstack/virtual-core";
import { resolveScrollBehavior } from "../../../lib/scroll-behavior.ts";
import {
  maxTranscriptScrollOffset,
  stickTranscriptBlock,
  transcriptRowLayoutHeight,
  transcriptViewportTop,
} from "./chat-transcript-geometry.ts";
import type { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import type { ChatTranscriptRenderer } from "./chat-transcript-layout-solid.tsx";
import type { TranscriptOffsetState } from "./chat-transcript-offset-observer.ts";
import { extractTranscriptRange, focusedTranscriptRowKey } from "./chat-transcript-range.ts";
import { writeTranscriptScroll } from "./chat-transcript-scroll-events.ts";

type TranscriptVirtualizer = Virtualizer<HTMLDivElement, HTMLElement>;
type ReadingPositionHost = {
  readonly virtualizer: TranscriptVirtualizer;
  readonly layout: TranscriptLayoutOwner;
  readonly offsetState: TranscriptOffsetState;
  measureMountedRows(): void;
  readonly renderer: Pick<
    ChatTranscriptRenderer,
    "columnElement" | "layerElement" | "queueAfterCommit"
  >;
  readonly messageElements: {
    readonly elements: ReadonlyMap<string, HTMLElement>;
    readonly workingIndicators: ReadonlySet<HTMLElement>;
  };
  readonly initialRange: {
    readonly pending: boolean;
    readonly rowIndexes: ReadonlyMap<string, number>;
  };
  readonly searchReturn: { readonly firstMessageKey: string | undefined };
  readonly headerHeight: number;
  readonly scrollElement: HTMLDivElement | null;
  readonly contentElement: HTMLDivElement | null;
  readonly followsEnd: boolean;
  readonly canFollowEnd: boolean;
};

type Anchor = {
  element: Element | null;
  messageKey: string | null;
  nextKey: string | null;
  rowKey: string | null;
  index: number | undefined;
  firstMessageKey: string | undefined;
  messageOffset: number;
  nextOffset: number;
  rowOffset: number;
  awaitingReadingLine?: true;
  top: number;
  logical: number;
  pinned: false | "control" | "message";
};

const LATE_CONTENT =
  "img, picture, video, iframe, canvas, .markdown-mermaid, .chat-tool-card__preview, .chat-html-preview";

const mounted = (row: Element | null | undefined): row is HTMLElement =>
  row instanceof HTMLElement && row.isConnected;

// Matches the rule in chat/layout.css that holds the indicator still while the column moves.
const HELD_INDICATOR = ".chat-virtual-row[data-streaming-row] .chat-agent-run-body > :last-child";

const FOLLOW_TIMING = { duration: 116, easing: "cubic-bezier(0.24, 0.48, 0.36, 1)" };

function contentAbove(indicator: HTMLElement): HTMLElement | undefined {
  let element = indicator.previousElementSibling;
  while (element instanceof HTMLElement && !element.offsetHeight) {
    element = element.previousElementSibling;
  }
  return element instanceof HTMLElement ? element : undefined;
}

function hasLateContent(element: Element): boolean {
  for (const child of element.children) {
    if (child.matches(LATE_CONTENT) || hasLateContent(child)) {
      return true;
    }
  }
  return false;
}

function readingContent(container: Element, edge: number): Element | null {
  for (const child of container.children) {
    const rect = child.getBoundingClientRect();
    const style = getComputedStyle(child);
    if (!rect.height) {
      const inner =
        child.firstElementChild && style.display === "contents"
          ? readingContent(child, edge)
          : null;
      if (inner) {
        return inner;
      }
      continue;
    }
    if (
      rect.bottom <= edge + 0.5 ||
      (style.position !== "static" && style.position !== "relative") ||
      child.matches(LATE_CONTENT)
    ) {
      continue;
    }
    const late = hasLateContent(child);
    if (rect.top >= edge - 0.5 && !late) {
      return child;
    }
    const inner = readingContent(child, edge);
    if (inner || !late) {
      return inner ?? child;
    }
  }
  return null;
}

export class TranscriptReadingPosition {
  focusedRowKey: string | null = null;
  readonly handleFocusIn = (event: FocusEvent): void => {
    this.focusedRowKey = focusedTranscriptRowKey(this.host.scrollElement, event.target);
  };
  readonly handleFocusOut = (event: FocusEvent): void => {
    this.focusedRowKey = focusedTranscriptRowKey(this.host.scrollElement, event.relatedTarget);
  };
  private anchor: Anchor | null = null;
  private columnShift = 0;
  private settleFrame: number | null = null;
  private writtenOffset: number | null = null;
  private observer: ResizeObserver | null = null;

  constructor(private readonly host: ReadingPositionHost) {}

  readonly rowsMeasured = (indexes?: readonly number[]): boolean => {
    const { virtualizer } = this.host;
    const rows = virtualizer.getVirtualItems();
    const required = indexes?.map((index) => rows.find((row) => row.index === index)) ?? rows;
    return required.every((item) => {
      if (!item) {
        return false;
      }
      const row = virtualizer.elementsCache.get(item.key);
      const height = row && this.host.layout.rowHeights.get(row);
      return (
        row?.isConnected === true &&
        height !== undefined &&
        Math.abs(height - item.size) < 0.5 &&
        (indexes !== undefined || Math.abs(transcriptRowLayoutHeight(row) - height) < 0.5)
      );
    });
  };

  extractRange(range: Range, indexes: ReadonlyMap<string, number>): number[] {
    const { anchor } = this;
    const element = this.host.scrollElement;
    const index = anchor?.rowKey ? indexes.get(anchor.rowKey) : undefined;
    let readerRange = range;
    let retainAnchor = anchor?.pinned ? anchor.rowKey : null;
    if (
      anchor &&
      !anchor.pinned &&
      index !== undefined &&
      element &&
      this.ownsReader &&
      Math.abs(this.logicalOffset(element) - anchor.logical) < 2 * element.clientHeight
    ) {
      const startIndex = Math.min(range.startIndex, index + range.overscan);
      const endIndex = Math.max(range.endIndex, index - range.overscan);
      const rangeSize = range.endIndex - range.startIndex + 1;
      if (endIndex - startIndex + 1 <= 2 * rangeSize) {
        readerRange = { ...range, startIndex, endIndex };
      } else if (
        range.startIndex === 0 &&
        anchor.index === 0 &&
        anchor.logical === 0 &&
        element.scrollTop === 0
      ) {
        readerRange = {
          ...range,
          startIndex: index,
          endIndex: Math.min(range.count - 1, index + rangeSize - 1),
        };
      } else {
        retainAnchor = anchor.rowKey;
      }
    }
    const command = this.host.offsetState.scrollCommand;
    const revealed = command?.target === "message-offset" ? command.anchor?.rowKey : null;
    return extractTranscriptRange(readerRange, indexes, [
      this.focusedRowKey,
      retainAnchor,
      revealed ?? null,
    ]);
  }

  private get followingEnd(): boolean {
    return this.host.followsEnd || this.host.offsetState.scrollCommand?.target === "end";
  }

  get ownsReader(): boolean {
    const { offsetState, initialRange } = this.host;
    return (
      this.host.scrollElement !== null &&
      !initialRange.pending &&
      !offsetState.hasPendingCommand &&
      !this.host.followsEnd
    );
  }

  observe(row: HTMLElement): void {
    this.observer ??= new ResizeObserver(this.resized);
    this.observer.observe(row, { box: "border-box" });
  }

  unobserve(row: HTMLElement): void {
    this.observer?.unobserve(row);
  }

  private readonly resized = (entries: ResizeObserverEntry[]): void => {
    const element = this.host.scrollElement;
    if (!element?.clientHeight) {
      return;
    }
    this.reveal();
    const { virtualizer, offsetState, layout, initialRange } = this.host;
    if (!initialRange.pending) {
      offsetState.syncNativeOffset?.(true);
    }
    const command = offsetState.scrollCommand;
    const automaticEnd = command?.target === "end" && command.behavior === "auto";
    const following =
      !initialRange.pending &&
      !offsetState.pendingScrollOffset &&
      !offsetState.touchActive &&
      element.scrollTop > 0 &&
      (command ? automaticEnd : this.host.followsEnd);
    let resized = false;
    let streaming = false;
    const appeared = this.trackContent();
    for (const entry of entries) {
      const row = entry.target;
      const box = entry.borderBoxSize?.[0];
      if (!(row instanceof HTMLElement) || !(box ? box.inlineSize : row.offsetWidth)) {
        continue;
      }
      const height = box?.blockSize ?? row.offsetHeight;
      const previous = layout.rowHeights.get(row);
      layout.rowHeights.set(row, height);
      if (
        !following ||
        previous === height ||
        (previous === undefined && !automaticEnd) ||
        !mounted(row)
      ) {
        continue;
      }
      const key = row.dataset.virtualRowKey ?? "";
      const index = initialRange.rowIndexes.get(key);
      if (index === undefined || virtualizer.elementsCache.get(key) !== row) {
        continue;
      }
      offsetState.measuringOffset = true;
      try {
        virtualizer.resizeItem(index, Math.max(height, layout.rowMinimum(index)));
      } finally {
        offsetState.measuringOffset = false;
      }
      resized = true;
      streaming ||= row.dataset.streamingRow === "true";
    }
    if (resized) {
      this.commitRange();
      if (!automaticEnd || command.offset !== undefined) {
        const before = element.scrollTop;
        this.scrollTo("end");
        if (streaming) {
          this.easeGrowth(element.scrollTop - before, appeared);
        }
      }
    }
    this.reconcile();
  };

  holdEnd(): void {
    this.commitRange();
    this.scrollTo("end");
  }

  private growth?: Animation;
  private growthOffset = 0;
  private growthCompanions: Animation[] = [];
  private readonly tails = new WeakMap<HTMLElement, HTMLElement | undefined>();

  private trackContent(): ReadonlySet<HTMLElement> {
    const appeared = new Set<HTMLElement>();
    for (const indicator of this.host.messageElements.workingIndicators) {
      const previous = this.tails.get(indicator);
      const current = contentAbove(indicator);
      this.tails.set(indicator, current);
      if (current && previous?.isConnected && previous !== current) {
        appeared.add(current);
      }
    }
    return appeared;
  }

  private easeGrowth(delta: number, appeared: ReadonlySet<Element>): void {
    const column = this.host.renderer.columnElement;
    if (
      !column ||
      delta < 8 ||
      resolveScrollBehavior() !== "smooth" ||
      !document.getSelection()?.isCollapsed
    ) {
      return;
    }
    const remaining =
      this.growth?.playState === "running"
        ? Number.parseFloat(getComputedStyle(column).top) || 0
        : 0;
    this.cancelGrowth();
    let offset = Math.min(120, remaining + delta * 0.85);
    const revealed: HTMLElement[] = [];
    for (const indicator of this.host.messageElements.workingIndicators) {
      const row = indicator.closest(".chat-virtual-row");
      if (!row || !indicator.matches(HELD_INDICATOR)) {
        continue;
      }
      // Held indicators stay inside their row. New content slides out from under them; anything
      // already visible moves only within the free space above its indicator.
      const above = this.tails.get(indicator);
      const added = above !== undefined && appeared.has(above);
      const edge = above
        ? above.getBoundingClientRect()[added ? "top" : "bottom"]
        : row.getBoundingClientRect().top;
      offset = Math.min(offset, Math.max(0, indicator.getBoundingClientRect().top - edge));
      if (added) {
        revealed.push(above);
      }
    }
    this.growthOffset = offset;
    this.growth = this.follow(column);
    this.growthCompanions = [
      ...revealed.map((element) =>
        element.animate({ clipPath: [`inset(0 0 ${offset}px)`, "inset(0 0 0px)"] }, FOLLOW_TIMING),
      ),
      ...Array.from(this.host.messageElements.workingIndicators, (indicator) =>
        this.follow(indicator),
      ),
    ];
  }

  private follow(element: HTMLElement): Animation {
    return element.animate(
      { "--chat-follow-offset": [`${this.growthOffset}px`, "0px"] },
      FOLLOW_TIMING,
    );
  }

  holdIndicator(indicator: HTMLElement): void {
    if (this.growth?.playState !== "running") {
      return;
    }
    const hold = this.follow(indicator);
    if (this.growth.startTime !== null) {
      hold.startTime = this.growth.startTime;
    }
    this.growthCompanions.push(hold);
  }

  private cancelGrowth(): void {
    this.growth?.cancel();
    for (const companion of this.growthCompanions) {
      companion.cancel();
    }
    this.growthCompanions = [];
  }

  private overscrolled(): boolean {
    const element = this.host.scrollElement;
    return (
      element !== null &&
      (element.scrollTop < 0 || element.scrollTop > (maxTranscriptScrollOffset(element) ?? 0))
    );
  }

  private holdsNativeOffset(): boolean {
    const { nativeInputActive, inputAwaitingScroll, touchActive } = this.host.offsetState;
    return (
      (nativeInputActive && (this.host.virtualizer.isScrolling || !inputAwaitingScroll)) ||
      touchActive ||
      this.overscrolled()
    );
  }

  private logicalOffset(element: HTMLDivElement): number {
    return element.scrollTop + this.columnShift;
  }

  ensureAnchor(): void {
    if (this.ownsReader && !this.anchor) {
      this.capture();
    }
  }

  capture(): void {
    const element = this.host.scrollElement;
    if (!element?.clientHeight || (this.anchor?.pinned && this.ownsReader)) {
      return;
    }
    const top = transcriptViewportTop(element, this.host.renderer);
    const bottom = top + element.clientHeight;
    const { virtualizer } = this.host;
    const current = this.anchor?.rowKey
      ? virtualizer.elementsCache.get(this.anchor.rowKey)
      : undefined;
    const currentRect = mounted(current) ? current.getBoundingClientRect() : undefined;
    const needsVisibleAnchor =
      !currentRect || currentRect.top >= bottom || currentRect.bottom <= top;
    const unanchored =
      !this.anchor ||
      !this.ownsReader ||
      Math.abs(this.logicalOffset(element) - this.anchor.logical) >= 2 * element.clientHeight;
    const rows = [...virtualizer.elementsCache.values()]
      .filter(
        (row) =>
          mounted(row) &&
          element.contains(row) &&
          (unanchored ||
            row === current ||
            needsVisibleAnchor ||
            virtualizer.itemSizeCache.has(row.dataset.virtualRowKey ?? "") ||
            this.rowsMeasured([Number(row.dataset.index)])),
      )
      .toSorted((left, right) => Number(left.dataset.index) - Number(right.dataset.index));
    for (const line of [top + element.clientHeight / 3, top]) {
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        if (rect.top > line + 0.5 || rect.bottom <= line + 0.5) {
          continue;
        }
        const content = readingContent(row, line) ?? row;
        this.anchor = this.locate(content, row, top, element);
        return;
      }
    }
    const fallback = rows.find((row) => {
      const rect = row.getBoundingClientRect();
      return rect.top >= top && rect.top < bottom && rect.height > 0;
    });
    if (fallback) {
      this.anchor = { ...this.locate(fallback, fallback, top, element), awaitingReadingLine: true };
      return;
    }
    if (unanchored && rows.length) {
      this.anchor = null;
    }
  }

  pin(target: Element): void {
    const element = this.host.scrollElement;
    const row = target.closest<HTMLElement>(".chat-virtual-row");
    if (!element || !mounted(row)) {
      return;
    }
    const top = transcriptViewportTop(element, this.host.renderer);
    const rect = target.getBoundingClientRect();
    if (!rect.height || rect.bottom <= top || rect.top >= top + element.clientHeight) {
      return;
    }
    this.anchor = { ...this.locate(row, row, top, element), pinned: "control" };
  }

  pinMessage(messageKey: string, rowKey: string | null, top: number): void {
    const element = this.host.scrollElement;
    this.anchor = {
      element: null,
      messageKey,
      nextKey: null,
      rowKey,
      index: undefined,
      firstMessageKey: undefined,
      messageOffset: 0,
      nextOffset: 0,
      rowOffset: 0,
      top,
      logical: element ? this.logicalOffset(element) : 0,
      pinned: "message",
    };
    this.queueReconcile();
  }

  remap(rows: ReadonlyMap<string, string>, rowKeys: readonly string[]): void {
    const anchor = this.anchor;
    const key =
      anchor?.messageKey ??
      (anchor?.rowKey && rowKeys.includes(anchor.rowKey) ? undefined : anchor?.nextKey);
    const rowKey = key ? rows.get(key) : undefined;
    if (anchor && rowKey) {
      anchor.rowKey = rowKey;
    }
  }

  release(preserveEnd = false): void {
    if (!preserveEnd) {
      this.cancelGrowth();
    }
    if (this.anchor) {
      this.anchor.pinned = false;
    }
  }

  private locate(target: Element, row: HTMLElement, edge: number, element: HTMLDivElement): Anchor {
    const top = target.getBoundingClientRect().top;
    const bubbles = this.bubbles(element);
    const bubble =
      target.closest<HTMLElement>("[data-message-id]") ??
      bubbles.find((candidate) => row.contains(candidate));
    const next = bubbles.find(
      (candidate) =>
        (target.compareDocumentPosition(candidate) &
          (Node.DOCUMENT_POSITION_FOLLOWING |
            Node.DOCUMENT_POSITION_CONTAINED_BY |
            Node.DOCUMENT_POSITION_CONTAINS)) ===
        Node.DOCUMENT_POSITION_FOLLOWING,
    );
    return {
      element: target,
      messageKey: bubble && row.contains(bubble) ? (bubble.dataset.messageId ?? null) : null,
      nextKey: next?.dataset.messageId ?? null,
      nextOffset: next ? next.getBoundingClientRect().top - top : 0,
      rowKey: row.dataset.virtualRowKey ?? null,
      index: this.host.initialRange.rowIndexes.get(row.dataset.virtualRowKey ?? ""),
      firstMessageKey: this.host.searchReturn.firstMessageKey,
      messageOffset: bubble ? top - bubble.getBoundingClientRect().top : 0,
      rowOffset: top - row.getBoundingClientRect().top,
      top: top - edge,
      logical: this.logicalOffset(element),
      pinned: false,
    };
  }

  private bubbles(element: HTMLDivElement): HTMLElement[] {
    return [...this.host.messageElements.elements.values()]
      .filter((bubble) => element.contains(bubble))
      .toSorted((left, right) =>
        left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
      );
  }

  private bubble(element: HTMLDivElement, key: string): HTMLElement | undefined {
    for (const bubble of this.host.messageElements.elements.values()) {
      if (
        bubble.dataset.messageId === key &&
        element.contains(bubble) &&
        mounted(bubble.closest(".chat-virtual-row"))
      ) {
        return bubble;
      }
    }
    return undefined;
  }

  private resolve(anchor: Anchor, element: HTMLDivElement): number | null {
    const live = anchor.element;
    if (live?.isConnected && element.contains(live) && mounted(live.closest(".chat-virtual-row"))) {
      return live.getBoundingClientRect().top;
    }
    for (const [key, offset] of [
      [anchor.messageKey, anchor.messageOffset],
      [anchor.nextKey, -anchor.nextOffset],
    ] as const) {
      const bubble = key ? this.bubble(element, key) : undefined;
      if (bubble) {
        return bubble.getBoundingClientRect().top + offset;
      }
    }
    const row = anchor.rowKey ? this.host.virtualizer.elementsCache.get(anchor.rowKey) : undefined;
    return mounted(row) ? row.getBoundingClientRect().top + anchor.rowOffset : null;
  }

  hide(): void {
    const { offsetState } = this.host;
    offsetState.hiddenOffset ??= offsetState.readNativeOffset?.() ?? null;
  }

  reveal(): void {
    const { offsetState, initialRange } = this.host;
    const offset = offsetState.hiddenOffset;
    if (offset === null || !this.host.scrollElement?.clientHeight) {
      return;
    }
    offsetState.hiddenOffset = null;
    if (!initialRange.pending && (!offsetState.hasPendingCommand || this.host.canFollowEnd)) {
      this.scrollTo(this.host.canFollowEnd ? "end" : offset, offset);
    }
  }

  queueReconcile(): void {
    this.host.renderer.queueAfterCommit(this.reconcile);
  }

  readonly reconcile = (): void => {
    const element = this.host.scrollElement;
    if (!element?.clientHeight) {
      return;
    }
    this.reveal();
    this.host.measureMountedRows();
    stickTranscriptBlock(element, this.host.renderer);
    const { offsetState, virtualizer } = this.host;
    const command = offsetState.scrollCommand;
    if (command?.target === "message-offset" && command.anchor && command.offset !== undefined) {
      const bubble = this.bubble(element, command.anchor.messageKey);
      if (bubble) {
        const top =
          bubble.getBoundingClientRect().top - transcriptViewportTop(element, this.host.renderer);
        const offset = element.scrollTop + top - command.anchor.top;
        if (Math.abs(virtualizer.getOffsetForAlignment(offset, "start") - command.offset) > 1) {
          virtualizer.scrollToOffset(offset, { behavior: "instant" });
        }
      }
      return;
    }
    if (!this.ownsReader) {
      if (!this.anchor?.pinned) {
        if (this.followingEnd) {
          this.anchor = null;
        } else {
          this.capture();
        }
      }
      return;
    }
    const anchor = this.anchor;
    if (!anchor) {
      this.capture();
      return;
    }
    const actual = this.resolve(anchor, element);
    if (actual === null) {
      if (!anchor.pinned) {
        this.capture();
      }
      return;
    }
    const pinned = anchor.pinned;
    if (pinned === "message") {
      anchor.logical = this.logicalOffset(element);
      const bubble = anchor.messageKey ? this.bubble(element, anchor.messageKey) : undefined;
      if (bubble && anchor.top + bubble.getBoundingClientRect().height <= 0) {
        anchor.top = 0;
      }
    }
    anchor.pinned = false;
    const top = transcriptViewportTop(element, this.host.renderer);
    const expected = () => top + anchor.top - (this.logicalOffset(element) - anchor.logical);
    const measure = () => actual - expected();
    if (!pinned && Math.min(actual, expected()) - anchor.rowOffset >= top + element.clientHeight) {
      this.capture();
      return;
    }
    if (Math.abs(measure()) < 0.5) {
      if (
        !pinned &&
        ((anchor.awaitingReadingLine && this.host.layout.rowShift === 0) ||
          actual < top - 0.5 ||
          actual >= top + element.clientHeight)
      ) {
        this.capture();
      }
      return;
    }
    const max = this.columnShift ? null : maxTranscriptScrollOffset(element);
    if (max !== null && Math.abs(element.scrollTop - max) <= 1 && anchor.logical > max) {
      anchor.logical = max;
    }
    const drift = measure();
    if (Math.abs(drift) < 0.5) {
      return;
    }
    if (
      drift > 0 &&
      !pinned &&
      element.scrollTop === 0 &&
      !this.columnShift &&
      anchor.index !== undefined &&
      anchor.index === this.host.initialRange.rowIndexes.get(anchor.rowKey ?? "") &&
      anchor.firstMessageKey === this.host.searchReturn.firstMessageKey
    ) {
      this.capture();
      return;
    }
    const logical = this.logicalOffset(element);
    if (
      this.overscrolled() ||
      (this.holdsNativeOffset() && !(drift < 0 && element.scrollTop + drift <= 0))
    ) {
      this.columnShift += drift;
      this.syncColumn();
      this.syncVirtual();
    } else {
      const target = element.scrollTop + drift;
      this.syncVirtual();
      this.scrollTo(target);
    }
    const applied = this.logicalOffset(element) - logical;
    anchor.logical += applied;
    if (Math.abs(drift - applied) >= 1) {
      this.capture();
    }
  };

  syncVirtual(retire = false): void {
    const { virtualizer, layout, scrollElement } = this.host;
    if (!retire && !scrollElement?.clientHeight) {
      return;
    }
    const key = this.anchor?.rowKey;
    const row = key ? virtualizer.elementsCache.get(key) : undefined;
    const items = virtualizer.getVirtualItems();
    const item = items.find((candidate) => candidate.key === key);
    let first: HTMLElement | undefined;
    let firstItem: (typeof items)[number] | undefined;
    for (const candidate of items) {
      const element = virtualizer.elementsCache.get(candidate.key);
      if (mounted(element)) {
        first = element;
        firstItem = candidate;
        break;
      }
    }
    if (!mounted(row) || !item || !first || !firstItem) {
      if (retire) {
        this.shiftVirtual(-layout.rowShift);
      }
      return;
    }
    const unlanded =
      row.getBoundingClientRect().top -
      first.getBoundingClientRect().top -
      (item.start - firstItem.start);
    const shift = this.columnShift - unlanded - layout.rowShift;
    if (Math.abs(shift) >= 0.5) {
      this.shiftVirtual(shift);
    }
  }

  onScroll(): void {
    const element = this.host.scrollElement;
    const offset = element?.scrollTop;
    const own =
      offset === this.writtenOffset || offset === this.host.offsetState.maintenanceScrollOffset;
    this.writtenOffset = null;
    if (this.followingEnd) {
      if (element?.clientHeight) {
        this.host.measureMountedRows();
        stickTranscriptBlock(element, this.host.renderer);
      }
      if (!this.anchor?.pinned) {
        this.anchor = null;
      }
      this.settle();
      return;
    }
    if (own || this.anchor) {
      this.reconcile();
    } else if (element?.clientHeight) {
      this.host.measureMountedRows();
      stickTranscriptBlock(element, this.host.renderer);
    }
    this.settle();
    if (!own) {
      this.capture();
    }
  }

  settle(force = false): void {
    const shift = this.columnShift;
    if (!shift) {
      return;
    }
    const element = this.host.scrollElement;
    const offset = element?.scrollTop ?? 0;
    const atRequestedStart = shift > 0 && offset <= 0 && this.host.offsetState.inputTargetsStart;
    const reachesStart = atRequestedStart || (shift < 0 && offset + shift <= 0);
    if (!force && (this.overscrolled() || (this.holdsNativeOffset() && !reachesStart))) {
      if (
        !this.host.virtualizer.isScrolling &&
        !this.host.offsetState.touchActive &&
        this.settleFrame === null
      ) {
        this.settleFrame = requestAnimationFrame(() => {
          this.settleFrame = null;
          this.settle();
        });
      }
      return;
    }
    this.columnShift = 0;
    this.syncColumn();
    this.syncVirtual(true);
    if (!atRequestedStart) {
      this.scrollTo(offset + shift);
    }
  }

  reset(): void {
    this.cancelGrowth();
    this.growth = undefined;
    this.settle(true);
    this.shiftVirtual(-this.host.layout.rowShift);
    if (this.settleFrame !== null) {
      cancelAnimationFrame(this.settleFrame);
      this.settleFrame = null;
    }
    this.anchor = null;
  }

  private shiftVirtual(delta: number): void {
    if (!delta) {
      return;
    }
    const { virtualizer, layout } = this.host;
    layout.rowShift += delta;
    virtualizer.setOptions({
      ...virtualizer.options,
      scrollMargin: virtualizer.options.scrollMargin - delta,
    });
    this.commitRange();
  }

  private commitRange(minimum = 0): void {
    const content = this.host.contentElement;
    if (content) {
      this.host.layout.commitRange(
        content,
        Math.max(this.host.virtualizer.getTotalSize() + this.host.headerHeight, minimum),
      );
    }
  }

  private syncColumn(): void {
    const { columnElement: column } = this.host.renderer;
    const margin = this.columnShift ? `${-this.columnShift}px` : "";
    if (!column || column.style.marginTop === margin) {
      return;
    }
    column.style.marginTop = margin;
    if (this.host.scrollElement) {
      stickTranscriptBlock(this.host.scrollElement, this.host.renderer);
    }
  }

  private scrollTo(target: number | "end", from?: number): void {
    const element = this.host.scrollElement;
    if (!element) {
      return;
    }
    const before = from ?? element.scrollTop;
    if (target !== "end" && target > (maxTranscriptScrollOffset(element) ?? 0)) {
      this.commitRange(target + element.clientHeight + this.host.layout.rowShift);
    }
    writeTranscriptScroll(element, target === "end" ? Number.MAX_SAFE_INTEGER : target, "instant");
    if (target === "end" && element.scrollTop === before) {
      return;
    }
    this.writtenOffset = element.scrollTop;
    this.host.offsetState.recordProgrammaticScroll?.(before, element.scrollTop, true);
    this.host.offsetState.syncNativeOffset?.(target === "end");
  }
}
