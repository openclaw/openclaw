import { observeElementOffset, type Virtualizer } from "@tanstack/virtual-core";
import { listen } from "../../../lib/reactive/listener.ts";
import {
  forecastTranscriptWheelDelta,
  isTranscriptScrollKey,
  isTranscriptScrollWheel,
} from "../chat-scroll-input.ts";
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
  type TranscriptNativeScroll,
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
  offset?: number,
  maintenanceTarget = state.maintenanceScrollOffset,
): boolean {
  return (
    element !== null &&
    maintenanceTarget !== null &&
    Math.min(maintenanceTarget, maxTranscriptScrollOffset(element) ?? 0) ===
      (offset ?? element.scrollTop)
  );
}

export function isTranscriptProgrammaticScroll(
  state: TranscriptOffsetState,
  element: HTMLDivElement | null,
  offset?: number,
  maintenanceTarget = state.maintenanceScrollOffset,
  command = state.scrollCommand,
): boolean {
  return (
    state.pendingScrollOffset !== null ||
    isTranscriptMaintenanceScroll(state, element, offset, maintenanceTarget) ||
    (command !== null &&
      (maxTranscriptScrollOffset(element) ?? 0) - (offset ?? element?.scrollTop ?? 0) >
        CHAT_TRANSCRIPT_END_THRESHOLD_PX)
  );
}

function hasReachedIssuedEnd(
  state: TranscriptOffsetState,
  element: HTMLDivElement | null,
  tolerance: number,
): boolean {
  const command = state.scrollCommand;
  if (!element || command?.target !== "end" || command.offset === undefined) {
    return false;
  }
  const max = maxTranscriptScrollOffset(element);
  return (
    max !== null &&
    Math.abs(command.offset - element.scrollTop) <= tolerance &&
    Math.abs(max - element.scrollTop) <= tolerance
  );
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
    if (hasReachedIssuedEnd(state, element, 1)) {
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
    options.behavior === "auto" &&
    command.offset !== undefined &&
    offset < command.offset &&
    offset > before;
  if (
    (command?.target === "end" || command?.target === "message-offset") &&
    options.behavior !== undefined
  ) {
    command.offset = offset;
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
  isProgrammaticScroll(): boolean;
  isMaintenanceScroll(command?: TranscriptOffsetState["scrollCommand"]): boolean;
  cancelScroll(preserveEnd?: boolean): void;
  onLayoutCorrection(before: number, after: number): void;
  invalidate(): void;
  onOffset(readerDelta: number): void;
  onWheel?(delta: number): void;
  onReaderScroll(towardEnd?: boolean): void;
  onNativeScroll?: (scroll: TranscriptNativeScroll) => void;
  onHistoryIntent?: (event: Event) => void;
  onRequestEnd?(): void;
  onComposerLayout(changed: boolean): void;
};

export function observeTranscriptOffset(
  owner: OffsetOwner,
  instance: Virtualizer<HTMLDivElement, HTMLElement>,
  callback: (offset: number, scrolling: boolean) => void,
): () => void {
  const element = owner.getScrollElement();
  let nativeOffset = element?.scrollTop ?? 0;
  // Measurement may synchronize TanStack before the native event arrives.
  // Only delivered native movement or an owned write may consume pane policy's baseline.
  let nativePolicyOffset = nativeOffset;
  // Late native echoes must not become reader intent after the event receipt retires.
  let maintenanceTarget: number | null = null;
  let maintenanceRevision = 0;
  let maintenanceFrame: number | null = null;
  const acknowledgeMaintenanceOffset = (offset: number) => {
    maintenanceTarget = owner.state.maintenanceScrollOffset = offset;
    maintenanceRevision += 1;
  };
  const retireMaintenanceOffset = () => {
    if (owner.state.maintenanceScrollOffset === null) {
      return;
    }
    const revision = maintenanceRevision;
    if (maintenanceFrame !== null) {
      cancelAnimationFrame(maintenanceFrame);
    }
    // Later native listeners can run after microtasks from this observer.
    // Retire every delivered receipt, including idle and explicit synchronization.
    maintenanceFrame = requestAnimationFrame(() => {
      maintenanceFrame = null;
      if (revision === maintenanceRevision) {
        owner.state.maintenanceScrollOffset = null;
      }
    });
  };
  type CapturedNativeScroll = {
    scroll: TranscriptNativeScroll;
    before: number;
    acknowledgedOffset: number;
    retiring: boolean;
    command: TranscriptOffsetState["scrollCommand"];
  };
  let capturedNativeScroll: CapturedNativeScroll | null = null;
  let touchY: number | undefined;
  const contacts = new Map<number, AbortController>();
  const localTouchY = (event: TouchEvent) =>
    Array.from(event.touches).find((touch) => contacts.has(touch.identifier))?.clientY;
  const publish = (event: TranscriptScrollObservation) => {
    if (element) {
      publishTranscriptScroll(element, event);
    }
  };
  const publishInput = (event: Event) =>
    publish({ type: "input", event, touching: owner.state.touching });
  // Reconnection can reuse both viewport and virtualizer. The installed write
  // hook prevents old callbacks from retiring a successor or capturing its tail.
  const publishReaderIntent = (towardEnd?: boolean) => {
    owner.endAnchor.clear();
    owner.onReaderScroll(towardEnd);
    // Native movement may precede wheel delivery; capture the return even without another offset.
    if (
      towardEnd &&
      currentViewport() &&
      owner.state.recordProgrammaticScroll === recordVirtualizerScroll &&
      owner.canFollowEnd()
    ) {
      owner.endAnchor.capture(element, CHAT_TRANSCRIPT_END_THRESHOLD_PX);
    }
  };
  const settleMessageReveal = () => {
    const command = owner.state.scrollCommand;
    if (
      command?.target !== "message-offset" ||
      command.offset === undefined ||
      !element ||
      !currentViewport() ||
      owner.state.recordProgrammaticScroll !== recordVirtualizerScroll
    ) {
      return;
    }
    const max = maxTranscriptScrollOffset(element);
    const offset = element.scrollTop;
    if (max === null || Math.abs(offset - Math.min(command.offset, max)) > 1) {
      return;
    }
    const atEnd = max - offset <= CHAT_TRANSCRIPT_END_THRESHOLD_PX;
    acknowledgeMaintenanceOffset(offset);
    retireMaintenanceOffset();
    const revision = maintenanceRevision;
    owner.state.scrollCommand = null;
    publishReaderIntent(atEnd);
    if (
      !atEnd &&
      command.anchor &&
      currentViewport() &&
      owner.state.recordProgrammaticScroll === recordVirtualizerScroll &&
      maintenanceRevision === revision &&
      !owner.state.hasPendingCommand
    ) {
      owner.pinMessage?.(command.anchor);
    }
  };
  let inputGesture = false;
  const recordProgrammaticScroll = (before: number, after: number) => {
    const delta = before - nativeOffset;
    // Writers report after moving the element. Classify preceding movement at
    // its old coordinate/target, before the new correction owns the viewport.
    const programmatic = isTranscriptProgrammaticScroll(
      owner.state,
      element,
      before,
      maintenanceTarget,
    );
    nativeOffset = after;
    // Record a real write before subscribers can remap the viewport. An exact
    // composer correction can cover a browser clamp captured before layout.
    if (before !== after) {
      owner.state.nativeInputActive = false;
      inputGesture = false;
      nativePolicyOffset = after;
      acknowledgeMaintenanceOffset(after);
      const captured = capturedNativeScroll;
      if (captured) {
        // Publishing the original root fact must not rewind a newer owned write.
        captured.acknowledgedOffset = after;
      }
      if (
        captured &&
        !captured.retiring &&
        ((before === captured.before && after === captured.scroll.viewport.scrollTop) ||
          (after === captured.before && before === captured.scroll.viewport.scrollTop))
      ) {
        captured.scroll = { ...captured.scroll, programmatic: true, maintenance: true };
      }
    }
    publish({
      type: "offset",
      delta,
      scrolling: instance.isScrolling,
      touching: owner.state.touching,
      programmatic,
    });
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
  const reconcileMaintenanceOffset = () => {
    if (maintenanceTarget !== null) {
      const target = Math.min(maintenanceTarget, maxTranscriptScrollOffset(element) ?? 0);
      const actualOffset = element?.scrollTop;
      maintenanceTarget = owner.state.maintenanceScrollOffset =
        actualOffset === target ? actualOffset : null;
      maintenanceRevision += 1;
    }
  };
  const readNativeScroll = (offset: number): CapturedNativeScroll => {
    reconcileMaintenanceOffset();
    const viewport = {
      scrollTop: offset,
      clientHeight: element?.clientHeight ?? 0,
      scrollHeight: element?.scrollHeight ?? 0,
    };
    const delta = offset - nativePolicyOffset;
    const command = owner.state.scrollCommand;
    // Measurement sync can consume the numeric offset before this event. Decide
    // retirement from pane policy's movement and the OLD maintenance target.
    // Smooth preparation can carry motion from the preceding native journey.
    const retiringCommand =
      delta < 0 &&
      command?.target === "end" &&
      command.behavior !== "smooth" &&
      owner.state.pendingScrollOffset === null &&
      !isTranscriptMaintenanceScroll(owner.state, element, offset, maintenanceTarget)
        ? command
        : null;
    const preparedCommand = retiringCommand ? null : command;
    return {
      scroll: {
        viewport,
        delta,
        programmatic: isTranscriptProgrammaticScroll(
          owner.state,
          element,
          offset,
          maintenanceTarget,
          preparedCommand,
        ),
        maintenance: owner.isMaintenanceScroll(preparedCommand),
      },
      before: nativeOffset,
      acknowledgedOffset: offset,
      retiring: false,
      command: retiringCommand,
    };
  };
  const publishOffset = (offset: number, scrolling: boolean, captured?: CapturedNativeScroll) => {
    const scroll = captured?.scroll;
    if (captured) {
      nativePolicyOffset = captured.acknowledgedOffset;
    }
    // Native policy uses only the root event's captured geometry. Explicit
    // synchronization and idle notifications do not manufacture reader input.
    if (scrolling && offset !== nativeOffset && owner.state.touchActive) {
      owner.state.touchScrolling = true;
    }
    const delta = offset - nativeOffset;
    nativeOffset = offset;
    reconcileMaintenanceOffset();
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
    // Preparation receives movement before vendor range selection; pane policy
    // consumes the captured viewport before subscribers can replace that range.
    owner.onOffset(readerDelta);
    if (scroll) {
      owner.onNativeScroll?.(scroll);
    }
    publish({
      type: "offset",
      delta,
      scrolling,
      touching: owner.state.touching,
      programmatic,
    });
    callback(offset, scrolling);
    if (owner.state.touchActive !== owner.state.renderedTouchActive) {
      owner.invalidate();
    }
    retireMaintenanceOffset();
  };
  const syncOffset = (measurement = false) => {
    if (!element || element !== owner.getScrollElement() || instance.scrollElement !== element) {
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
      owner.onHistoryIntent?.(event);
      return;
    }
    touchY = undefined;
    if (!instance.isScrolling) {
      owner.state.touchScrolling = false;
    }
    publishInput(event);
    owner.onHistoryIntent?.(event);
    if (wasTouchActive !== owner.state.touchActive) {
      owner.invalidate();
    }
    owner.motionSettled();
  };
  const finishScroll = () => {
    if (!owner.state.inputAwaitingScroll) {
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
    const wheelDelta =
      event instanceof WheelEvent && owner.onWheel
        ? forecastTranscriptWheelDelta(event, element)
        : 0;
    owner.endAnchor.cancelComposerResize();
    owner.releaseAnchor();
    maintenanceTarget = owner.state.maintenanceScrollOffset = null;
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
    const beforeSync = nativeOffset;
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
        ? isTranscriptScrollWheel(event, element)
          ? event.deltaY > 0
          : undefined
        : event instanceof KeyboardEvent
          ? ["ArrowDown", "PageDown", "End"].includes(event.key) ||
            (event.key === " " && !event.shiftKey)
          : undefined;
    publishReaderIntent(towardEnd);
    if (wheelDelta) {
      const observed = nativeOffset - beforeSync;
      const remaining =
        Math.sign(observed) === Math.sign(wheelDelta)
          ? Math.sign(wheelDelta) * Math.max(0, Math.abs(wheelDelta) - Math.abs(observed))
          : wheelDelta;
      owner.onWheel?.(remaining);
    }
    // Keydown policy runs after the thread's delegated link handling instead.
    if (event.type === "wheel" || event.type === "touchstart") {
      owner.onHistoryIntent?.(event);
    }
  };
  const moveTouch = (event: TouchEvent) => {
    const nextY = localTouchY(event);
    if (touchY !== undefined && nextY !== undefined && nextY < touchY) {
      publishReaderIntent(true);
    }
    touchY = nextY;
    publishInput(event);
    owner.onHistoryIntent?.(event);
  };
  const currentViewport = () =>
    element !== null && element === owner.getScrollElement() && instance.scrollElement === element;
  const captureScroll = (event: Event) => {
    if (event.target !== element || !element) {
      // Child scrolling can resize the composer without becoming transcript input.
      owner.onComposerLayout(true);
      return;
    }
    if (!currentViewport()) {
      return;
    }
    // Assign before callbacks: a nested delivery or disconnect wins this identity.
    const captured = (capturedNativeScroll = readNativeScroll(element.scrollTop));
    owner.state.inputAwaitingScroll = false;
    owner.onComposerLayout(true);
    if (capturedNativeScroll !== captured || !currentViewport()) {
      if (capturedNativeScroll === captured) {
        capturedNativeScroll = null;
      }
      return;
    }
    if (
      captured.command &&
      owner.state.scrollCommand === captured.command &&
      !captured.scroll.maintenance
    ) {
      // Only genuine composer corrections may promote the original fact. A
      // cancellation writing the inverse pair must remain a later owned write.
      captured.retiring = true;
      try {
        owner.cancelScroll();
      } finally {
        captured.retiring = false;
      }
      if (!currentViewport() && capturedNativeScroll === captured) {
        capturedNativeScroll = null;
      }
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
    const captured = scrolling ? capturedNativeScroll : null;
    if (scrolling) {
      capturedNativeScroll = null;
    }
    // A newer nested native delivery already published this observer's state.
    if (scrolling && captured === null) {
      return;
    }
    if (element !== owner.getScrollElement()) {
      return;
    }
    publishOffset(offset, scrolling, captured ?? undefined);
    settleMessageReveal();
    // The offset observer already owns idle detection on browsers without
    // scrollend. Release touch-held history through that same lifecycle.
    if (!scrolling) {
      finishScroll();
    }
    if (!scrolling && owner.hasPrepend()) {
      owner.invalidate();
    }
    if (hasReachedIssuedEnd(owner.state, element, scrolling ? 0 : 1)) {
      owner.cancelScroll(true);
    }
  });
  return () => {
    capturedNativeScroll = null;
    maintenanceTarget = null;
    if (maintenanceFrame !== null) {
      cancelAnimationFrame(maintenanceFrame);
    }
    if (owner.state.syncNativeOffset === syncOffset) {
      owner.state.syncNativeOffset = null;
      owner.state.readNativeOffset = null;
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
