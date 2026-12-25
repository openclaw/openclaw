import type { Range, Virtualizer } from "@tanstack/virtual-core";
import type { MarkdownPrewarmMode } from "../../../components/markdown.ts";
import { cancelLayout, scheduleLayout } from "../../../lib/layout-frame.ts";
import { createTranscriptEndSettlement } from "./chat-transcript-end-anchor.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";

const BUFFER_VIEWPORTS = 1;
const RETAINED_VIEWPORTS = 1.5;
const BUFFER_ROWS_PER_STEP = 8;
const IDLE_PREWARM_ROW_LIMIT = 2048;
const INITIAL_PREWARM_ROW_LIMIT = 128;

export class TranscriptInitialRange {
  pending = true;
  preparingEnd = false;
  private endWork?: () => (() => void) | void;
  private readonly queueEndWork = () =>
    this.endWork && scheduleLayout(this, () => this.endWork?.());
  private tailRows: number;
  private rows: readonly TranscriptRow[] = [];
  private hasPrewarmRows = false;
  readonly rowIndexes = new Map<string, number>();
  private bufferKeys?: { first: string; last: string };
  private mountedKeys: readonly string[] = [];
  private carriedKeys: readonly string[] = [];
  private cancelBuffer?: () => void;
  private cancelPrewarm?: () => void;
  private prewarmStep = 1;
  private scrollSample = { time: 0, direction: -1 };
  private viewportOnly = false;
  private cachedWindow = false;

  get reading(): boolean {
    return !this.pending && !this.viewportOnly;
  }

  get retainedRowKeys(): readonly string[] {
    return this.pending ? [] : this.mountedKeys;
  }

  constructor(
    initialOffset: number | null,
    private readonly virtualizer: () => Virtualizer<HTMLDivElement, HTMLElement>,
    private readonly normalRange: (range: Range, indexes: ReadonlyMap<string, number>) => number[],
    private readonly invalidate: () => void,
    private readonly cachedRowSize: (index: number) => number,
    private readonly canPrepare: () => boolean,
    private readonly afterCommit: (effect: () => void) => void,
    private readonly measureRows: () => boolean,
    private readonly rowsMeasured: (indexes: readonly number[]) => boolean,
    private readonly prewarmRow?: (index: number, mode: MarkdownPrewarmMode) => boolean | undefined,
    private readonly canBuffer: () => boolean = () => true,
  ) {
    this.tailRows = initialOffset === null ? 1 : 0;
  }

  extract(range: Range): number[] {
    const height = this.pending ? this.viewportRowHeight(this.virtualizer().scrollElement) : 0;
    if (height > 0) {
      let startIndex = range.startIndex;
      if (this.tailRows) {
        const virtualizer = this.virtualizer();
        startIndex = range.count - 1;
        let covered = this.cachedRowSize(startIndex);
        while (startIndex > 0 && covered > 0 && covered < height) {
          const size = this.cachedRowSize(--startIndex);
          if (!size) {
            break;
          }
          covered += size + virtualizer.options.gap;
        }
      }
      const cachedRange = {
        ...range,
        startIndex,
        endIndex: this.tailRows ? range.count - 1 : range.endIndex,
      };
      let indexes = this.normalRange(cachedRange, this.rowIndexes);
      const cachedWindow = indexes.every((index) => this.cachedRowSize(index) > 0);
      if (!cachedWindow && this.tailRows) {
        indexes = this.normalRange({ ...cachedRange, overscan: 0 }, this.rowIndexes);
      }
      if (indexes.length && indexes.every((index) => this.cachedRowSize(index) > 0)) {
        if (this.tailRows) {
          this.tailRows = range.count - indexes[0]!;
        }
        this.cachedWindow = cachedWindow;
        return indexes;
      }
    }
    if (!this.tailRows) {
      const indexes = new Set([...this.readerIndexes(range), ...this.endIndexes()]);
      return [...indexes].toSorted((left, right) => left - right);
    }
    const count = Math.min(range.count, this.tailRows);
    return Array.from({ length: count }, (_, index) => range.count - count + index);
  }

  acceptRows(rows: readonly TranscriptRow[]): void {
    if (this.rows !== rows) {
      this.rows = rows;
      this.hasPrewarmRows = rows.some((row) => row.prewarm);
    }
  }

  private readerIndexes(range: Range): number[] {
    if (this.pending) {
      return this.normalRange(range, this.rowIndexes);
    }
    const { first, last } = this.bufferedRows(range);
    const indexes = this.normalRange(
      { ...range, startIndex: first, endIndex: last, overscan: 0 },
      this.rowIndexes,
    );
    const carried = this.carriedKeys.flatMap((key) => this.rowIndexes.get(key) ?? []);
    return [...new Set([...indexes, ...carried])].toSorted((left, right) => left - right);
  }

  private bufferTarget(
    { startIndex, endIndex }: Pick<Range, "startIndex" | "endIndex">,
    viewports = BUFFER_VIEWPORTS,
  ) {
    const { measurementsCache: rows, scrollRect } = this.virtualizer();
    const reach = (scrollRect?.height ?? 600) * viewports;
    let first = startIndex;
    let last = endIndex;
    const top = (rows[first]?.start ?? 0) - reach;
    const bottom = (rows[last]?.end ?? 0) + reach;
    while (first > 0 && rows[first]!.start > top) {
      first--;
    }
    while (last < rows.length - 1 && rows[last]!.end < bottom) {
      last++;
    }
    return { first, last };
  }

  private bufferedRows({ startIndex, endIndex }: Pick<Range, "startIndex" | "endIndex">) {
    const limit = this.bufferTarget({ startIndex, endIndex }, RETAINED_VIEWPORTS);
    const first = this.bufferKeys && this.rowIndexes.get(this.bufferKeys.first);
    const last = this.bufferKeys && this.rowIndexes.get(this.bufferKeys.last);
    const held =
      first !== undefined && last !== undefined && first <= endIndex + 1 && last >= startIndex - 1;
    const overscan = this.isReaderMoving() ? 0 : this.virtualizer().options.overscan;
    const start = Math.max(0, startIndex - overscan);
    const end = Math.min(this.rows.length - 1, endIndex + overscan);
    return {
      first: held ? Math.min(start, Math.max(first, limit.first)) : start,
      last: held ? Math.max(end, Math.min(last, limit.last)) : end,
    };
  }

  private queueBuffer(): void {
    const { range } = this.virtualizer();
    if (
      this.cancelBuffer ||
      !range ||
      this.pending ||
      this.preparingEnd ||
      !this.rows.length ||
      !this.canPrepare() ||
      !this.canBuffer()
    ) {
      return;
    }
    const target = this.bufferTarget(range);
    const held = this.bufferedRows(range);
    if (!this.carriedKeys.length && held.first <= target.first && held.last >= target.last) {
      return;
    }
    const grow = () => {
      this.cancelBuffer = undefined;
      this.growBuffer();
    };
    if (typeof requestIdleCallback === "function") {
      const idle = requestIdleCallback(grow, { timeout: 250 });
      this.cancelBuffer = () => cancelIdleCallback(idle);
    } else {
      const frame = requestAnimationFrame(grow);
      this.cancelBuffer = () => cancelAnimationFrame(frame);
    }
  }

  private growBuffer(): void {
    const { range } = this.virtualizer();
    if (
      !range ||
      this.pending ||
      this.preparingEnd ||
      !this.rows.length ||
      !this.canPrepare() ||
      !this.canBuffer()
    ) {
      return;
    }
    const target = this.bufferTarget(range);
    let { first, last } = this.bufferedRows(range);
    let budget = BUFFER_ROWS_PER_STEP;
    const extend = (towardStart: boolean) => {
      const missing = towardStart ? first - target.first : target.last - last;
      const step = Math.min(budget, Math.max(0, missing));
      budget -= step;
      if (towardStart) {
        first -= step;
      } else {
        last += step;
      }
    };
    extend(this.scrollSample.direction < 0);
    extend(this.scrollSample.direction >= 0);
    this.bufferKeys = { first: this.rows[first]!.key, last: this.rows[last]!.key };
    this.carriedKeys = this.carriedKeys.filter((key) => {
      const index = this.rowIndexes.get(key) ?? -1;
      return (index >= target.first && index < first) || (index > last && index <= target.last);
    });
    this.refresh();
    this.invalidate();
  }

  private endIndexes(): number[] {
    if (!this.preparingEnd) {
      return [];
    }
    const virtualizer = this.virtualizer();
    const height = virtualizer.scrollRect?.height ?? 0;
    if (height <= 0 || !this.rows.length) {
      return [];
    }
    const end =
      virtualizer.getTotalSize() +
      virtualizer.options.scrollMargin -
      virtualizer.options.paddingEnd;
    const first = virtualizer.getVirtualItemForOffset(end - height);
    if (!first) {
      return [];
    }
    return this.normalRange(
      {
        startIndex: first.index,
        endIndex: this.rows.length - 1,
        count: this.rows.length,
        overscan: virtualizer.options.overscan,
        lanes: virtualizer.options.lanes,
      },
      this.rowIndexes,
    );
  }

  readonly prepareEnd = (ready: () => void, isCurrent: () => boolean, native: boolean): void => {
    if (native && this.pending) {
      ready();
      return;
    }
    cancelLayout(this);
    this.preparingEnd = true;
    this.refresh();
    this.invalidate();
    const begin = () => {
      if (!this.preparingEnd || !this.canPrepare() || !isCurrent()) {
        return;
      }
      if (native) {
        this.refresh();
      }
      if (this.measureRows() || (native && !this.rowsMeasured(this.endIndexes()))) {
        this.invalidate();
        this.afterCommit(this.queueEndWork);
        return;
      }
      this.endWork = undefined;
      ready();
    };
    this.endWork = () => begin;
    this.afterCommit(begin);
  };

  readonly finishEndWhenSettled = (): void => {
    if (!this.preparingEnd) {
      this.preparingEnd = true;
      this.refresh();
      this.invalidate();
    }
    const endWork = createTranscriptEndSettlement(
      this.virtualizer(),
      () => this.canPrepare() && this.endWork === endWork,
      this.rowsMeasured,
      this.queueEndWork,
      () => this.finishEnd(),
    );
    this.endWork = endWork;
    this.queueEndWork();
  };

  finishEnd(): void {
    this.endWork = undefined;
    cancelLayout(this);
    if (this.preparingEnd) {
      this.preparingEnd = false;
      this.refresh();
      this.invalidate();
    }
  }

  private viewportRowHeight(element: HTMLDivElement | null): number {
    return element
      ? element.clientHeight - (Number.parseFloat(getComputedStyle(element).paddingBottom) || 0)
      : 0;
  }

  private refresh(): void {
    const virtualizer = this.virtualizer();
    virtualizer.setOptions({
      ...virtualizer.options,
      rangeExtractor: (range) => this.extract(range),
    });
  }

  extend(element: HTMLDivElement): boolean {
    const virtualizer = this.virtualizer();
    if (
      !(
        this.tailRows > 0 &&
        this.tailRows < virtualizer.options.count &&
        virtualizer.getVirtualItems().reduce((height, row) => height + row.size, 0) <
          this.viewportRowHeight(element)
      )
    ) {
      return false;
    }
    this.tailRows += 1;
    this.refresh();
    return true;
  }

  finish(viewportOnly = false): void {
    const changed = this.viewportOnly !== viewportOnly;
    this.pending = false;
    this.viewportOnly = viewportOnly;
    if (!this.tailRows && !changed) {
      return;
    }
    this.tailRows = 0;
    this.refresh();
    this.invalidate();
  }

  complete(): void {
    if (this.pending) {
      this.finish(!this.cachedWindow);
    }
  }

  updateRows(rows: readonly TranscriptRow[]): void {
    this.prewarmStep = 1;
    this.carriedKeys = this.mountedKeys;
    const indexes = this.rowIndexes;
    indexes.clear();
    rows.forEach((row, index) => indexes.set(row.key, index));
  }

  private isReaderMoving(): boolean {
    return this.scrollSample.time > 0 && performance.now() - this.scrollSample.time < 100;
  }

  didCommit(): void {
    this.mountedKeys = this.virtualizer()
      .getVirtualItems()
      .map((row) => String(row.key));
    if (this.endWork && this.canPrepare()) {
      this.queueEndWork();
    }
    this.queueBuffer();
    this.queuePrewarm();
  }

  recordReaderMovement(delta: number): void {
    this.prewarmStep = 1;
    this.scrollSample = { time: performance.now(), direction: Math.sign(delta) };
    this.carriedKeys = [];
    this.finishEnd();
    this.finish();
  }

  private queuePrewarm(): void {
    if (
      this.cancelPrewarm ||
      !this.prewarmRow ||
      !this.hasPrewarmRows ||
      this.prewarmStep > IDLE_PREWARM_ROW_LIMIT ||
      this.preparingEnd ||
      this.pending ||
      !this.canPrepare() ||
      typeof requestIdleCallback !== "function"
    ) {
      return;
    }
    const idle = requestIdleCallback(
      (deadline) => {
        this.cancelPrewarm = undefined;
        if (this.prewarm(performance.now() + Math.min(6, deadline.timeRemaining()))) {
          this.queuePrewarm();
        }
      },
      { timeout: 250 },
    );
    this.cancelPrewarm = () => cancelIdleCallback(idle);
  }

  private prewarm(deadline: number): boolean {
    const { range } = this.virtualizer();
    const { rows, scrollSample } = this;
    if (!range || !this.prewarmRow || this.preparingEnd || !this.canPrepare()) {
      return false;
    }
    if (this.isReaderMoving()) {
      return true;
    }
    const target = this.bufferTarget(range);
    const inward =
      (scrollSample.direction > 0 && target.last === rows.length - 1) ||
      (scrollSample.direction < 0 && target.first === 0);
    const direction = inward ? -scrollSample.direction : scrollSample.direction || -1;
    const origin = direction > 0 ? target.last : target.first;
    const limit = scrollSample.time ? IDLE_PREWARM_ROW_LIMIT : INITIAL_PREWARM_ROW_LIMIT;
    while (this.prewarmStep <= limit) {
      if (performance.now() >= deadline) {
        return true;
      }
      const index = origin + this.prewarmStep * direction;
      const row = rows[index];
      if (!row) {
        break;
      }
      if (row.prewarm) {
        const warmed = this.prewarmRow(index, "idle-html");
        if (warmed === undefined) {
          return true;
        }
        if (warmed) {
          continue;
        }
      }
      this.prewarmStep++;
    }
    this.prewarmStep = Infinity;
    return false;
  }

  releaseRows(): void {
    this.rows = [];
    this.hasPrewarmRows = false;
  }

  disconnect(): void {
    this.endWork = undefined;
    cancelLayout(this);
    this.cancelBuffer?.();
    this.cancelBuffer = undefined;
    this.bufferKeys = undefined;
    this.mountedKeys = this.carriedKeys = [];
    this.cancelPrewarm?.();
    this.cancelPrewarm = undefined;
    this.viewportOnly = false;
    this.preparingEnd = false;
    this.refresh();
  }
}
