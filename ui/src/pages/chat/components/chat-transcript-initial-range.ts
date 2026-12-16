import type { Range, Virtualizer } from "@tanstack/virtual-core";
import type { MarkdownPrewarmMode } from "../../../components/markdown.ts";
import { cancelLayout, scheduleLayout } from "../../../lib/layout-frame.ts";
import { createTranscriptEndSettlement } from "./chat-transcript-end-anchor.ts";
import * as forecast from "./chat-transcript-forecast.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { CHAT_TRANSCRIPT_ESTIMATED_ROW_PX } from "./chat-transcript-session.ts";

const PREPARED_ROW_LIMIT = 12;
const SCROLL_PREPARE_ROW_LIMIT = 8;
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
  private hasIdleDomRows = false;
  private hasRetainedRows = false;
  private hasCompactRows = false;
  private hasPrewarmRows = false;
  readonly preparedRowKeys = new Set<string>();
  private preparingRowKey: string | undefined;
  private hold: ReturnType<typeof forecast.hold> = { held: new Set(), unsettled: new Set() };
  readonly rowIndexes = new Map<string, number>();
  private cancelPreparation?: () => void;
  private preparationIsIdle = false;
  private idleStep = 1;
  private idleMeasureStep = 1;
  private scrollSample = { time: 0, distance: 0, direction: -1 };
  private pendingWheel?: { delta: number; time: number };
  private viewportOnly = false;
  private cachedWindow = false;
  private forecastTimeout?: ReturnType<typeof setTimeout>;

  get reading(): boolean {
    return !this.pending && !this.viewportOnly;
  }

  private get preparedRowLimit(): number {
    return this.hasRetainedRows && !this.hasIdleDomRows ? 6 : PREPARED_ROW_LIMIT;
  }

  private get scrollPrepareRowLimit(): number {
    return this.hasRetainedRows && !this.hasIdleDomRows ? 4 : SCROLL_PREPARE_ROW_LIMIT;
  }

  constructor(
    initialOffset: number | null,
    private readonly virtualizer: () => Virtualizer<HTMLDivElement, HTMLElement>,
    private readonly normalRange: (range: Range, indexes: ReadonlyMap<string, number>) => number[],
    private readonly invalidate: () => void,
    private readonly cachedRowSize: (index: number) => number,
    private readonly canPrepare: () => boolean,
    private readonly measure: (
      element: HTMLElement,
      entry: ResizeObserverEntry | undefined,
    ) => number,
    private readonly afterCommit: (effect: () => void) => void,
    private readonly measureRows: () => boolean,
    private readonly rowsMeasured: (indexes: readonly number[]) => boolean,
    private readonly prewarmRow?: (index: number, mode: MarkdownPrewarmMode) => boolean | undefined,
    private readonly invalidatePreparation: () => void = invalidate,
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
      const indexes = new Set(this.normalIndexes(range));
      const preparingIndex = this.preparingRowKey
        ? this.rowIndexes.get(this.preparingRowKey)
        : undefined;
      if (preparingIndex !== undefined) {
        indexes.add(preparingIndex);
      }
      for (const index of this.endIndexes()) {
        indexes.add(index);
      }
      const limit =
        this.isReaderMoving() || forecast.pendingWheelDelta(this.pendingWheel) !== 0
          ? Math.max(this.preparedRowLimit, indexes.size + this.scrollPrepareRowLimit)
          : Infinity;
      for (const index of forecast.indexes(
        this.virtualizer(),
        this.forecastViewport(),
        range,
        indexes,
        this.rows,
        this.scrollPrepareRowLimit,
      )) {
        indexes.add(index);
        const key = this.rows[index]!.key;
        this.preparedRowKeys.delete(key);
        this.preparedRowKeys.add(key);
      }
      for (const key of this.retentionKeys(range)) {
        const index = this.rowIndexes.get(key);
        if (index !== undefined && (indexes.has(index) || indexes.size < limit)) {
          indexes.add(index);
        } else {
          this.preparedRowKeys.delete(key);
        }
      }
      return [...indexes].toSorted((left, right) => left - right);
    }
    const count = Math.min(range.count, this.tailRows);
    return Array.from({ length: count }, (_, index) => range.count - count + index);
  }

  presentation(rows: readonly TranscriptRow[]) {
    if (this.rows !== rows) {
      this.rows = rows;
      this.hasIdleDomRows = false;
      this.hasRetainedRows = false;
      this.hasCompactRows = false;
      this.hasPrewarmRows = false;
      for (const row of rows) {
        this.hasPrewarmRows ||= Boolean(row.prewarm || row.retainDom);
        this.hasRetainedRows ||= Boolean(row.retainDom);
        this.hasCompactRows ||= Boolean(
          row.retainDom &&
          row.estimatedSize !== undefined &&
          row.estimatedSize < CHAT_TRANSCRIPT_ESTIMATED_ROW_PX,
        );
        this.hasIdleDomRows ||= Boolean(row.retainDom && !row.prewarm);
        if (this.hasIdleDomRows && this.hasCompactRows) {
          break;
        }
      }
    }
    this.retainViewportRows();
    const active = this.activeIndexes();
    const virtualizer = this.virtualizer();
    const keys = forecast.rowKeys(virtualizer, this.forecastViewport(), rows, this.preparedRowKeys);
    const arriving = !this.pending && !this.preparingEnd ? active : [];
    this.hold = forecast.hold(virtualizer, arriving, keys, this.rowsMeasured);
    return {
      activeRowKeys: new Set([...active, ...this.endIndexes()].map((index) => rows[index]!.key)),
      preparingRowKey: this.preparingRowKey,
      forecastRowKeys: keys,
      unsettledRowKeys: this.hold.unsettled,
    };
  }

  private activeIndexes(): number[] {
    const virtualizer = this.virtualizer();
    if (this.tailRows) {
      return virtualizer.getVirtualItems().map((row) => row.index);
    }
    const range = virtualizer.calculateRange();
    return range
      ? this.normalIndexes({
          ...range,
          count: virtualizer.options.count,
          overscan: virtualizer.options.overscan,
        })
      : [];
  }

  private forecastViewport() {
    if (this.viewportOnly || this.preparingEnd || !this.hasRetainedRows) {
      return undefined;
    }
    const pendingDelta = forecast.pendingWheelDelta(this.pendingWheel);
    if (!pendingDelta && !this.isReaderMoving()) {
      return undefined;
    }
    return forecast.viewport(
      this.virtualizer(),
      pendingDelta || this.scrollSample.direction * this.scrollSample.distance,
      Boolean(this.pendingWheel && performance.now() - this.pendingWheel.time < 100),
    );
  }

  private normalIndexes(range: Range): number[] {
    if (this.viewportOnly) {
      return this.normalRange({ ...range, overscan: 0 }, this.rowIndexes);
    }
    if (this.isReaderMoving()) {
      const virtualizer = this.virtualizer();
      const height = virtualizer.scrollRect?.height ?? 600;
      const { distance, direction } = this.scrollSample;
      if (distance >= height) {
        return this.normalRange(
          {
            ...range,
            endIndex: Math.min(range.count - 1, range.endIndex + range.overscan),
            overscan: 0,
          },
          this.rowIndexes,
        );
      }
      if (!this.hasCompactRows) {
        return this.normalRange(range, this.rowIndexes);
      }
      const offset = virtualizer.scrollOffset ?? 0;
      const edge = offset + (direction < 0 ? 0 : height - 1);
      const ahead = virtualizer.getVirtualItemForOffset(
        Math.max(0, edge + direction * distance),
      )?.index;
      if (ahead !== undefined) {
        return this.normalRange(
          {
            ...range,
            startIndex: Math.min(range.startIndex, ahead),
            endIndex: Math.max(range.endIndex, ahead),
          },
          this.rowIndexes,
        );
      }
    }
    return this.normalRange(range, this.rowIndexes);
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
    return this.normalIndexes({
      startIndex: first.index,
      endIndex: this.rows.length - 1,
      count: this.rows.length,
      overscan: virtualizer.options.overscan,
      lanes: virtualizer.options.lanes,
    });
  }

  readonly prepareEnd = (ready: () => void, isCurrent: () => boolean, native: boolean): void => {
    this.pendingWheel = undefined;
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
      if (native ? !this.rowsMeasured(this.endIndexes()) : this.measureRows()) {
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
    this.pendingWheel = undefined;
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
    this.pendingWheel = undefined;
    this.idleStep = 1;
    this.idleMeasureStep = 1;
    const indexes = this.rowIndexes;
    indexes.clear();
    rows.forEach((row, index) => indexes.set(row.key, index));
    for (const key of this.preparedRowKeys) {
      const index = indexes.get(key);
      if (index === undefined || !rows[index]?.retainDom) {
        this.preparedRowKeys.delete(key);
      }
    }
    if (this.preparingRowKey && !rows[indexes.get(this.preparingRowKey) ?? -1]?.retainDom) {
      this.preparingRowKey = undefined;
    }
  }

  private isReaderMoving(): boolean {
    return this.scrollSample.time > 0 && performance.now() - this.scrollSample.time < 100;
  }

  didCommit(): void {
    if (this.endWork && this.canPrepare()) {
      this.queueEndWork();
    }
    if (this.preparationIsIdle && this.isReaderMoving()) {
      this.cancelPreparation?.();
      this.cancelPreparation = undefined;
      this.preparationIsIdle = false;
    }
    this.queuePreparation();
  }

  recordReaderMovement(delta: number): void {
    const pendingDelta = forecast.pendingWheelDelta(this.pendingWheel);
    if (this.pendingWheel) {
      this.pendingWheel.delta =
        Math.sign(delta) === Math.sign(pendingDelta)
          ? Math.sign(pendingDelta) * Math.max(0, Math.abs(pendingDelta) - Math.abs(delta))
          : 0;
    }
    this.idleStep = 1;
    this.idleMeasureStep = 1;
    this.scrollSample = {
      time: performance.now(),
      distance: Math.abs(delta),
      direction: Math.sign(delta),
    };
    this.finishEnd();
    this.finish();
    if (!this.hasRetainedRows || this.preparingEnd) {
      return;
    }
    this.refresh();
    this.scheduleForecastExpiry();
  }

  recordWheel(delta: number): void {
    if (!this.reading || this.preparingEnd || !this.hasRetainedRows || !this.canPrepare()) {
      return;
    }
    const now = performance.now();
    const changed = delta !== 0 || !this.pendingWheel || now - this.pendingWheel.time >= 100;
    this.pendingWheel = { delta: forecast.pendingWheelDelta(this.pendingWheel) + delta, time: now };
    this.cancelPreparation?.();
    this.cancelPreparation = undefined;
    this.preparationIsIdle = false;
    if (changed) {
      this.refresh();
      this.invalidate();
    }
    this.scheduleForecastExpiry();
  }

  private scheduleForecastExpiry(): void {
    clearTimeout(this.forecastTimeout);
    this.forecastTimeout = setTimeout(() => {
      this.forecastTimeout = undefined;
      this.pendingWheel = undefined;
      this.refresh();
      this.invalidate();
    }, 100);
  }

  readonly measureElement = (
    element: HTMLElement,
    entry: ResizeObserverEntry | undefined,
  ): number => {
    const size = this.measure(element, entry);
    const key = element.dataset.virtualRowKey;
    if (key !== undefined && entry && this.hold.held.has(key)) {
      queueMicrotask(() => this.hold.held.has(key) && this.invalidate());
    }
    if (
      key !== undefined &&
      key === this.preparingRowKey &&
      (entry || !this.virtualizer().targetWindow?.ResizeObserver)
    ) {
      queueMicrotask(() => {
        if (this.preparingRowKey === key) {
          this.preparingRowKey = undefined;
          if (!this.preparedRowKeys.has(key)) {
            this.refresh();
          }
          this.invalidatePreparation();
          this.queuePreparation();
        }
      });
    }
    return size;
  };

  private retainViewportRows(): void {
    const virtualizer = this.virtualizer();
    const range = virtualizer.range;
    if (!range || this.pending || this.viewportOnly) {
      return;
    }
    for (let index = range.startIndex; index <= range.endIndex; index++) {
      const row = this.rows[index];
      if (row?.retainDom) {
        this.preparedRowKeys.delete(row.key);
        this.preparedRowKeys.add(row.key);
      }
    }
    for (const key of this.retentionKeys(range).slice(this.preparedRowLimit)) {
      this.preparedRowKeys.delete(key);
    }
  }

  private retentionKeys(range: { startIndex: number; endIndex: number }): string[] {
    return forecast.retainedKeys(
      this.preparedRowKeys,
      this.rowIndexes,
      this.rows.length,
      range,
      forecast.pendingWheelDelta(this.pendingWheel) ||
        (this.isReaderMoving() ? this.scrollSample.direction : 0),
    );
  }

  private queuePreparation(afterFrame = false): void {
    if (
      this.cancelPreparation ||
      forecast.pendingWheelDelta(this.pendingWheel) !== 0 ||
      !this.hasPrewarmRows ||
      (!this.hasRetainedRows && this.rows.at(-1)?.streaming) ||
      this.preparingEnd ||
      this.pending ||
      !this.canPrepare()
    ) {
      return;
    }
    const idlePrewarmLimit =
      this.scrollSample.time && this.hasIdleDomRows
        ? IDLE_PREWARM_ROW_LIMIT
        : INITIAL_PREWARM_ROW_LIMIT;
    const idleRange = this.virtualizer().range;
    if (
      idleRange &&
      (this.viewportOnly || !this.hasIdleDomRows || this.idleMeasureStep > PREPARED_ROW_LIMIT) &&
      performance.now() - this.scrollSample.time >= 100
    ) {
      const sampledDirection = this.scrollSample.direction;
      const inward =
        (sampledDirection > 0 && idleRange.endIndex === this.rows.length - 1) ||
        (sampledDirection < 0 && idleRange.startIndex === 0);
      const direction = inward ? -sampledDirection : sampledDirection;
      const remaining =
        direction > 0 ? this.rows.length - 1 - idleRange.endIndex : idleRange.startIndex;
      if (this.idleStep > Math.min(idlePrewarmLimit, remaining)) {
        return;
      }
    }
    const queueNext = () => this.queuePreparation(true);
    const prepare = (deadline: number, prewarmRequested = false, warmOnly = false) => {
      this.cancelPreparation = undefined;
      this.preparationIsIdle = false;
      if (performance.now() >= deadline) {
        queueNext();
        return;
      }
      const virtualizer = this.virtualizer();
      const range = virtualizer.range;
      if (
        this.preparingEnd ||
        !this.hasPrewarmRows ||
        (!this.hasRetainedRows && this.rows.at(-1)?.streaming) ||
        !this.canPrepare() ||
        !range ||
        !virtualizer.scrollElement ||
        (this.preparingRowKey && !warmOnly)
      ) {
        return;
      }
      const rows = this.rows;
      const sampledDirection = this.scrollSample.direction;
      const inward =
        (sampledDirection > 0 && range.endIndex === rows.length - 1) ||
        (sampledDirection < 0 && range.startIndex === 0);
      const direction = inward ? -sampledDirection : sampledDirection;
      const viewport = virtualizer.scrollRect?.height ?? 600;
      const moving = !inward && this.isReaderMoving();
      const prewarm = prewarmRequested || (moving && this.scrollSample.distance >= viewport);
      const distance = moving ? this.scrollSample.distance : 0;
      const { predictedTop, predicted, overscan, origin } = forecast.preparation(
        virtualizer,
        range,
        direction,
        distance,
      );
      const rendered = new Set(virtualizer.getVirtualItems().map((row) => row.key));
      const nearGeometryPending =
        this.hasIdleDomRows && !this.viewportOnly && this.idleMeasureStep <= PREPARED_ROW_LIMIT;
      if (prewarm && !moving) {
        const warmLimit = nearGeometryPending ? PREPARED_ROW_LIMIT : idlePrewarmLimit;
        while (this.idleStep <= warmLimit) {
          if (performance.now() >= deadline) {
            queueNext();
            return;
          }
          const index = origin + this.idleStep * direction;
          const row = rows[index];
          if (!row) {
            break;
          }
          const mode =
            row.retainDom && !row.prewarm && this.idleStep <= PREPARED_ROW_LIMIT
              ? "fragment"
              : "idle-html";
          if (!rendered.has(row.key) && (row.prewarm || row.retainDom) && this.prewarmRow) {
            const warmed = this.prewarmRow(index, mode);
            if (warmed === undefined) {
              queueNext();
              return;
            }
            if (warmed) {
              continue;
            }
          }
          this.idleStep++;
        }
      }
      if (!moving && !nearGeometryPending) {
        return;
      }
      const opposite = distance
        ? virtualizer.getVirtualItemForOffset(predictedTop + (direction > 0 ? viewport : 0))
        : undefined;
      const lookahead =
        opposite && predicted
          ? Math.abs(opposite.index - predicted.index) + 1 + 2 * overscan
          : this.scrollPrepareRowLimit;
      let admitted = 0;
      let candidates = 0;
      for (
        let step = moving || warmOnly ? 1 : this.idleMeasureStep;
        candidates < lookahead && admitted === 0;
        step++
      ) {
        if (!moving && step > PREPARED_ROW_LIMIT) {
          break;
        }
        if (performance.now() >= deadline) {
          queueNext();
          return;
        }
        const index = origin + step * direction;
        const row = rows[index];
        if (!row) {
          break;
        }
        if (!moving && !warmOnly) {
          this.idleMeasureStep = step + 1;
        }
        const canPrepareRow =
          !moving && row.retainDom && !rendered.has(row.key) && !this.preparedRowKeys.has(row.key);
        if (moving || warmOnly || canPrepareRow) {
          candidates++;
        }
        if (
          prewarm &&
          moving &&
          row.prewarm &&
          !row.retainDom &&
          !rendered.has(row.key) &&
          this.prewarmRow
        ) {
          let warming: boolean | undefined;
          while ((warming = this.prewarmRow(index, "html")) !== false) {
            if (warming === undefined || !warmOnly || performance.now() >= deadline) {
              queueNext();
              return;
            }
          }
        }
        if (canPrepareRow && !this.preparingRowKey) {
          if (this.preparedRowKeys.size < PREPARED_ROW_LIMIT) {
            this.preparedRowKeys.add(row.key);
          }
          this.preparingRowKey = row.key;
          admitted++;
        }
      }
      if (admitted) {
        this.refresh();
        this.invalidate();
        queueNext();
      } else if (prewarm && !moving && this.idleMeasureStep > PREPARED_ROW_LIMIT) {
        queueNext();
      }
    };
    if (this.isReaderMoving() && this.prewarmRow && typeof requestIdleCallback === "function") {
      const queueTask = () => {
        const task = setTimeout(() => prepare(performance.now() + 6, true, true), 0);
        this.cancelPreparation = () => clearTimeout(task);
      };
      if (afterFrame) {
        const frame = requestAnimationFrame(queueTask);
        this.cancelPreparation = () => cancelAnimationFrame(frame);
      } else {
        queueTask();
      }
    } else if (typeof requestIdleCallback === "function") {
      this.preparationIsIdle = true;
      const idleRequest = requestIdleCallback(
        (idle) => prepare(performance.now() + (idle.timeRemaining() >= 6 ? 6 : 0), true),
        { timeout: 250 },
      );
      this.cancelPreparation = () => cancelIdleCallback(idleRequest);
    } else {
      const frame = requestAnimationFrame((time) => prepare(time + 6));
      this.cancelPreparation = () => cancelAnimationFrame(frame);
    }
  }

  releaseRows(): void {
    this.pendingWheel = undefined;
    this.rows = [];
    this.hasIdleDomRows = false;
    this.hasRetainedRows = false;
    this.hasCompactRows = false;
    this.hasPrewarmRows = false;
  }

  disconnect(): void {
    clearTimeout(this.forecastTimeout);
    this.pendingWheel = undefined;
    this.endWork = undefined;
    cancelLayout(this);
    this.cancelPreparation?.();
    this.cancelPreparation = undefined;
    this.preparationIsIdle = false;
    this.preparingRowKey = undefined;
    this.preparedRowKeys.clear();
    this.viewportOnly = false;
    this.preparingEnd = false;
    this.refresh();
  }
}
