import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import {
  publishTranscriptScroll,
  readTranscriptViewport,
} from "./chat-transcript-scroll-events.ts";

export type ComposerActivityLayout = {
  strip: HTMLElement;
  pills: ReadonlySet<HTMLElement>;
};

function unscaledBorderBox(element: HTMLElement, style = getComputedStyle(element)) {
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

export type ComposerFloatLayout = ComposerActivityLayout | "stack" | null;

export class TranscriptLayoutOwner {
  ready = false;
  private restoredRows = false;

  get restoring(): boolean {
    return this.restoredRows;
  }

  configureRows(props: ChatThreadProps): void {
    this.ready = !props.loading;
    this.restoredRows = props.restoring === true;
  }

  private viewport: HTMLDivElement | null = null;
  private observers: ResizeObserver[] = [];
  private composerFloat: HTMLElement | null = null;
  private getComposerFloat: (() => HTMLElement | null) | undefined;
  private getComposerActivityLayout: (() => ComposerFloatLayout) | undefined;
  private activityLayout: ComposerFloatLayout = null;
  private activityFootprint: { left: number; right: number; top: number; bottom: number } | null =
    null;

  private geometryTarget: HTMLElement | undefined;

  constructor(private readonly onLayoutChange: () => void) {}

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
      getComposerActivityLayout?: () => ComposerFloatLayout;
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
    const resized = viewport.style.height !== "";
    viewport.style.width = width;
    viewport.style.height = height;
    viewport.style.paddingTop = paddingTop;
    viewport.style.paddingBottom = paddingBottom;
    if (resized) {
      this.onLayoutChange();
      publishTranscriptScroll(viewport, {
        type: "resize",
        viewport: readTranscriptViewport(viewport),
      });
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
    if (activity === "stack") {
      this.activityFootprint = { left: 0, right: origin.width, top: 0, bottom: origin.height };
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

  disconnect(): void {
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
