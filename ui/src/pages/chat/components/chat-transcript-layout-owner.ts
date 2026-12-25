import type { Virtualizer } from "@tanstack/virtual-core";
import { fnv1aUtf16 } from "../../../../../src/shared/fnv1a.js";
import { CONTROL_UI_BUILD_INFO } from "../../../build-info.ts";
import { i18n } from "../../../i18n/index.ts";
import { hasTerminalRunOutcome } from "../chat-assistant-reply.ts";
import { isTalkConsultRun, transcriptRunId } from "../chat-thread-run-identity.ts";
import { getExpandedToolCards, getExpandedUserMessages } from "../chat-thread.ts";
import type { ChatWidgetLayout } from "../session-message-cache.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { measureTranscriptRow } from "./chat-transcript-geometry.ts";
import { createTranscriptMemo } from "./chat-transcript-memo.ts";
import {
  publishTranscriptScroll,
  readTranscriptViewport,
} from "./chat-transcript-scroll-events.ts";

export type ComposerActivityLayout = {
  strip: HTMLElement;
  pills: ReadonlySet<HTMLElement>;
};

type TranscriptRowGeometry = { key: string; revision?: string };
const projectedRows = createTranscriptMemo<readonly TranscriptRowGeometry[]>();

export function unscaledBorderBox(element: HTMLElement, style = getComputedStyle(element)) {
  const borderBox = style.boxSizing === "border-box";
  const dimension = (size: "width" | "height", start: "Left" | "Top", end: "Right" | "Bottom") =>
    Number.parseFloat(style[size]) +
    (borderBox
      ? 0
      : Number.parseFloat(style[`padding${start}`]) +
        Number.parseFloat(style[`padding${end}`]) +
        Number.parseFloat(style[`border${start}Width`]) +
        Number.parseFloat(style[`border${end}Width`]));
  return {
    width: dimension("width", "Left", "Right"),
    height: dimension("height", "Top", "Bottom"),
  };
}

export class TranscriptLayoutOwner {
  readonly rowHeights = new WeakMap<Element, number>();
  ready = false;
  private initialSubmission = false;
  private restoring = false;
  rowShift = 0;
  talkConsultActive = false;
  private showingTalkProgress = false;
  private rowGeometry: readonly TranscriptRowGeometry[] = [];
  rowLayout?: ChatWidgetLayout;
  private rowPresentation = "";
  rowWidth = 0;
  paneWidth = 0;
  rowGutter = 0;
  private cancelRowWrite: (() => void) | null = null;

  get rows(): readonly TranscriptRowGeometry[] {
    return this.rowGeometry;
  }

  set rows(rows: readonly TranscriptRowGeometry[]) {
    this.rowGeometry = projectedRows(rows, [], () =>
      rows.map(({ key, revision }) => ({ key, revision })),
    );
  }

  // A restored pane already holds its rows; a yield there lets each later commit postpone the
  // reveal, so its first frame would show nothing.
  get canYieldInitialPlacement(): boolean {
    return !this.initialSubmission && !this.restoring && this.rows.length > 1;
  }

  configureRows(
    props: ChatThreadProps,
    avatarPlacement: string,
    transient: boolean,
    messages = props.messages,
  ): void {
    this.ready = !props.loading;
    // Saved history can replace the live row key after the consult ends. Measure
    // the new row before paint while Talk is still following that answer.
    const tail =
      props.realtimeTalkActive || props.realtimeTalkConsultRunId ? messages.at(-1) : undefined;
    const tailRunId = transcriptRunId(tail);
    this.talkConsultActive = Boolean(
      props.realtimeTalkConsultRunId || (props.realtimeTalkActive && isTalkConsultRun(tailRunId)),
    );
    // A progress segment and its tool result can arrive together or separately.
    // Release the gap on the final answer, before the readback takes over.
    this.showingTalkProgress =
      tailRunId !== undefined &&
      !transient &&
      tailRunId === props.realtimeTalkConsultRunId &&
      !hasTerminalRunOutcome(tail, tailRunId);
    this.initialSubmission = props.initialSubmission === true;
    this.restoring = props.restoring === true;
    this.rowLayout = transient ? undefined : props.widgetLayout;
    const theme = props.applicationContext?.theme;
    const font = theme?.settings;
    const presentation = JSON.stringify([
      CONTROL_UI_BUILD_INFO.buildId,
      avatarPlacement,
      props.chatBubbleMode,
      i18n.getLocale(),
      font?.fontChat,
      font?.fontUi,
      font?.terminalFontFamily,
      font?.textScale,
      font?.chatMessageMaxWidth,
      theme?.resolvedMode,
      font?.theme,
      font?.customTheme,
      props.showThinking,
      props.showToolCalls,
      props.inlineCommands,
      props.persistCommentary,
      typeof window === "undefined" ? 1 : window.devicePixelRatio,
      ...getExpandedToolCards(props.sessionKey),
      ...getExpandedUserMessages(props.sessionKey),
    ]);
    this.rowPresentation = `${presentation.length}:${fnv1aUtf16(presentation)}`;
  }

  private rowLayoutKey(index: number): string | undefined {
    const row = this.rows[index];
    return this.rowWidth > 0 && this.paneWidth > 0 && row?.revision
      ? `row:v1:${this.rowWidth}:${this.paneWidth}:${window.innerHeight}:${this.rowGutter}:${this.rowPresentation}:${row.revision}:${JSON.stringify(row.key)}`
      : undefined;
  }

  readonly rowMinimum = (index: number, heights = this.rowLayout?.readRows()): number => {
    const key = heights && this.rowLayoutKey(index);
    return key ? (heights[key] ?? 0) : 0;
  };

  restoreRows(
    instance: Virtualizer<HTMLDivElement, HTMLElement>,
    width: number,
    paneWidth: number,
    gutter: number,
  ): void {
    this.rowWidth = width;
    this.paneWidth = paneWidth;
    this.rowGutter = gutter;
    const heights = this.rowLayout?.readRows();
    if (!heights) {
      return;
    }
    this.rows.forEach((row, index) => {
      const minimum = this.rowMinimum(index, heights);
      if (minimum > (instance.itemSizeCache.get(row.key) ?? 0)) {
        instance.resizeItem(index, minimum);
      }
    });
  }

  readonly measureRow: typeof measureTranscriptRow = (element, entry, instance) => {
    const size = measureTranscriptRow(element, entry, instance, this.rowHeights);
    return Math.max(size, this.rowMinimum(instance.indexFromElement(element)));
  };

  persistRows(instance: Virtualizer<HTMLDivElement, HTMLElement>, positionPending: boolean): void {
    if (positionPending || !this.ready || this.cancelRowWrite || !this.rowLayout) {
      return;
    }
    let idle: number | undefined;
    const cancel = () =>
      idle === undefined ? cancelAnimationFrame(frame) : globalThis.cancelIdleCallback(idle);
    const write = () => {
      if (this.cancelRowWrite !== cancel) {
        return;
      }
      this.cancelRowWrite = null;
      if (
        !this.viewport?.isConnected ||
        !this.ready ||
        !this.rowLayout ||
        instance.scrollElement !== this.viewport
      ) {
        return;
      }
      const heights: Record<string, number> = {};
      for (const [id, element] of instance.elementsCache) {
        const size = instance.itemSizeCache.get(id) ?? 0;
        if (!element.isConnected || !(size > 0 && size <= 8000)) {
          continue;
        }
        const key = this.rowLayoutKey(instance.indexFromElement(element));
        if (
          key &&
          !element.matches(
            ":has(details[open], .chat-tool-card__raw-toggle[aria-expanded='true'], .code-block-wrapper:is(.is-expanded, .is-wrapped, .is-json-raw))",
          )
        ) {
          heights[key] = size;
        }
      }
      this.rowLayout.writeRows(heights);
    };
    let frame = requestAnimationFrame(() => {
      if (this.cancelRowWrite !== cancel) {
        return;
      }
      if (globalThis.requestIdleCallback) {
        idle = globalThis.requestIdleCallback(write);
      } else {
        frame = requestAnimationFrame(write);
      }
    });
    this.cancelRowWrite = cancel;
  }

  private viewport: HTMLDivElement | null = null;
  private observers: ResizeObserver[] = [];
  private composerFloat: HTMLElement | null = null;
  private getComposerFloat: (() => HTMLElement | null) | undefined;
  private getComposerActivityLayout: (() => ComposerActivityLayout | null) | undefined;
  private activityLayout: ComposerActivityLayout | null = null;
  private activityFootprint: { left: number; right: number; top: number; bottom: number } | null =
    null;
  private readonly rangeHeights = new WeakMap<HTMLElement, number>();

  private geometryTarget: HTMLElement | undefined;

  constructor(private readonly onLayoutChange: (before: number, after: number) => void) {}

  get viewportResizePending(): boolean {
    const viewport = this.viewport;
    const slot = viewport?.parentElement;
    const height = slot?.clientHeight;
    if (!viewport || !slot || !height) {
      return false;
    }
    const style = getComputedStyle(slot);
    return (
      height !== viewport.clientHeight ||
      style.paddingTop !== viewport.style.paddingTop ||
      this.bottomPadding(style, this.composerGeometry(slot)?.overlap ?? 0) !==
        viewport.style.paddingBottom
    );
  }

  connect(
    viewport: HTMLDivElement | null,
    targets: {
      geometryEventTarget?: HTMLElement;
      getComposerFloat?: () => HTMLElement | null;
      getComposerActivityLayout?: () => ComposerActivityLayout | null;
    } = {},
  ): void {
    const sameViewport = viewport === this.viewport;
    if (!sameViewport) {
      this.disconnect();
    }
    this.geometryTarget = targets.geometryEventTarget;
    this.getComposerFloat = targets.getComposerFloat;
    this.getComposerActivityLayout = targets.getComposerActivityLayout;
    if (sameViewport) {
      return;
    }
    this.viewport = viewport;
    const slot = viewport?.parentElement;
    if (!viewport || !slot) {
      return;
    }
    const resize = (entries: ResizeObserverEntry[]) => {
      const entry = entries.find((candidate) => candidate.target === slot);
      if (this.viewport === viewport) {
        this.sync(entry?.borderBoxSize[0], true);
      }
    };
    this.observers = (["content-box", "border-box"] as const).map((box) => {
      const observer = new ResizeObserver(resize);
      observer.observe(slot, { box });
      return observer;
    });
    this.sync();
  }

  sync(size?: ResizeObserverSize, refreshActivity = false): void {
    const viewport = this.viewport;
    const slot = viewport?.parentElement;
    if (!viewport?.isConnected || !slot || (!size && slot.getClientRects().length === 0)) {
      return;
    }
    const style = getComputedStyle(slot);
    const rect = size
      ? { width: size.inlineSize, height: size.blockSize }
      : unscaledBorderBox(slot, style);
    if (!rect.width || !rect.height) {
      return;
    }
    const floating = this.getComposerFloat?.() ?? null;
    if (floating !== this.composerFloat) {
      if (this.composerFloat) {
        this.observers[0]?.unobserve(this.composerFloat);
      }
      this.composerFloat = floating;
      if (floating) {
        this.observers[0]?.observe(floating);
      }
    }
    const { paddingTop } = style;
    const geometry = this.composerGeometry(slot);
    const paddingBottom = this.bottomPadding(style, geometry?.overlap ?? 0);
    const activity = this.getComposerActivityLayout?.() ?? null;
    if (activity !== this.activityLayout || refreshActivity) {
      this.activityLayout = activity;
      this.measureActivityFootprint(geometry?.bounds);
    }
    const footprint = this.activityFootprint;
    const buttonHalf =
      Number.parseFloat(style.getPropertyValue("--chat-scroll-to-bottom-size")) / 2;
    const gap = Number.parseFloat(style.getPropertyValue("--chat-scroll-to-bottom-gap"));
    const center = geometry ? geometry.viewport.left + geometry.viewport.width / 2 : 0;
    const baselineBottom = geometry ? geometry.viewport.bottom - gap : 0;
    const overlapsCenter =
      geometry &&
      footprint &&
      geometry.bounds.left + footprint.left < center + buttonHalf &&
      geometry.bounds.left + footprint.right > center - buttonHalf &&
      geometry.bounds.top + footprint.top < baselineBottom &&
      geometry.bounds.top + footprint.bottom > baselineBottom - buttonHalf * 2;
    const clearance = `${
      overlapsCenter
        ? Math.max(0, geometry.viewport.bottom - geometry.bounds.top - footprint.top)
        : 0
    }px`;
    if (
      this.geometryTarget?.style.getPropertyValue("--chat-scroll-to-bottom-clearance") !== clearance
    ) {
      this.geometryTarget?.style.setProperty("--chat-scroll-to-bottom-clearance", clearance);
    }
    const width = `${rect.width}px`;
    const height = `${rect.height}px`;
    if (
      viewport.style.width === width &&
      viewport.style.height === height &&
      viewport.style.paddingTop === paddingTop &&
      viewport.style.paddingBottom === paddingBottom
    ) {
      return;
    }
    const before = viewport.style.height === "" ? null : viewport.scrollTop;
    viewport.style.width = width;
    viewport.style.height = height;
    viewport.style.paddingTop = paddingTop;
    viewport.style.paddingBottom = paddingBottom;
    if (before !== null) {
      this.publishResize(before);
    }
  }

  private composerGeometry(slot: HTMLElement) {
    const floating = this.composerFloat;
    if (!floating || floating.getClientRects().length === 0) {
      return null;
    }
    const bounds = floating.getBoundingClientRect();
    if (bounds.height === 0) {
      return null;
    }
    const viewport = slot.getBoundingClientRect();
    return { bounds, viewport, overlap: Math.max(0, viewport.bottom - bounds.top) };
  }

  private measureActivityFootprint(origin?: DOMRect): void {
    const activity = this.activityLayout;
    this.activityFootprint = null;
    if (!origin || !activity) {
      return;
    }
    const strip = activity.strip.getBoundingClientRect();
    let left = Infinity;
    let right = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;
    for (const pill of activity.pills) {
      const bounds = pill.getBoundingClientRect();
      const visibleLeft = Math.max(bounds.left, strip.left);
      const visibleRight = Math.min(bounds.right, strip.right);
      if (bounds.height === 0 || visibleLeft >= visibleRight) {
        continue;
      }
      left = Math.min(left, visibleLeft);
      right = Math.max(right, visibleRight);
      top = Math.min(top, bounds.top);
      bottom = Math.max(bottom, bounds.bottom);
    }
    if (left < right) {
      this.activityFootprint = {
        left: left - origin.left,
        right: right - origin.left,
        top: top - origin.top,
        bottom: bottom - origin.top,
      };
    }
  }

  private bottomPadding(style: CSSStyleDeclaration, overlap: number): string {
    return overlap > 0
      ? `${Math.max(Number.parseFloat(style.paddingBottom) || 0, overlap + 4)}px`
      : style.paddingBottom;
  }

  commitRange(element: HTMLElement, rangeHeight: number): boolean {
    const height = rangeHeight - this.rowShift;
    const previous = this.rangeHeights.get(element);
    if (previous === height) {
      return false;
    }
    const shrinking =
      this.viewport?.contains(element) && previous !== undefined && height < previous;
    const before = shrinking ? this.viewport?.scrollTop : undefined;
    const staysInRange =
      before !== undefined && before >= 0 && height - this.viewport!.clientHeight > before + 1;
    // Folding a streamed tool preamble into Progress must not pull the entire
    // conversation backwards. Let the next update fill this small gap. Larger
    // changes (navigation or history replacement) still release the old range.
    if (
      this.showingTalkProgress &&
      before &&
      !staysInRange &&
      previous !== undefined &&
      previous - height <= this.viewport!.clientHeight / 2
    ) {
      return false;
    }
    this.rangeHeights.set(element, height);
    element.style.height = `${height}px`;
    if (before !== undefined && !staysInRange) {
      return this.publishResize(before);
    }
    return false;
  }

  private publishResize(before: number): boolean {
    const viewport = this.viewport;
    if (!viewport) {
      return false;
    }
    const measuredViewport = readTranscriptViewport(viewport);
    const after = measuredViewport.scrollTop;
    this.onLayoutChange(before, after);
    publishTranscriptScroll(viewport, {
      type: "resize",
      viewport: measuredViewport,
      ...(before !== after ? { scrollCorrection: { before, after } } : {}),
    });
    return before !== after;
  }

  disconnect(): void {
    const cancel = this.cancelRowWrite;
    this.cancelRowWrite = null;
    cancel?.();
    for (const observer of this.observers) {
      observer.disconnect();
    }
    this.observers = [];
    this.geometryTarget?.style.removeProperty("--chat-scroll-to-bottom-clearance");
    this.geometryTarget = undefined;
    this.getComposerActivityLayout = undefined;
    this.activityLayout = null;
    this.activityFootprint = null;
    this.composerFloat = null;
    this.getComposerFloat = undefined;
    this.viewport = null;
  }
}
