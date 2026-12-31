import type { TranscriptRow, TranscriptWindow } from "./chat-transcript-layout.ts";

const TAIL_PX = 1800;
const TAIL_ROWS = 40;
const TAIL_SPARE_ROWS = 8;
const UNKNOWN_ROW_PX = 24;
const STEP_ROWS = 3;
const KEEP_SCREENS = 1;
const LOAD_SCREENS = 1.5;
const LOAD_PX = 1600;
const REST_LOAD_PX = 4400;

type WindowView = {
  viewport: HTMLElement;
  content: HTMLElement;
  following: boolean;
  moving: boolean;
};

export type WindowStep = {
  moved: boolean;
  direction: "up" | "down" | null;
  reach: number;
  budget: number;
};

export function transcriptGap(content: HTMLElement): Element | undefined {
  return [...content.children].find((child) => child.hasAttribute("data-transcript-gap"));
}

function nearPx(screen: number, moving: boolean): number {
  return Math.max(LOAD_SCREENS * screen, moving ? LOAD_PX : REST_LOAD_PX);
}

export class TranscriptRowWindow {
  current: TranscriptWindow = { start: 0, end: 0, tail: 0, gap: 0, above: 0 };
  rows: readonly TranscriptRow[] = [];
  readonly #heights = new Map<string, number>();
  #width = 0;
  #typical = { total: 0, rows: 0 };

  reset(): void {
    this.rows = [];
    this.#forgetHeights();
    this.current = { start: 0, end: 0, tail: 0, gap: 0, above: 0 };
  }

  restore({ rows, current }: Pick<TranscriptRowWindow, "rows" | "current">): void {
    this.rows = rows;
    this.current = current;
  }

  accept(rows: readonly TranscriptRow[]): Pick<TranscriptRowWindow, "rows" | "current"> {
    const before = { rows: this.rows, current: this.current };
    if (rows !== this.rows) {
      this.#follow(rows);
    }
    return before;
  }

  #follow(rows: readonly TranscriptRow[]): void {
    const previous = this.rows;
    this.rows = rows;
    const indexes = new Map(rows.map((row, index) => [row.key, index]));
    const find = (from: number) => {
      for (let index = from; index < previous.length; index++) {
        const next = indexes.get(previous[index]!.key);
        if (next !== undefined) {
          return next;
        }
      }
      return undefined;
    };
    const { start, end, tail } = this.current;
    const before = previous.slice(start, tail).findLast((row) => indexes.has(row.key));
    const nextTail = find(tail) ?? (before && indexes.get(before.key)! + 1);
    if (nextTail === undefined) {
      this.toTail();
      return;
    }
    const nextStart = Math.min(nextTail, find(start) ?? nextTail);
    if (rows.length - nextTail > 2 * TAIL_ROWS) {
      const newest = this.#tailStart();
      const joined = end >= tail;
      this.#set(
        joined ? nextStart : Math.min(nextStart, newest),
        joined ? Math.min(newest, nextTail + TAIL_ROWS) : (find(end) ?? nextTail),
        newest,
      );
      return;
    }
    const nextEnd = end >= tail ? nextTail : (find(end) ?? nextTail);
    this.#set(nextStart, Math.min(nextTail, Math.max(nextStart, nextEnd)), nextTail);
  }

  toTail(): void {
    const tail = this.#tailStart();
    this.#set(tail, tail, tail);
  }

  #tailStart(): number {
    const { rows } = this;
    let tail = rows.length;
    let height = 0;
    while (tail > 0 && height < TAIL_PX && rows.length - tail < TAIL_ROWS) {
      const row = rows[--tail]!;
      height += this.#heights.get(row.key) ?? row.estimatedSize ?? UNKNOWN_ROW_PX;
    }
    return tail;
  }

  contains(index: number): boolean {
    const { start, end, tail } = this.current;
    return (index >= start && index < end) || index >= tail;
  }

  moveTo(index: number): void {
    if (!this.contains(index)) {
      this.#set(index, index + 1, this.current.tail);
    }
  }

  rowAt(offset: number): { rowKey: string; top: number } | undefined {
    let top = 0;
    for (const row of this.rows) {
      const size = this.#size(row);
      if (top + size > offset) {
        return { rowKey: row.key, top: top - offset };
      }
      top += size;
    }
    const last = this.rows.at(-1);
    return last && { rowKey: last.key, top: 0 };
  }

  offsetOf(index: number): number {
    const { start } = this.current;
    return index < start ? -this.#sum(index, start) : this.#sum(start, index);
  }

  heightAbove(): number {
    return this.#sum(0, this.current.start);
  }

  rowAbove(distance: number): { rowKey: string; top: number } | undefined {
    let index = this.current.start;
    let top = distance;
    while (index > 0 && top > 0) {
      top -= this.#size(this.rows[--index]!);
    }
    const row = this.rows[index];
    return row && index < this.current.start ? { rowKey: row.key, top } : undefined;
  }

  measure(content: HTMLElement): void {
    if (content.clientWidth !== this.#width) {
      this.#width = content.clientWidth;
      this.#forgetHeights();
    }
    for (const row of content.children) {
      if (row instanceof HTMLElement && row.dataset.virtualRowKey && !row.dataset.retained) {
        const { height } = row.getBoundingClientRect();
        if (height) {
          if (!this.#heights.has(row.dataset.virtualRowKey)) {
            this.#typical.total += height;
            this.#typical.rows++;
          }
          this.#heights.set(row.dataset.virtualRowKey, height);
        }
      }
    }
  }

  update({ viewport, content, following, moving }: WindowView): WindowStep | null {
    this.measure(content);
    const { rows } = this;
    const screen = viewport.clientHeight;
    const view = viewport.getBoundingClientRect();
    const gap = transcriptGap(content)?.getBoundingClientRect();
    const near = nearPx(screen, moving);
    const behind = near + KEEP_SCREENS * screen;
    const keep = nearPx(screen, false) + KEEP_SCREENS * screen;
    const from = { ...this.current };
    let { start, end, tail } = from;
    let direction: "up" | "down" | null = null;
    let filledTo = gap?.top ?? view.bottom;
    if (gap && gap.bottom <= view.top) {
      start = end = tail;
    } else if (gap && gap.top < view.bottom + near) {
      if (filledTo < view.top - near) {
        while (end < tail && filledTo + this.#size(rows[end]!) <= view.top) {
          filledTo += this.#size(rows[end++]!);
        }
        start = end;
      } else {
        direction = "down";
      }
      while (end < tail && filledTo < view.bottom) {
        filledTo += this.#size(rows[end++]!);
      }
    }
    const listTop = content.getBoundingClientRect().top;
    if (!direction && start > 0 && listTop > view.top - near) {
      direction = "up";
    }
    const top = view.top - (direction === "down" ? behind : keep);
    const bottom = view.bottom + (direction === "up" ? behind : keep);
    const wholeTail = start === tail;
    for (const row of content.children) {
      if (!(row instanceof HTMLElement) || !row.dataset.index || row.dataset.retained) {
        continue;
      }
      const index = Number(row.dataset.index);
      const bounds = row.getBoundingClientRect();
      if (wholeTail && following && index < rows.length - 1 && bounds.bottom < top) {
        tail = Math.max(tail, index + 1);
        start = end = tail;
      } else if (index >= start && index < end && bounds.bottom < top) {
        start = index + 1;
      } else if (index >= start && index < end && bounds.top > bottom) {
        end = index;
      }
    }
    const newest = following ? tail : this.#tailStart();
    if (newest >= tail + TAIL_SPARE_ROWS) {
      let visibleEnd = tail;
      for (const row of content.children) {
        if (
          row instanceof HTMLElement &&
          Number(row.dataset.index ?? -1) >= visibleEnd &&
          !row.dataset.retained &&
          row.getBoundingClientRect().top <= bottom
        ) {
          visibleEnd = Number(row.dataset.index) + 1;
        }
      }
      const joined = end === tail;
      if (visibleEnd < newest && (joined ? visibleEnd > start : visibleEnd === tail)) {
        end = joined ? visibleEnd : end;
        tail = newest;
      }
    }
    const moved = start !== from.start || end !== from.end || tail !== from.tail;
    if (!moved && !direction) {
      return null;
    }
    if (moved) {
      this.#set(start, end, tail);
    }
    const missing = near + (direction === "down" ? view.bottom - filledTo : listTop - view.top);
    return {
      moved,
      direction,
      reach: direction ? this.#reach(direction, missing) : start,
      budget: listTop > view.top - 2 * screen ? 14 : 6,
    };
  }

  #reach(direction: "up" | "down", missing: number): number {
    const { start, end, tail } = this.current;
    let index = direction === "up" ? start : end;
    for (let height = 0; height < missing && (direction === "up" ? index > 0 : index < tail);) {
      height += this.#size(this.rows[direction === "up" ? --index : index++]!);
    }
    return index;
  }

  reached(direction: "up" | "down", index: number): boolean {
    return direction === "up" ? this.current.start <= index : this.current.end >= index;
  }

  extend(direction: "up" | "down"): boolean {
    const { start, end, tail } = this.current;
    if (direction === "up" ? start === 0 : end >= tail) {
      return false;
    }
    if (direction === "up") {
      this.#set(Math.max(0, start - STEP_ROWS), end, tail);
    } else {
      this.#set(start, Math.min(tail, end + STEP_ROWS), tail);
    }
    return true;
  }

  cover(skipped: number, screen: number): boolean {
    const { start, end, tail } = this.current;
    let next = start;
    for (let height = 0; next > 0 && (height < skipped || start - next < STEP_ROWS);) {
      height += this.#size(this.rows[--next]!);
    }
    if (next === start) {
      return false;
    }
    const keep = nearPx(screen, true) + (KEEP_SCREENS + 1) * screen;
    let last = start;
    for (let height = 0; last < end && height < keep; last++) {
      height += this.#size(this.rows[last]!);
    }
    this.#set(next, last, tail);
    return true;
  }

  #set(start: number, end: number, tail: number): void {
    this.current = { start, end, tail, gap: this.#sum(end, tail), above: this.#sum(0, start) };
  }

  #forgetHeights(): void {
    this.#heights.clear();
    this.#typical = { total: 0, rows: 0 };
  }

  #size(row: TranscriptRow): number {
    return (
      this.#heights.get(row.key) ??
      (this.#typical.total / this.#typical.rows || row.estimatedSize || UNKNOWN_ROW_PX)
    );
  }

  #sum(from: number, to: number): number {
    let height = 0;
    for (let index = from; index < to; index++) {
      height += this.#size(this.rows[index]!);
    }
    return height;
  }
}
