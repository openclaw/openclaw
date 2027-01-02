import { TranscriptGrowth } from "./chat-transcript-growth.ts";
import {
  captureReplyAnchor,
  resolveReplyAnchor,
  type ReplyAnchor,
} from "./chat-transcript-reply-anchor.ts";
import {
  CHAT_TRANSCRIPT_END_THRESHOLD_PX,
  ownTranscriptScrolls,
  publishTranscriptScroll,
} from "./chat-transcript-scroll-events.ts";

const REST_MS = 150;
const REST_FRAMES = 5;
const GLIDE_MS = 260;
const START_SLACK_PX = 100;

type Mark = {
  element: HTMLElement;
  top: number;
  rowKey?: string;
  messageId?: string;
  lost?: boolean;
  reply?: ReplyAnchor;
};

type ScrollOwnerHost = {
  readonly scrollElement: HTMLDivElement | null;
  readonly contentElement: HTMLDivElement | null;
  readonly canFollowEnd: boolean;
  readonly unmountedAbove: number;
  readonly firstRowKey: string | undefined;
  readonly indicators: Iterable<HTMLElement>;
  readonly arriving: ReadonlyMap<HTMLElement, () => void>;
  readonly messages: Iterable<HTMLElement>;
  updateWindow(moving: boolean): boolean;
  leaveEnd(): void;
};

const nativeScrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");

const LATE_CONTENT =
  "img, picture, video, iframe, canvas, .markdown-mermaid, .chat-tool-card__preview, .chat-html-preview";
const HOLDS_LATE_CONTENT = `:has(${LATE_CONTENT})`;

function transcriptRows(content: HTMLElement): HTMLElement[] {
  return [...content.children].filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement &&
      child.dataset.virtualRowKey !== undefined &&
      child.dataset.retained === undefined,
  );
}

function readingContent(container: Element, line: number): HTMLElement | undefined {
  for (const child of container.children) {
    if (!(child instanceof HTMLElement)) {
      continue;
    }
    const { top, bottom, height } = child.getBoundingClientRect();
    if (!height) {
      const inner = child.firstElementChild ? readingContent(child, line) : undefined;
      if (inner) {
        return inner;
      }
      continue;
    }
    if (bottom <= line + 0.5 || child.matches(LATE_CONTENT)) {
      continue;
    }
    const { position } = getComputedStyle(child);
    if (position !== "static" && position !== "relative") {
      continue;
    }
    const late = child.matches(HOLDS_LATE_CONTENT);
    if (top >= line - 0.5 && !late) {
      return child;
    }
    const inner = readingContent(child, line);
    if (inner || !late) {
      return inner ?? child;
    }
  }
  return undefined;
}

function boxOf(content: HTMLElement): HTMLElement {
  return content.parentElement ?? content;
}

function paddingAbove(box: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(box).paddingTop) || 0;
}

export class TranscriptScrollOwner {
  touching = false;
  #hitStart: string | undefined;
  #startRow: string | undefined;
  #previousStart: { top: number; row?: string } | undefined;
  #element: HTMLDivElement | null = null;
  #box: HTMLElement | null = null;
  #top = 0;
  #eventTop = 0;
  #shift = 0;
  #origin: Mark[] = [];
  #marks: Mark[] = [];
  #control: Mark | null = null;
  #controlAt = 0;
  #controlHeight = 0;
  #followRequested = false;
  #end: { row: Element | null; height: number } = { row: null, height: 0 };
  #hidden = false;
  #viewHeight = 0;
  #movedAt = 0;
  #stillFrames = 0;
  #movingFrame = false;
  #written: number | null = null;
  #seen: number | null = null;
  #restPublished = false;
  #wheel: { up: number; down: number } | null = null;
  #grown = 0;
  #frame = 0;
  #glide: { frame: number; toEnd: boolean } | null = null;
  readonly #growth: TranscriptGrowth;

  constructor(private readonly host: ScrollOwnerHost) {
    this.#growth = new TranscriptGrowth(host.indicators, host.arriving);
  }

  holdIndicator(indicator: HTMLElement): void {
    this.#growth.hold(indicator);
  }

  get gliding(): boolean {
    return this.#glide !== null;
  }

  get moving(): boolean {
    return this.touching || this.#stillFrames < REST_FRAMES || this.#sinceMove < REST_MS;
  }

  get readerActive(): boolean {
    return this.touching || this.#sinceMove < REST_MS;
  }

  get following(): boolean {
    return this.host.canFollowEnd && this.#control === null;
  }

  get endDistance(): number {
    return this.#element ? -this.#top : 0;
  }

  get startDistance(): number {
    const element = this.#element;
    const content = this.host.contentElement;
    return element && content
      ? element.getBoundingClientRect().top - content.getBoundingClientRect().top
      : 0;
  }

  get readingRow(): { rowKey?: string; rowTop?: number } {
    const mark = this.#marks.find(({ element }) => element.dataset.virtualRowKey);
    return mark ? { rowKey: mark.element.dataset.virtualRowKey, rowTop: mark.top } : {};
  }

  get #sinceMove(): number {
    return performance.now() - this.#movedAt;
  }

  attach(element: HTMLDivElement): void {
    this.#element = element;
    Object.defineProperty(element, "scrollTop", {
      configurable: true,
      get: () => {
        const top = element.scrollHeight - element.clientHeight + this.#read(element);
        return top <= 1 ? 0 : top;
      },
      set: (top: number) => {
        nativeScrollTop?.set?.call(element, top - element.scrollHeight + element.clientHeight);
      },
    });
    this.#top = this.#read(element);
    this.#eventTop = this.#top;
    ownTranscriptScrolls.set(
      element,
      () => !this.gliding && this.#written !== null && this.#read(element) === this.#written,
    );
  }

  detach(): void {
    this.stop();
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    if (this.#element) {
      Reflect.deleteProperty(this.#element, "scrollTop");
      if (!this.host.contentElement?.isConnected) {
        this.#box?.style.removeProperty("height");
      }
      ownTranscriptScrolls.delete(this.#element);
    }
    this.#element = null;
    this.#hidden = false;
    this.#written = null;
    this.#setMarks([]);
    this.#control = null;
    this.#growth.forget();
    this.#shift = 0;
    this.#hitStart = undefined;
    this.#startRow = undefined;
    this.#previousStart = undefined;
    this.touching = false;
  }

  readerInput(event?: Event): void {
    this.#moved();
    if (event instanceof WheelEvent && event.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
      const wheel = (this.#wheel ??= { up: 0, down: 0 });
      wheel[event.deltaY < 0 ? "up" : "down"] += Math.abs(event.deltaY);
    } else if (event) {
      this.#wheel = null;
    }
    this.#control = null;
    this.#releaseGrowth();
    this.stop();
    this.schedule();
  }

  nestedScroll(target: EventTarget | null): void {
    const reading = this.#origin[0];
    if (reading?.reply && target instanceof HTMLElement && target.contains(reading.element)) {
      reading.reply = undefined;
      this.settle();
    }
  }

  touchEnded(): void {
    this.#restPublished = false;
    this.schedule();
  }

  scrolled(): { delta: number; programmatic: boolean; leavesEnd: boolean } | null {
    const element = this.#element;
    if (!element?.clientHeight) {
      this.#hide();
      return null;
    }
    this.#takeBackGrowth(element);
    const top = this.#read(element);
    const clamped = this.#clamped(element, top);
    const delta = clamped ? 0 : top - this.#eventTop;
    const programmatic = this.gliding || clamped || (top === this.#written && delta === 0);
    this.#eventTop = top;
    this.#written = null;
    this.#seen = top;
    const released = !programmatic && delta !== 0 && this.#control !== null;
    if (released) {
      this.#control = null;
    }
    if (programmatic) {
      this.#restPublished = false;
    } else {
      this.#moved();
    }
    return {
      delta,
      programmatic,
      leavesEnd:
        !programmatic && !this.touching && this.following && (delta < 0 || released) && top <= -1,
    };
  }

  #takeBackGrowth(element: HTMLElement): void {
    const top = this.#read(element);
    const up = this.#top - top;
    if (up === 0) {
      return;
    }
    const grown = this.#grown;
    const asked = this.#wheel;
    this.#grown = 0;
    if (asked === null) {
      return;
    }
    const minimumJump = Math.max(0, grown - asked.down);
    const landsTooFar =
      grown > 0 &&
      !this.touching &&
      !this.gliding &&
      up >= minimumJump - 1 &&
      up - asked.up > minimumJump / 2;
    if (landsTooFar) {
      nativeScrollTop?.set?.call(element, top + grown);
    }
  }

  #clamped(element: HTMLElement, top: number): boolean {
    const start = element.clientHeight - element.scrollHeight;
    return element.clientHeight !== this.#viewHeight && top > this.#top && top <= start + 1;
  }

  #moved(): void {
    this.#movedAt = performance.now();
    this.#stillFrames = 0;
    this.#restPublished = false;
  }

  holdControl(control: HTMLElement): void {
    const element = this.#element;
    const row = control.closest<HTMLElement>(".chat-virtual-row");
    if (element && row) {
      this.#releaseGrowth();
      this.#control = this.#mark(row, element.getBoundingClientRect().top);
      this.#controlAt = performance.now();
      this.#controlHeight = row.getBoundingClientRect().height;
      this.#followRequested = false;
      this.#setMarks([this.#control]);
    }
  }

  holdRow(row: HTMLElement, top: number): void {
    const element = this.#element;
    if (element) {
      this.#top = this.#read(element);
      this.#setMarks([{ element: row, top }]);
      this.settle();
      this.#origin = this.#marks;
    }
  }

  landed(element: HTMLElement, top: number | "center"): void {
    const viewport = this.#element;
    const content = this.host.contentElement;
    if (viewport && content) {
      const view = viewport.getBoundingClientRect().top;
      this.#setMarks(
        top === "center"
          ? [this.#mark(element, view)]
          : this.#captureMarks(viewport, content, view, [view + Math.max(0, top)]),
      );
    }
  }

  requestFollow(): void {
    this.#followRequested = this.#control !== null;
    if (this.#followRequested) {
      this.schedule();
    }
    this.settle();
  }

  #releaseControl(): boolean {
    const content = this.host.contentElement;
    if (!this.#followRequested || !this.#control || !content || this.touching) {
      return false;
    }
    if (performance.now() - this.#controlAt < REST_MS) {
      return true;
    }
    const row = this.#locate(this.#control, content);
    const opened = row ? row.getBoundingClientRect().height - this.#controlHeight : 0;
    this.#followRequested = false;
    this.#control = null;
    if (
      opened > CHAT_TRANSCRIPT_END_THRESHOLD_PX &&
      this.endDistance + this.#shift > CHAT_TRANSCRIPT_END_THRESHOLD_PX
    ) {
      this.host.leaveEnd();
    }
    return false;
  }

  settle(): void {
    if (this.#hold()) {
      this.schedule();
    }
  }

  #hide(): void {
    this.#hidden = true;
    this.#written = null;
  }

  #hold(): boolean {
    const element = this.#element;
    const content = this.host.contentElement;
    if (!element || !content) {
      return false;
    }
    if (!element.clientHeight) {
      this.#hide();
      return false;
    }
    if (this.#hidden) {
      this.#hidden = false;
      this.#write(this.#top);
    }
    this.#takeBackGrowth(element);
    const asked = this.#wheel;
    if (asked) {
      const moved = this.#top - this.#read(element);
      const direction = moved > 0 ? "up" : "down";
      asked[direction] = Math.max(0, asked[direction] - Math.abs(moved));
    }
    if (this.gliding) {
      this.#top = this.#read(element);
      this.#growth.forget();
      return true;
    }
    const resized = element.clientHeight !== this.#viewHeight;
    const top = this.#read(element);
    if (top !== this.#eventTop && this.#clamped(element, top)) {
      this.#written = top;
      this.#eventTop = top;
    }
    this.#viewHeight = element.clientHeight;
    const row = content.lastElementChild;
    const height = row?.getBoundingClientRect().height ?? 0;
    const grown = row !== this.#end.row || Math.abs(height - this.#end.height) >= 0.5;
    this.#end = { row, height };
    if (this.following) {
      this.#follow(element, content, grown);
      return true;
    }
    const view = element.getBoundingClientRect().top;
    const moved = !this.#keepPlace(content, view, top) || top !== this.#top;
    if (top - this.#top < -element.clientHeight) {
      if (element.scrollTop === 0) {
        this.#hitStart ??= this.#startRow ?? this.host.firstRowKey;
      } else if (this.#previousStart && Math.abs(top - this.#previousStart.top) < 1) {
        this.#hitStart ??= this.#previousStart.row;
      }
    }
    this.#top = top;
    if (resized && !this.readerActive) {
      this.#fold(content, false);
    }
    this.#growth.forget();
    const controlled = this.#control && this.#locate(this.#control, content);
    if (controlled) {
      this.#setMarks([this.#mark(controlled, view)]);
      return true;
    }
    this.#marks = this.#captureMarks(element, content, view);
    const previous = this.#origin[0];
    const origin = this.#origin.map((mark) => {
      const located = this.#locate(mark, content);
      return located ? this.#mark(located, view) : { ...mark, lost: true };
    });
    const first = origin[0];
    const left =
      first &&
      !first.lost &&
      (first.element.getBoundingClientRect().bottom <= view + 0.5 ||
        first.top >= element.clientHeight);
    this.#origin = moved || !first || left ? this.#marks : origin;
    const reading = this.#origin[0];
    if (reading && !reading.lost) {
      const cached = previous?.reply;
      reading.reply =
        !moved &&
        !resized &&
        cached &&
        previous.element === reading.element &&
        cached.width === content.clientWidth
          ? cached
          : captureReplyAnchor(reading.element, content, view + element.clientHeight / 3);
    }
    return true;
  }

  takeStartHit(): string | undefined {
    const hit = this.#hitStart;
    this.#hitStart = undefined;
    return hit;
  }

  noticeMove(): boolean {
    const element = this.#element;
    const top = element ? this.#read(element) : this.#top;
    if (top === this.#top || top === this.#seen) {
      return true;
    }
    if (this.following) {
      return false;
    }
    this.#hold();
    return true;
  }

  compensate(): void {
    const element = this.#element;
    const content = this.host.contentElement;
    if (element?.clientHeight && content && !this.gliding && !this.following) {
      this.#keepPlace(content, element.getBoundingClientRect().top, this.#read(element));
    }
  }

  #keepPlace(content: HTMLElement, view: number, top: number): boolean {
    const reading = this.#origin[0];
    if (reading?.reply && !content.contains(reading.element)) {
      const replacement = resolveReplyAnchor(reading.reply, content);
      if (replacement) {
        reading.element = replacement.element;
        reading.top += replacement.element.getBoundingClientRect().top - replacement.top;
        reading.reply = undefined;
        reading.lost = false;
      }
    }
    const found = [...this.#origin, ...this.#marks].flatMap((mark) => {
      const located = this.#locate(mark, content);
      return located ? [{ mark, located }] : [];
    });
    const held =
      found[0]?.mark === this.#origin[0]
        ? found[0]
        : (found.find(({ mark }) => mark.lost) ?? found[0]);
    if (!held) {
      return false;
    }
    const expected = held.mark.top - (top - this.#top);
    const drift = held.located.getBoundingClientRect().top - view - expected;
    if (Math.abs(drift) >= 0.05) {
      this.#setShift(content, this.#shift - drift);
    }
    return true;
  }

  #setMarks(marks: Mark[]): void {
    this.#origin = marks;
    this.#marks = marks;
  }

  #locate(mark: Mark, content: HTMLElement): HTMLElement | undefined {
    const { messageId, rowKey } = mark;
    let element: HTMLElement | null | undefined = mark.element;
    if (!element.isConnected) {
      element = messageId
        ? [...this.host.messages].find((message) => message.dataset.messageId === messageId)
        : transcriptRows(content).find((row) => row.dataset.virtualRowKey === rowKey);
    }
    return element?.isConnected && element.getClientRects().length > 0 ? element : undefined;
  }

  toEnd(behavior: ScrollBehavior): void {
    const settled = this.following && !this.#glide && this.endDistance === 0;
    if (!settled && (!this.#glide?.toEnd || behavior !== "smooth")) {
      this.glideTo(
        () => 0,
        behavior,
        () => {},
        true,
      );
    }
  }

  glideTo(target: () => number, behavior: ScrollBehavior, done: () => void, toEnd = false): void {
    this.stop();
    this.#control = null;
    this.#hitStart = undefined;
    const element = this.#element;
    const content = this.host.contentElement;
    if (!element || !content) {
      return;
    }
    this.#fold(content, true);
    this.#setMarks([]);
    const finish = () => {
      this.#glide = null;
      done();
      this.settle();
    };
    if (behavior !== "smooth") {
      this.#write(target());
      finish();
      return;
    }
    const goal = target();
    const reach = element.clientHeight;
    const from = Math.min(goal + reach, Math.max(goal - reach, this.#read(element)));
    const start = performance.now();
    const step = (now: number) => {
      const progress = Math.min(1, Math.max(0, (now - start) / GLIDE_MS));
      const to = target();
      const next = from + (to - from) * (1 - (1 - progress) ** 3);
      const current = this.#read(element);
      if (to < current) {
        this.fitBox(true);
      }
      this.#write(
        progress === 1 ? to : to >= from ? Math.max(current, next) : Math.min(current, next),
      );
      if (progress === 1) {
        finish();
      } else if (this.#glide) {
        this.#glide.frame = requestAnimationFrame(step);
      }
    };
    this.#glide = { frame: requestAnimationFrame(step), toEnd };
    this.#write(from);
  }

  stop(): void {
    if (this.#glide) {
      cancelAnimationFrame(this.#glide.frame);
      this.#glide = null;
      this.#setMarks([]);
      if (!this.#restPublished) {
        this.schedule();
      }
    }
  }

  place(element: HTMLElement, top: number | "center"): number {
    const viewport = this.#element;
    if (!viewport) {
      return 0;
    }
    const view = viewport.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    const wanted = top === "center" ? Math.max(0, (view.height - rect.height) / 2) : top;
    return Math.min(0, this.#read(viewport) + rect.top - view.top - wanted);
  }

  fitBox(growOnly = false): void {
    const content = this.host.contentElement;
    const box = content && boxOf(content);
    const missing = box && box !== this.#element ? this.#hiddenAbove(box) : 0;
    if (box && (growOnly ? missing >= 0.5 : missing)) {
      this.#setBoxHeight(box, box.getBoundingClientRect().height + missing);
    }
    this.#startRow = this.host.firstRowKey;
  }

  #hiddenAbove(box: HTMLElement): number {
    const first = box.firstElementChild ?? box;
    return (
      box.getBoundingClientRect().top +
      paddingAbove(box) -
      first.getBoundingClientRect().top +
      this.#growth.offset(first) +
      this.host.unmountedAbove
    );
  }

  schedule(): void {
    this.#frame ||= requestAnimationFrame(() => {
      this.#frame = 0;
      this.#stillFrames++;
      this.#movingFrame = this.moving;
      if (this.host.updateWindow(this.#movingFrame)) {
        this.schedule();
      } else {
        this.finishFrame();
      }
    });
  }

  finishFrame(): void {
    const interacting = this.#releaseControl();
    if (!this.#hold()) {
      return;
    }
    const moving = this.#movingFrame || this.moving;
    if (!moving) {
      this.#previousStart = undefined;
    }
    const resizing = this.#resizeBox() || (!moving && this.#previousStart);
    if (resizing || interacting || (moving && !this.touching)) {
      this.schedule();
    } else if (!this.#frame && !this.gliding && this.#written === null && !this.#restPublished) {
      this.#restPublished = true;
      this.#publishRest();
    }
  }

  #publishRest(): void {
    this.#wheel = null;
    this.#grown = 0;
    if (this.#element) {
      publishTranscriptScroll(this.#element, {
        type: "offset",
        delta: 0,
        scrolling: false,
        touching: this.touching,
        programmatic: false,
      });
    }
  }

  #read(element: HTMLElement): number {
    return Number(nativeScrollTop?.get?.call(element) ?? 0);
  }

  #write(top: number, mode: "absolute" | "relative" = "absolute"): void {
    const element = this.#element;
    if (!element) {
      return;
    }
    const before = this.#read(element);
    nativeScrollTop?.set?.call(element, top);
    this.#top = this.#read(element);
    if (this.#top !== before) {
      this.#written = this.#top;
    }
    const pendingReaderDelta = mode === "relative" ? before - this.#eventTop : 0;
    this.#eventTop = this.#top - pendingReaderDelta;
  }

  #setShift(content: HTMLElement, shift: number): void {
    this.#shift = shift;
    content.style.marginBottom = shift ? `${-shift}px` : "";
  }

  #follow(element: HTMLElement, content: HTMLElement, grown: boolean): void {
    const top = this.#read(element);
    if (top !== this.#top && top !== this.#seen) {
      return;
    }
    this.#seen = null;
    this.#setMarks([]);
    if (this.#shift) {
      this.#setShift(content, 0);
    }
    const atEnd = top === 0;
    if (!atEnd && !this.touching && (grown || top < -8)) {
      this.#write(0);
    }
    this.#top = this.#read(element);
    if (!atEnd) {
      this.#growth.forget();
    }
    let travel = element.clientHeight;
    if (atEnd && grown && !this.host.unmountedAbove) {
      this.fitBox();
      const box = boxOf(content);
      const start = element.getBoundingClientRect().top + paddingAbove(element);
      travel = Math.max(0, start - (box.getBoundingClientRect().top + paddingAbove(box)));
      if (travel === 0) {
        for (const finish of this.host.arriving.values()) {
          finish();
        }
      }
    }
    this.#growth.follow(content, element.clientHeight, travel);
  }

  #releaseGrowth(): void {
    const content = this.host.contentElement;
    const offset = content && this.#growth.offset(content);
    this.#growth.cancel();
    if (content && offset) {
      this.#setShift(content, this.#shift + offset);
    }
  }

  #setBoxHeight(box: HTMLElement, height: number): void {
    this.#box = box;
    box.style.height = `${height}px`;
  }

  #fold(content: HTMLElement, exact: boolean): void {
    const whole = Math.round(this.#shift);
    if (whole && this.#element) {
      const box = boxOf(content);
      const top = this.#read(this.#element);
      this.#setBoxHeight(box, Math.max(box.offsetHeight, content.offsetHeight + paddingAbove(box)));
      this.#setShift(content, exact ? 0 : this.#shift - whole);
      this.#write(top - whole, "relative");
      if (this.#top !== top - whole) {
        this.#setMarks([]);
        this.#control = null;
      }
    }
  }

  #resizeBox(): boolean {
    const element = this.#element;
    const content = this.host.contentElement;
    const box = content && boxOf(content);
    if (!element?.clientHeight || !box || box === element) {
      return false;
    }
    const near = 1.5 * element.clientHeight;
    const nearStart = !this.moving && this.startDistance + this.host.unmountedAbove < near;
    if (this.#shift && !this.gliding && !this.touching && (-this.#top < near || nearStart)) {
      this.#fold(content, false);
      this.#hold();
    }
    const bounds = box.getBoundingClientRect();
    const missing = this.#hiddenAbove(box);
    if (Math.abs(missing) < 0.5) {
      this.#startRow = this.host.firstRowKey;
      return false;
    }
    const left = element.getBoundingClientRect().top - bounds.top;
    if (this.moving && (missing < 0 || left > 1.5 * element.clientHeight)) {
      return true;
    }
    if (missing > -START_SLACK_PX && -missing - left > 1 && !this.following) {
      return false;
    }
    const room = element.scrollTop;
    this.#grown = this.moving && missing > 0 ? this.#grown + missing : 0;
    if (this.#wheel) {
      this.#wheel.up = Math.min(this.#wheel.up, room);
    }
    this.#previousStart = { top: this.#read(element) - room, row: this.#startRow };
    this.#setBoxHeight(box, bounds.height + missing);
    this.#startRow = this.host.firstRowKey;
    this.#hold();
    return false;
  }

  #mark(element: HTMLElement, view: number): Mark {
    return {
      element,
      top: element.getBoundingClientRect().top - view,
      rowKey: element.dataset.virtualRowKey,
      messageId: element.dataset.messageId,
    };
  }

  #captureMarks(
    element: HTMLElement,
    content: HTMLElement,
    view: number,
    lines = [view + element.clientHeight / 3, view],
  ): Mark[] {
    const rows = transcriptRows(content);
    let reading: HTMLElement | undefined;
    let owner: HTMLElement | undefined;
    for (const line of lines) {
      owner = rows.find((row) => {
        const { top, bottom } = row.getBoundingClientRect();
        return top <= line + 0.5 && bottom > line + 0.5;
      });
      if (owner) {
        for (const row of rows.slice(rows.indexOf(owner), rows.indexOf(owner) + 3)) {
          reading ??= readingContent(row, line);
        }
        break;
      }
    }
    owner ??= rows.find((row) => {
      const { top, height } = row.getBoundingClientRect();
      return top >= view && height > 0;
    });
    if (!owner) {
      return [];
    }
    if (!reading || reading.getBoundingClientRect().top >= view + element.clientHeight) {
      reading = owner;
    }
    const target = reading;
    let following: HTMLElement | undefined;
    for (const message of this.host.messages) {
      const after =
        message.dataset.messageId !== undefined &&
        target.compareDocumentPosition(message) === Node.DOCUMENT_POSITION_FOLLOWING;
      if (
        after &&
        (!following ||
          following.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_PRECEDING)
      ) {
        following = message;
      }
    }
    return [
      target,
      target.closest<HTMLElement>("[data-message-id]"),
      following,
      owner,
      rows[rows.indexOf(owner) + 1],
    ]
      .filter((mark): mark is HTMLElement => Boolean(mark?.getClientRects().length))
      .map((mark) => this.#mark(mark, view));
  }
}
