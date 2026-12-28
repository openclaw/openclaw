import type { Rect, Virtualizer } from "@tanstack/virtual-core";
import {
  resolveTranscriptScrollMargin,
  syncScrollMargin,
  type createPositionRailGutter,
} from "./chat-transcript-geometry.ts";
import { type TranscriptLayoutOwner, unscaledBorderBox } from "./chat-transcript-layout-owner.ts";
import { writeTranscriptScroll } from "./chat-transcript-scroll-events.ts";

type ViewportRectOwner = {
  getScrollElement(): HTMLDivElement | null;
  getHeaderHeight(): number;
  positionRail: Pick<ReturnType<typeof createPositionRailGutter>, "read" | "sync">;
  commitComposerResize(): void;
  measureConnectedRows(): boolean;
  queueRowMeasure(): void;
  onViewportResize(): void;
  layout: TranscriptLayoutOwner;
  invalidate(): void;
};

function sameDimension(previous: number | null | undefined, next: number): boolean {
  return previous != null && Math.abs(previous - next) < 0.5;
}

export class TranscriptViewportRect {
  private observedWidth: number | null = null;
  private observedHeight: number | null = null;
  private syncRect: (() => void) | null = null;

  constructor(private readonly owner: ViewportRectOwner) {}

  commit(widthChanged: boolean): void {
    this.owner.positionRail.sync();
    if (!widthChanged) {
      return;
    }
    const rect = this.owner.getScrollElement()?.getBoundingClientRect();
    if (!rect?.width || !rect.height) {
      return;
    }
    this.observedWidth = Math.round(rect.width);
    this.owner.measureConnectedRows();
  }

  sync(): void {
    this.syncRect?.();
  }

  readonly observe = (
    instance: Virtualizer<HTMLDivElement, HTMLElement>,
    callback: (rect: Rect) => void,
  ): (() => void) => {
    let delivered = false;
    let previousTop: number | undefined;
    let hadStrip = false;
    const deliverRect = (rect: Rect) => {
      if (instance.scrollElement !== this.owner.getScrollElement() || !rect.width || !rect.height) {
        return;
      }
      const scrollMargin = resolveTranscriptScrollMargin(
        instance.scrollElement,
        this.owner.getHeaderHeight(),
      );
      if (
        delivered &&
        scrollMargin === instance.options.scrollMargin &&
        sameDimension(this.observedWidth, rect.width) &&
        sameDimension(this.observedHeight, rect.height) &&
        sameDimension(instance.scrollRect?.width, rect.width) &&
        sameDimension(instance.scrollRect?.height, rect.height)
      ) {
        return;
      }
      const thread = instance.scrollElement;
      const shell = thread?.closest(".shell--merged-chat-chrome");
      if (thread && shell) {
        const top = thread.getBoundingClientRect().top;
        const hasStrip = shell.hasAttribute("data-update-strip");
        const delta = top - (previousTop ?? top);
        if (
          (hasStrip || hadStrip) &&
          delta &&
          thread.scrollTop > 0 &&
          this.observedWidth === rect.width
        ) {
          writeTranscriptScroll(thread, thread.scrollTop + delta, "instant");
        }
        previousTop = top;
        hadStrip = hasStrip;
      }
      delivered = true;
      const railGeometry = this.owner.positionRail.read();
      this.owner.commitComposerResize();
      const widthChanged =
        this.observedWidth !== null && !sameDimension(this.observedWidth, rect.width);
      const heightChanged =
        this.observedHeight !== null && !sameDimension(this.observedHeight, rect.height);
      this.observedWidth = rect.width;
      this.observedHeight = rect.height;
      syncScrollMargin(instance, scrollMargin);
      callback(rect);
      if (railGeometry) {
        this.owner.layout.restoreRows(
          instance,
          railGeometry.columnWidth,
          rect.width,
          railGeometry.gutter,
        );
      }
      if (widthChanged) {
        this.owner.measureConnectedRows();
        this.owner.queueRowMeasure();
      }
      this.owner.positionRail.sync(railGeometry);
      if (widthChanged || heightChanged) {
        this.owner.onViewportResize();
        this.owner.invalidate();
      }
    };
    const syncRect = () => {
      const element = instance.scrollElement;
      if (element?.getClientRects().length) {
        const rect = unscaledBorderBox(element);
        deliverRect({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    };
    this.syncRect = syncRect;
    syncRect();
    const element = instance.scrollElement;
    const ResizeObserver = instance.targetWindow?.ResizeObserver;
    const observer =
      element && ResizeObserver
        ? new ResizeObserver(([entry]) => {
            const box = entry?.borderBoxSize?.[0];
            if (box) {
              deliverRect({ width: Math.round(box.inlineSize), height: Math.round(box.blockSize) });
            } else {
              syncRect();
            }
          })
        : null;
    if (element) {
      observer?.observe(element, { box: "border-box" });
    }
    return () => {
      observer?.disconnect();
      if (this.syncRect === syncRect) {
        this.syncRect = null;
      }
    };
  };
}
