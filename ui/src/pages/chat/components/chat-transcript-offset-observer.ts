import { observeElementOffset, type Virtualizer } from "@tanstack/virtual-core";
import { listen } from "../../../lib/reactive/listener.ts";
import { isTranscriptScrollKey, isTranscriptScrollWheel } from "../chat-scroll-input.ts";
import type { ChatScrollToEndOptions } from "../scroll.ts";
import type { TranscriptEndAnchor } from "./chat-transcript-end-anchor.ts";
import { maxTranscriptScrollOffset } from "./chat-transcript-geometry.ts";
import type { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import {
  CHAT_TRANSCRIPT_END_THRESHOLD_PX,
  publishTranscriptScroll,
  subscribeTranscriptScroll,
  type TranscriptScrollObservation,
  writeTranscriptScroll,
} from "./chat-transcript-scroll-events.ts";
import type {
  ChatTranscriptPendingScrollOffset,
  TranscriptMessageTarget,
} from "./chat-transcript-session.ts";

type TranscriptRevealAnchor = { messageKey: string; rowKey: string; top: number };

export class TranscriptOffsetState {
  pendingScrollOffset: ChatTranscriptPendingScrollOffset | null = null;
  scrollCommand:
    | { behavior: ScrollBehavior; target: "end"; offset?: number }
    | {
        behavior: ScrollBehavior;
        target: "message-offset";
        offset?: number;
        anchor?: TranscriptRevealAnchor;
      }
    | { behavior: ScrollBehavior; target: "message"; message: TranscriptMessageTarget }
    | null = null;
  touching = false;
  touchScrolling = false;
  nativeInputActive = false;
  inputTargetsStart = false;
  inputAwaitingScroll = false;
  renderedTouchActive = false;
  maintenanceScrollOffset: number | null = null;
  hiddenOffset: number | null = null;
  syncNativeOffset: ((measurement?: boolean) => void) | null = null;
  readNativeOffset: (() => number | null) | null = null;
  measuringOffset = false;
  recordProgrammaticScroll: ((before: number, after: number, maintenance: boolean) => void) | null =
    null;

  get hasPendingCommand(): boolean {
    return this.pendingScrollOffset !== null || this.scrollCommand !== null;
  }

  get touchActive(): boolean {
    return this.touching || this.touchScrolling;
  }
}

export function isTranscriptMaintenanceScroll(
  state: TranscriptOffsetState,
  element: HTMLDivElement | null,
): boolean {
  return (
    element !== null &&
    state.maintenanceScrollOffset !== null &&
    Math.min(state.maintenanceScrollOffset, maxTranscriptScrollOffset(element) ?? 0) ===
      element.scrollTop
  );
}

export function isTranscriptProgrammaticScroll(
  state: TranscriptOffsetState,
  element: HTMLDivElement | null,
): boolean {
  return (
    state.pendingScrollOffset !== null ||
    isTranscriptMaintenanceScroll(state, element) ||
    (state.scrollCommand !== null &&
      (maxTranscriptScrollOffset(element) ?? 0) - (element?.scrollTop ?? 0) >
        CHAT_TRANSCRIPT_END_THRESHOLD_PX)
  );
}

function issuedEndStatus(
  state: TranscriptOffsetState,
  element: HTMLDivElement | null,
  tolerance: number,
): "pending" | "reached" | "grown" {
  const command = state.scrollCommand;
  if (
    !element ||
    command?.target !== "end" ||
    command.offset === undefined ||
    Math.abs(command.offset - element.scrollTop) > tolerance
  ) {
    return "pending";
  }
  const max = maxTranscriptScrollOffset(element);
  if (max === null || element.scrollTop > max + tolerance) {
    return "pending";
  }
  return max - element.scrollTop <= tolerance ? "reached" : "grown";
}

export function scrollTranscriptToEnd(
  state: TranscriptOffsetState,
  instance: Virtualizer<HTMLDivElement, HTMLElement>,
  { source, behavior }: Required<ChatScrollToEndOptions>,
  cancelScroll: (preserveEnd?: boolean) => void,
  measureSkippedRows: () => void,
  endAnchor: TranscriptEndAnchor,
  prepareEnd: (ready: () => void, isCurrent: () => boolean, native: boolean) => void,
  preparingEnd: boolean,
): void {
  if (source === "auto" && preparingEnd && state.scrollCommand?.target === "end") {
    const command = state.scrollCommand;
    if (
      command.offset !== undefined &&
      command.offset !== maxTranscriptScrollOffset(instance.scrollElement)
    ) {
      prepareEnd(
        () => instance.scrollToEnd({ behavior: command.behavior }),
        () => state.scrollCommand === command,
        true,
      );
    }
    return;
  }
  if (source === "auto" && endAnchor.capture(instance.scrollElement)) {
    return;
  }
  if (source !== "auto" || state.scrollCommand?.target !== "end") {
    cancelScroll();
  } else if (state.scrollCommand.behavior === "smooth" && behavior !== "smooth") {
    measureSkippedRows();
  }
  const command = (state.scrollCommand = {
    behavior,
    target: "end",
    offset: state.scrollCommand?.target === "end" ? state.scrollCommand.offset : undefined,
  });
  const scroll = () => {
    instance.scrollToEnd({ behavior });
    const element = instance.scrollElement;
    if (issuedEndStatus(state, element, 1) === "reached") {
      cancelScroll(true);
    }
    if (behavior !== "smooth" || endAnchor.recordViewport(element)) {
      endAnchor.capture(element);
    }
  };
  if (source === "auto" || behavior === "smooth") {
    prepareEnd(scroll, () => state.scrollCommand === command, source === "auto");
  } else {
    scroll();
  }
}

export function scrollTranscriptOffset(
  state: TranscriptOffsetState,
  host: { layout: TranscriptLayoutOwner; contentElement: HTMLElement | null },
  headerHeight: number,
  offset: number,
  options: { adjustments?: number; behavior?: ScrollBehavior },
  instance: Virtualizer<HTMLDivElement, HTMLElement>,
): void {
  if (options.behavior === undefined && host.contentElement) {
    host.layout.commitRange(host.contentElement, instance.getTotalSize() + headerHeight);
  }
  const element = instance.scrollElement;
  const before = element?.scrollTop ?? 0;
  const command = state.scrollCommand;
  const shrinkingSmoothEnd =
    command?.target === "end" &&
    command.behavior === "smooth" &&
    (options.behavior === "smooth" || options.behavior === "auto") &&
    command.offset !== undefined &&
    offset < command.offset &&
    offset > before;
  if (
    (command?.target === "end" || command?.target === "message-offset") &&
    options.behavior !== undefined
  ) {
    command.offset = offset;
  }
  if (shrinkingSmoothEnd && options.behavior === "smooth") {
    return;
  }
  if (element) {
    writeTranscriptScroll(
      element,
      offset + (options.adjustments ?? 0),
      shrinkingSmoothEnd ? "smooth" : (options.behavior ?? "auto"),
    );
  }
  state.recordProgrammaticScroll?.(before, element?.scrollTop ?? 0, options.behavior === undefined);
}

type OffsetOwner = {
  state: TranscriptOffsetState;
  getScrollElement(): HTMLDivElement | null;
  hasPrepend(): boolean;
  readerMoved(): void;
  releaseAnchor(): void;
  pinMessage?(anchor: TranscriptRevealAnchor): void;
  motionSettled(): void;
  readonly endAnchor: TranscriptEndAnchor;
  canFollowEnd(): boolean;
  followEnd(): void;
  isProgrammaticScroll(): boolean;
  cancelScroll(preserveEnd?: boolean): void;
  onLayoutCorrection(before: number, after: number): void;
  invalidate(): void;
  onOffset(readerDelta: number): void;
  onReaderScroll(towardEnd?: boolean): void;
  onRequestEnd?(): void;
  onNativeScroll?(event: Event): void;
  onComposerLayout(changed: boolean): void;
};

export function observeTranscriptOffset(
  owner: OffsetOwner,
  instance: Virtualizer<HTMLDivElement, HTMLElement>,
  callback: (offset: number, scrolling: boolean) => void,
): () => void {
  const element = owner.getScrollElement();
  let nativeOffset = element?.scrollTop ?? 0;
  let maintenanceRevision = 0;
  let maintenanceFrame: number | null = null;
  let nativeScrollEvent: Event | undefined;
  let touchY: number | undefined;
  const contacts = new Map<number, AbortController>();
  const localTouchY = (event: TouchEvent) =>
    Array.from(event.touches).find((touch) => contacts.has(touch.identifier))?.clientY;
  const publish = (event: TranscriptScrollObservation) => {
    if (element) {
      publishTranscriptScroll(element, event);
    }
  };
  const publishInput = (event: Event) => {
    publish({ type: "input", event, touching: owner.state.touching });
  };
  const publishReaderIntent = (towardEnd?: boolean) => {
    if (towardEnd !== undefined) {
      owner.endAnchor.clear();
    }
    owner.onReaderScroll(towardEnd);
    if (towardEnd && owner.canFollowEnd()) {
      owner.endAnchor.capture(element, CHAT_TRANSCRIPT_END_THRESHOLD_PX);
    }
  };
  const settleMessageReveal = () => {
    const command = owner.state.scrollCommand;
    if (
      command?.target !== "message-offset" ||
      command.offset === undefined ||
      !element ||
      element !== owner.getScrollElement()
    ) {
      return;
    }
    const max = maxTranscriptScrollOffset(element);
    const offset = element.scrollTop;
    if (max === null || Math.abs(offset - Math.min(command.offset, max)) > 1) {
      return;
    }
    const atEnd = max - offset <= CHAT_TRANSCRIPT_END_THRESHOLD_PX;
    owner.state.maintenanceScrollOffset = offset;
    owner.state.scrollCommand = null;
    publishReaderIntent(atEnd);
    if (!atEnd && command.anchor) {
      owner.pinMessage?.(command.anchor);
    }
  };
  let inputGesture = false;
  const recordProgrammaticScroll = (before: number, after: number) => {
    const delta = before - nativeOffset;
    nativeOffset = after;
    publish({
      type: "offset",
      delta,
      scrolling: instance.isScrolling,
      touching: owner.state.touching,
      programmatic: owner.isProgrammaticScroll(),
    });
    if (before !== after) {
      owner.state.nativeInputActive = false;
      inputGesture = false;
      owner.state.maintenanceScrollOffset = after;
      maintenanceRevision += 1;
    }
  };
  const recordVirtualizerScroll = (before: number, after: number, maintenance: boolean) => {
    if (!maintenance) {
      owner.state.inputTargetsStart = false;
    }
    if (maintenance && before !== after) {
      owner.onLayoutCorrection(before, after);
    }
    recordProgrammaticScroll(before, after);
    if (!maintenance) {
      settleMessageReveal();
    }
    if (!maintenance && before === after && after !== instance.scrollOffset) {
      publishOffset(after, instance.isScrolling);
    }
  };
  owner.state.recordProgrammaticScroll = recordVirtualizerScroll;
  const stopCorrections = element
    ? subscribeTranscriptScroll(element, (observation) => {
        if (observation.type === "composer-input") {
          owner.endAnchor.invalidateComposerResize(owner.canFollowEnd());
        } else if (observation.type === "composer-layout") {
          owner.onComposerLayout(observation.changed);
        } else if (observation.type === "before-resize") {
          owner.onComposerLayout(true);
        }
        if (observation.type === "resize" && observation.scrollCorrection) {
          const { before, after } = observation.scrollCorrection;
          recordProgrammaticScroll(before, after);
        }
      })
    : undefined;
  const publishOffset = (offset: number, scrolling: boolean) => {
    if (scrolling && offset !== nativeOffset && owner.state.touchActive) {
      owner.state.touchScrolling = true;
    }
    const delta = offset - nativeOffset;
    nativeOffset = offset;
    if (owner.state.maintenanceScrollOffset !== null) {
      const target = Math.min(
        owner.state.maintenanceScrollOffset,
        maxTranscriptScrollOffset(element) ?? 0,
      );
      const actualOffset = element?.scrollTop;
      owner.state.maintenanceScrollOffset = actualOffset === target ? actualOffset : null;
    }
    if (
      delta < 0 &&
      owner.state.scrollCommand?.target === "end" &&
      owner.state.scrollCommand.behavior !== "smooth" &&
      !isTranscriptMaintenanceScroll(owner.state, element)
    ) {
      owner.cancelScroll();
    }
    const programmatic = owner.isProgrammaticScroll();
    const readerDelta = programmatic || owner.state.scrollCommand !== null ? 0 : delta;
    const tolerance = inputGesture && delta > 0 ? CHAT_TRANSCRIPT_END_THRESHOLD_PX : 1;
    const reachedRecordedEnd = owner.endAnchor.isRecordedEnd(offset, tolerance);
    const atEnd = owner.endAnchor.recordViewport(element, tolerance);
    if (delta !== 0 && !programmatic) {
      if (inputGesture) {
        owner.state.nativeInputActive = true;
      }
      if (delta > 0 && !owner.canFollowEnd() && (reachedRecordedEnd || atEnd)) {
        owner.onReaderScroll(true);
      }
      if (delta > 0 && owner.canFollowEnd()) {
        owner.endAnchor.captureRecordedOffset(atEnd);
      } else {
        owner.endAnchor.clear();
      }
      if (readerDelta !== 0 && owner.state.nativeInputActive) {
        owner.readerMoved();
      }
    }
    publish({
      type: "offset",
      delta,
      scrolling,
      touching: owner.state.touching,
      programmatic,
    });
    owner.onOffset(readerDelta);
    callback(offset, scrolling);
    if (owner.state.touchActive !== owner.state.renderedTouchActive) {
      owner.invalidate();
    }
  };
  const syncOffset = (measurement = false) => {
    if (
      !element?.clientHeight ||
      owner.state.hiddenOffset !== null ||
      element !== owner.getScrollElement() ||
      instance.scrollElement !== element
    ) {
      return;
    }
    const offset = element.scrollTop;
    const logicalOffset = instance.scrollOffset;
    if (offset === logicalOffset) {
      return;
    }
    if (
      offset === nativeOffset &&
      logicalOffset !== null &&
      logicalOffset > offset &&
      offset === maxTranscriptScrollOffset(element)
    ) {
      const modeledHeight =
        instance.getTotalSize() +
        instance.options.scrollMargin +
        (Number.parseFloat(element.style.paddingBottom) || 0);
      if (logicalOffset <= modeledHeight - element.clientHeight) {
        return;
      }
    }
    owner.state.measuringOffset = measurement;
    try {
      publishOffset(offset, instance.isScrolling);
    } finally {
      owner.state.measuringOffset = false;
    }
  };
  owner.state.syncNativeOffset = syncOffset;
  owner.state.readNativeOffset = () =>
    element && element === owner.getScrollElement() ? nativeOffset : null;
  const finishTouch = (event: TouchEvent) => {
    const wasTouchActive = owner.state.touchActive;
    for (const touch of event.changedTouches) {
      contacts.get(touch.identifier)?.abort();
      contacts.delete(touch.identifier);
    }
    owner.state.touching = contacts.size > 0;
    if (owner.state.touching) {
      touchY = localTouchY(event);
      publishInput(event);
      return;
    }
    touchY = undefined;
    if (!instance.isScrolling) {
      owner.state.touchScrolling = false;
    }
    publishInput(event);
    if (wasTouchActive !== owner.state.touchActive) {
      owner.invalidate();
    }
    owner.motionSettled();
  };
  const finishScroll = (event?: Event) => {
    const homeInProgress = event && owner.state.inputTargetsStart && nativeOffset > 0;
    if (!owner.state.inputAwaitingScroll && !homeInProgress) {
      owner.state.nativeInputActive = false;
    }
    if (!owner.state.touching && owner.state.touchScrolling) {
      owner.state.touchScrolling = false;
      owner.invalidate();
    }
  };
  const interrupt = (event: Event) => {
    if (
      event.defaultPrevented ||
      !element ||
      element !== owner.getScrollElement() ||
      instance.scrollElement !== element
    ) {
      return;
    }
    if (event instanceof WheelEvent && !isTranscriptScrollWheel(event, element)) {
      return;
    }
    if (event instanceof KeyboardEvent && !isTranscriptScrollKey(event, element)) {
      return;
    }
    if (event instanceof PointerEvent && event.target !== element) {
      return;
    }
    if (event.type === "touchstart" && event instanceof TouchEvent) {
      for (const { identifier, target } of event.changedTouches) {
        if (target instanceof Node && element.contains(target)) {
          const lifetime = new AbortController();
          contacts.set(identifier, lifetime);
          const finishContact = (release: Event) => {
            if (
              release instanceof TouchEvent &&
              Array.from(release.changedTouches).some((touch) => touch.identifier === identifier)
            ) {
              finishTouch(release);
            }
          };
          for (const type of ["touchend", "touchcancel"]) {
            listen(target, type, finishContact, { passive: true, signal: lifetime.signal });
          }
        }
      }
      owner.state.touching = contacts.size > 0;
      touchY = localTouchY(event);
    }
    owner.endAnchor.cancelComposerResize();
    owner.releaseAnchor();
    owner.state.maintenanceScrollOffset = null;
    owner.state.nativeInputActive = true;
    owner.state.inputTargetsStart = event instanceof KeyboardEvent && event.key === "Home";
    inputGesture = true;
    owner.state.inputAwaitingScroll = true;
    publishInput(event);
    if (
      event.type !== "touchstart" ||
      owner.state.scrollCommand ||
      owner.state.pendingScrollOffset
    ) {
      owner.cancelScroll();
    }
    syncOffset();
    if (
      event instanceof KeyboardEvent &&
      event.key === "End" &&
      event.target === element &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      owner.onRequestEnd
    ) {
      event.preventDefault();
      owner.onRequestEnd();
      return;
    }
    const towardEnd =
      event instanceof WheelEvent
        ? event.deltaY > 0
        : event instanceof KeyboardEvent
          ? ["ArrowDown", "PageDown", "End"].includes(event.key) ||
            (event.key === " " && !event.shiftKey)
          : undefined;
    publishReaderIntent(towardEnd);
  };
  const moveTouch = (event: TouchEvent) => {
    const nextY = localTouchY(event);
    if (touchY !== undefined && nextY !== undefined && nextY < touchY) {
      publishReaderIntent(true);
    }
    touchY = nextY;
    publishInput(event);
  };
  const captureScroll = (event: Event) => {
    owner.onComposerLayout(true);
    if (event.target === element) {
      nativeScrollEvent = event;
      owner.state.inputAwaitingScroll = false;
    }
  };
  const listeners = new AbortController();
  const passive = { passive: true, signal: listeners.signal };
  if (element) {
    listen(element, "scroll", captureScroll, { ...passive, capture: true });
    listen(element, "touchmove", moveTouch, passive);
    for (const type of ["wheel", "touchstart", "pointerdown"]) {
      listen(element, type, interrupt, passive);
    }
    listen(element, "keydown", interrupt, { signal: listeners.signal });
    listen(element, "scrollend", finishScroll, passive);
  }
  const cleanup = observeElementOffset(instance, (offset, scrolling) => {
    const event = nativeScrollEvent;
    nativeScrollEvent = undefined;
    if (element !== owner.getScrollElement()) {
      return;
    }
    const command = owner.state.scrollCommand;
    const lostOffset = offset === 0 && !element?.clientHeight ? nativeOffset : null;
    const hiddenOffset = owner.state.hiddenOffset ?? lostOffset;
    publishOffset(hiddenOffset ?? offset, scrolling);
    settleMessageReveal();
    if (event?.currentTarget === element && hiddenOffset === null) {
      owner.onNativeScroll?.(event);
    }
    if (scrolling && owner.state.maintenanceScrollOffset !== null) {
      const revision = maintenanceRevision;
      if (maintenanceFrame !== null) {
        cancelAnimationFrame(maintenanceFrame);
      }
      maintenanceFrame = requestAnimationFrame(() => {
        maintenanceFrame = null;
        if (revision === maintenanceRevision) {
          owner.state.maintenanceScrollOffset = null;
        }
      });
    }
    if (!scrolling) {
      finishScroll();
    }
    if (!scrolling && owner.hasPrepend()) {
      owner.invalidate();
    }
    const status = issuedEndStatus(owner.state, element, scrolling ? 0 : 1);
    if (status === "reached") {
      owner.cancelScroll(true);
    } else if (
      !scrolling &&
      status === "grown" &&
      command === owner.state.scrollCommand &&
      command?.behavior === "smooth" &&
      element === owner.getScrollElement() &&
      !owner.state.touchActive
    ) {
      // Row measurement can move the bottom after the virtualizer stops retargeting.
      // Renew only on arrival at our issued offset, through the normal measured end path.
      owner.followEnd();
    }
  });
  return () => {
    if (maintenanceFrame !== null) {
      cancelAnimationFrame(maintenanceFrame);
    }
    if (owner.state.syncNativeOffset === syncOffset) {
      owner.state.syncNativeOffset = null;
      owner.state.readNativeOffset = null;
      owner.state.hiddenOffset = null;
    }
    if (owner.state.recordProgrammaticScroll === recordVirtualizerScroll) {
      owner.state.recordProgrammaticScroll = null;
      owner.state.maintenanceScrollOffset = null;
    }
    cleanup?.();
    stopCorrections?.();
    for (const lifetime of contacts.values()) {
      lifetime.abort();
    }
    contacts.clear();
    owner.state.touching = false;
    owner.state.touchScrolling = false;
    owner.state.nativeInputActive = false;
    owner.state.inputTargetsStart = false;
    listeners.abort();
  };
}
