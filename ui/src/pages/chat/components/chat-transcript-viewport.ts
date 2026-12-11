import type { Virtualizer } from "@tanstack/virtual-core";
import { maxTranscriptScrollOffset } from "./chat-transcript-geometry.ts";
import {
  CHAT_TRANSCRIPT_END_THRESHOLD_PX,
  publishTranscriptScroll,
} from "./chat-transcript-scroll-events.ts";

/** Sample an owned end journey through the range owner's existing frame queue. */
export function createTranscriptEndSettlement(
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  isCurrent: () => boolean,
  rowsMeasured: (indexes: readonly number[]) => boolean,
  retry: () => void,
  settled: () => void,
): () => (() => void) | void {
  let previous: string | undefined;
  let stableFrames = 0;
  return () => {
    if (!isCurrent()) {
      previous = undefined;
      stableFrames = 0;
      return undefined;
    }
    const element = virtualizer.scrollElement;
    const last = virtualizer.options.count - 1;
    const max = maxTranscriptScrollOffset(element);
    const geometry = element && `${element.scrollTop}:${max}:${element.clientHeight}`;
    const ready =
      element &&
      max !== null &&
      !virtualizer.isScrolling &&
      Math.abs(max - element.scrollTop) <= 8 &&
      (last < 0 || rowsMeasured([last]));
    stableFrames = ready ? (geometry === previous ? stableFrames + 1 : 1) : 0;
    previous = geometry ?? undefined;
    if (stableFrames >= 3) {
      return () => isCurrent() && settled();
    }
    retry();
    return undefined;
  };
}

export type TranscriptWriteSource = "command" | "maintenance";

export class TranscriptViewport {
  private offset: number | null = null;
  private capturedMax: number | null = null;
  private frame: number | null = null;
  private pendingReconcile: (() => void) | null = null;
  private lastObservedContentSize: number | null = null;
  recordWrite: ((before: number, after: number, source: TranscriptWriteSource) => void) | null =
    null;

  constructor(private readonly afterCommit: (effect: () => void) => void) {}

  /**
   * The only writer of the transcript's scrollTop. Sourced writes are recorded here;
   * unsourced corrections publish their own resize receipt.
   */
  write(
    element: HTMLElement,
    top: number,
    source?: TranscriptWriteSource,
    behavior?: ScrollBehavior,
  ): void {
    const before = element.scrollTop;
    if (source) {
      element.scrollTo({ top, behavior });
      this.recordWrite?.(before, element.scrollTop, source);
    } else {
      element.scrollTop = top;
    }
  }

  private readonly flushReconcile = () => {
    const reconcile = this.pendingReconcile;
    this.cancelReconcile();
    reconcile?.();
  };

  isResizeAnchor(element: HTMLDivElement | null): boolean {
    if (this.offset === null || element === null) {
      return false;
    }
    const max = maxTranscriptScrollOffset(element);
    return (
      max !== null && Math.abs(element.scrollTop - this.offset) <= 1 && this.capturedMax !== max
    );
  }

  recordLayoutCorrection(before: number, after: number): void {
    if (before === after) {
      return;
    }
    if (this.offset !== null && Math.abs(this.offset - before) <= 1) {
      this.offset = after;
      this.capturedMax = after;
    } else {
      this.clear();
    }
  }

  scheduleReconcile(reconcile: () => void, contentSize?: number): void {
    // Native offsets already record geometry; unchanged content needs no deferred read.
    if (contentSize !== undefined) {
      if (contentSize === this.lastObservedContentSize) {
        return;
      }
      this.lastObservedContentSize = contentSize;
    }
    if (this.frame !== null) {
      return;
    }
    this.pendingReconcile = reconcile;
    // A measured range commit can follow before paint; external layout still has a frame fallback.
    this.frame = requestAnimationFrame(this.flushReconcile);
    this.afterCommit(this.flushReconcile);
  }

  cancelReconcile(): void {
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    this.pendingReconcile = null;
  }

  disconnect(): void {
    this.cancelComposerResize();
    this.cancelReconcile();
    this.lastObservedContentSize = null;
  }

  private maxOffset: number | null = null;
  private lastOffset: number | null = null;
  private composerResizePending: { preserveEnd: boolean } | null = null;

  invalidateComposerResize(canFollow: boolean): void {
    this.composerResizePending ??= {
      preserveEnd:
        canFollow &&
        this.maxOffset !== null &&
        this.lastOffset !== null &&
        this.maxOffset - this.lastOffset <= CHAT_TRANSCRIPT_END_THRESHOLD_PX,
    };
  }

  commitComposerResize(
    element: HTMLDivElement | null,
    changed: boolean,
    canFollow: boolean,
    suspended: boolean,
  ) {
    if (!this.composerResizePending || !changed || suspended) {
      // At the height cap, native caret scrolling can move the transcript
      // after overflow settles without producing a viewport ResizeObserver.
      return null;
    }
    const { preserveEnd } = this.composerResizePending;
    this.composerResizePending = null;
    const previousMax = this.maxOffset;
    const previousOffset = this.lastOffset;
    const max = maxTranscriptScrollOffset(element);
    if (!element || max === null) {
      return null;
    }
    const before = element.scrollTop;
    // Use the last committed geometry, not the already-grown scrollport. A
    // native return to its old end can precede the offset observer in this frame.
    const atPreviousEnd =
      previousMax !== null &&
      Math.abs(before - Math.min(previousMax, max)) <= CHAT_TRANSCRIPT_END_THRESHOLD_PX;
    // A shrink can clamp a reader to the end without permission to follow.
    // Only fresh movement toward the old end can supersede that reader policy.
    const resumeFollow =
      !canFollow && atPreviousEnd && this.lastOffset !== null && before > this.lastOffset;
    if (preserveEnd || (atPreviousEnd && (canFollow || resumeFollow))) {
      this.write(element, max);
      // A following structural commit must inherit this corrected edge, not
      // mistake the native editor displacement for reader movement.
      this.offset = element.scrollTop;
      this.capturedMax = max;
    }
    this.maxOffset = max;
    this.lastOffset = element.scrollTop;
    // Native layout can already have clamped the old end before observers run.
    // Publish that real displacement before a following goal/header commit
    // hides the intermediate viewport; otherwise its late scroll looks manual.
    const beforeResize =
      preserveEnd && previousOffset !== null && previousOffset > max && before === max
        ? previousOffset
        : before;
    const correction = { before: beforeResize, after: element.scrollTop, resumeFollow };
    // A native return can reach the old end before the viewport itself resizes.
    if (resumeFollow || previousMax !== max || correction.before !== correction.after) {
      publishTranscriptScroll(element, {
        type: "resize",
        resumeFollow,
        viewport: {
          clientHeight: element.clientHeight,
          scrollHeight: element.scrollHeight,
          scrollTop: correction.after,
        },
        ...(correction.before !== correction.after
          ? { scrollCorrection: { before: correction.before, after: correction.after } }
          : {}),
      });
    }
    return correction;
  }

  cancelComposerResize(): void {
    this.composerResizePending = null;
  }

  isRecordedEnd(offset: number, tolerance = 1): boolean {
    return this.maxOffset !== null && Math.abs(this.maxOffset - offset) <= tolerance;
  }

  recordViewport(element: HTMLDivElement | null, tolerance = 1): boolean {
    // Native offsets must stay current even when no pane commit is needed.
    // Composer resize uses the prior offset to distinguish a return from a clamp.
    this.maxOffset = maxTranscriptScrollOffset(element);
    this.lastOffset = element?.scrollTop ?? null;
    return this.lastOffset !== null && this.isRecordedEnd(this.lastOffset, tolerance);
  }

  holdsEnd(element: HTMLDivElement | null): boolean {
    return (
      element !== null &&
      this.offset !== null &&
      this.capturedMax !== null &&
      Math.abs(element.scrollTop - this.offset) <= 1 &&
      Math.abs(this.capturedMax - this.offset) <= 1
    );
  }

  clear(): void {
    this.cancelComposerResize();
    this.offset = null;
  }

  capture(element: HTMLDivElement | null, tolerance = 1): boolean {
    const atEnd = this.recordViewport(element, tolerance);
    this.captureRecordedOffset(atEnd);
    return atEnd;
  }

  captureRecordedOffset(atEnd: boolean): void {
    this.offset = atEnd ? this.lastOffset : null;
    this.capturedMax = this.maxOffset;
  }

  reconcile(
    element: HTMLDivElement | null,
    canFollow: boolean,
    suspended: boolean,
    follow: () => void,
  ): void {
    // Native return and composer resize need current geometry even while the
    // reader owns scrolling and this anchor cannot follow.
    const atEnd = this.recordViewport(element);
    // A resized viewport can clamp a reader to the end without granting follow.
    if (!canFollow) {
      this.clear();
      return;
    }
    if (suspended || !element || this.maxOffset === null || this.offset === null) {
      return;
    }
    if (atEnd) {
      this.offset = this.lastOffset;
      this.capturedMax = this.maxOffset;
      return;
    }
    if (Math.abs(element.scrollTop - this.offset) > 1) {
      this.clear();
      return;
    }
    // Row measurement moved the end while the reader still rests at its old edge.
    if (this.maxOffset !== this.capturedMax) {
      follow();
    }
  }
}
