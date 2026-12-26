/* @vitest-environment jsdom */
import { Virtualizer } from "@tanstack/virtual-core";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  canAutoFollowChat,
  type ChatScrollHost,
  handleChatScroll,
  handleChatScrollTakeover,
} from "../scroll.ts";
import { contact } from "../test-helpers/chat-transcript-native.tsx";
import { TranscriptEndAnchor } from "./chat-transcript-end-anchor.ts";
import { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import {
  isTranscriptProgrammaticScroll,
  observeTranscriptOffset,
  scrollTranscriptOffset,
  scrollTranscriptToEnd,
  TranscriptOffsetState,
} from "./chat-transcript-offset-observer.ts";
import { publishTranscriptScroll } from "./chat-transcript-scroll-events.ts";
import { createTranscriptPresentation } from "./chat-transcript-session.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  resizeObservers,
} from "./chat-transcript.test-support.ts";

function offsetVirtualizer(element: HTMLDivElement, estimate: number) {
  const virtualizer = new Virtualizer<HTMLDivElement, HTMLElement>({
    count: 0,
    getScrollElement: () => element,
    estimateSize: () => estimate,
    scrollToFn: () => {},
    observeElementRect: () => () => {},
    observeElementOffset: () => () => {},
  });
  virtualizer.scrollElement = element;
  return virtualizer;
}

type OffsetOwner = Parameters<typeof observeTranscriptOffset>[0];

function offsetOwner(
  state: TranscriptOffsetState,
  element: HTMLDivElement,
  overrides: Partial<OffsetOwner> = {},
): OffsetOwner {
  return {
    state,
    getScrollElement: () => element,
    endAnchor: new TranscriptEndAnchor(() => {}),
    hasPrepend: () => false,
    readerMoved: () => {},
    releaseAnchor: () => {},
    motionSettled: () => {},
    canFollowEnd: () => false,
    isProgrammaticScroll: () => isTranscriptProgrammaticScroll(state, element),
    cancelScroll: () => {},
    onLayoutCorrection: () => {},
    invalidate: () => {},
    onOffset: () => {},
    onReaderScroll: () => {},
    onComposerLayout: () => {},
    ...overrides,
  };
}

it.each(["instant", "smooth", "cancelled", "end"] as const)(
  "hands a revealed message to the reader only on arrival: %s",
  (arrival) => {
    const element = document.createElement("div");
    Object.defineProperties(element, {
      clientHeight: { value: 300 },
      scrollHeight: { value: 1000 },
    });
    const state = new TranscriptOffsetState();
    const virtualizer = offsetVirtualizer(element, 100);
    virtualizer.targetWindow = window;
    const pinMessage = vi.fn();
    const onReaderScroll = vi.fn();
    onTestFinished(
      observeTranscriptOffset(
        offsetOwner(state, element, { pinMessage, onReaderScroll }),
        virtualizer,
        () => {},
      ),
    );
    const anchor = { messageKey: "original", rowKey: "original-row", top: 150 };
    const offset = arrival === "end" ? 700 : 400;
    state.scrollCommand = {
      target: "message-offset",
      behavior: arrival === "smooth" ? "smooth" : "auto",
      offset,
      anchor,
    };
    state.recordProgrammaticScroll?.(0, 0, false);
    expect(pinMessage).not.toHaveBeenCalled();
    if (arrival === "cancelled") {
      state.scrollCommand = null;
    }
    element.scrollTop = offset;
    if (arrival === "smooth") {
      element.dispatchEvent(new Event("scroll"));
    } else {
      state.recordProgrammaticScroll?.(0, offset, false);
    }
    expect(state.scrollCommand).toBeNull();
    if (arrival === "instant" || arrival === "smooth") {
      expect(pinMessage).toHaveBeenCalledExactlyOnceWith(anchor);
      expect(onReaderScroll).toHaveBeenCalledWith(false);
    } else {
      expect(pinMessage).not.toHaveBeenCalled();
      if (arrival === "end") {
        expect(onReaderScroll).toHaveBeenCalledWith(true);
      }
    }
  },
);

it("waits for measured rows before renewing a growing end destination", () => {
  const element = document.createElement("div");
  Object.defineProperties(element, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 1540 },
  });
  const state = new TranscriptOffsetState();
  const command = { target: "end", behavior: "smooth", offset: 1000 } as const;
  state.scrollCommand = command;
  const virtualizer = offsetVirtualizer(element, 120);
  const scroll = vi.spyOn(virtualizer, "scrollToEnd").mockImplementation(() => {});
  const prepare = vi.fn<Parameters<typeof scrollTranscriptToEnd>[6]>();
  const cancel = vi.fn();
  scrollTranscriptToEnd(
    state,
    virtualizer,
    { source: "auto", behavior: "instant" },
    cancel,
    vi.fn(),
    new TranscriptEndAnchor(() => {}),
    prepare,
    true,
  );
  expect(scroll).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect(state.scrollCommand).toBe(command);
  expect(prepare).toHaveBeenCalledOnce();
  const [ready, isCurrent, native] = prepare.mock.calls[0]!;
  expect(native).toBe(true);
  expect(isCurrent()).toBe(true);
  ready();
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ behavior: "smooth" });
  state.scrollCommand = null;
  expect(isCurrent()).toBe(false);
});

it("keeps a shorter end request smooth while the native viewport is still travelling", () => {
  const element = document.createElement("div");
  element.scrollTop = 921;
  const nativeScroll = vi.fn();
  element.scrollTo = nativeScroll;
  const virtualizer = offsetVirtualizer(element, 120);
  const state = new TranscriptOffsetState();
  state.scrollCommand = { target: "end", behavior: "smooth", offset: 960 };
  scrollTranscriptOffset(
    state,
    { layout: new TranscriptLayoutOwner(vi.fn()), contentElement: null },
    0,
    943,
    { behavior: "auto" },
    virtualizer,
  );
  expect(nativeScroll).toHaveBeenCalledExactlyOnceWith({ top: 943, behavior: "smooth" });
});

function createWheelForecastObserver() {
  const element = document.createElement("div");
  Object.defineProperties(element, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 5000 },
  });
  element.scrollTop = 1000;
  const state = new TranscriptOffsetState();
  const virtualizer = offsetVirtualizer(element, 120);
  virtualizer.scrollOffset = 1000;
  virtualizer.targetWindow = window;
  const onWheel = vi.fn();
  const onOffset = vi.fn();
  onTestFinished(
    observeTranscriptOffset(
      offsetOwner(state, element, {
        onOffset,
        onWheel,
      }),
      virtualizer,
      (offset) => {
        virtualizer.scrollOffset = offset;
      },
    ),
  );
  onWheel.mockClear();
  onOffset.mockClear();
  return { element, state, virtualizer, onWheel, onOffset };
}

it("releases detached contacts without losing another contact on the same target", () => {
  const { element, state } = createWheelForecastObserver();
  document.body.append(element);
  onTestFinished(() => element.remove());
  const target = element.appendChild(document.createElement("p"));
  const first = contact(1, target);
  const last = contact(2, target);
  target.dispatchEvent(
    new TouchEvent("touchstart", {
      touches: [first, last],
      changedTouches: [first, last],
      bubbles: true,
    }),
  );
  target.remove();
  target.dispatchEvent(
    new TouchEvent("touchend", { touches: [last], changedTouches: [first], bubbles: true }),
  );
  expect(state.touchActive).toBe(true);
  target.dispatchEvent(
    new TouchEvent("touchcancel", { touches: [], changedTouches: [last], bubbles: true }),
  );
  expect(state.touchActive).toBe(false);
});

it.each([
  { name: "pixel", options: {}, expected: true },
  { name: "horizontal", options: { deltaX: 300 }, expected: false },
  { name: "line", options: { deltaMode: WheelEvent.DOM_DELTA_LINE }, expected: false },
  { name: "page", options: { deltaMode: WheelEvent.DOM_DELTA_PAGE }, expected: false },
  { name: "zoom", options: { ctrlKey: true }, expected: false },
  { name: "meta", options: { metaKey: true }, expected: false },
  { name: "alt", options: { altKey: true }, expected: false },
  { name: "shift", options: { shiftKey: true }, expected: false },
])("forecasts eligible $name wheel input without consuming it", ({ options, expected }) => {
  const { element, virtualizer, onWheel } = createWheelForecastObserver();
  const event = new WheelEvent("wheel", { deltaY: 240, cancelable: true, ...options });
  element.dispatchEvent(event);
  expect(onWheel.mock.calls).toEqual(expected ? [[240]] : []);
  expect(event.defaultPrevented).toBe(false);
  expect(element.scrollTop).toBe(1000);
  expect(virtualizer.scrollOffset).toBe(1000);
});

it.each([
  { name: "consumed", top: 50, behavior: "auto", cancelled: false, expected: false },
  { name: "chained", top: 0, behavior: "auto", cancelled: false, expected: true },
  { name: "contained", top: 0, behavior: "contain", cancelled: false, expected: false },
  { name: "blocked", top: 0, behavior: "none", cancelled: false, expected: false },
  { name: "cancelled", top: 0, behavior: "auto", cancelled: true, expected: false },
])(
  "forecasts only $name nested wheel movement that can reach the transcript",
  ({ top, behavior, cancelled, expected }) => {
    const { element, onWheel } = createWheelForecastObserver();
    const nested = document.createElement("div");
    nested.style.overflowY = "auto";
    nested.style.overscrollBehaviorY = behavior;
    Object.defineProperties(nested, {
      clientHeight: { value: 100 },
      scrollHeight: { value: 500 },
    });
    nested.scrollTop = top;
    if (cancelled) {
      nested.addEventListener("wheel", (event) => event.preventDefault(), { once: true });
    }
    element.append(nested);
    nested.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -240, bubbles: true, cancelable: true }),
    );
    expect(onWheel.mock.calls).toEqual(expected ? [[-240]] : []);
  },
);

it.each([
  { direction: 1, consumed: 100, remaining: 140 },
  { direction: -1, consumed: 100, remaining: 140 },
  { direction: 1, consumed: 240, remaining: 0 },
  { direction: -1, consumed: 240, remaining: 0 },
])(
  "retains the wheel input after discounting $consumed px of native travel ($direction)",
  ({ direction, consumed, remaining }) => {
    const { element, virtualizer, onWheel, onOffset } = createWheelForecastObserver();
    element.scrollTop += direction * consumed;
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: direction * 240 }));
    expect(onOffset).toHaveBeenCalledExactlyOnceWith(direction * consumed);
    expect(onWheel).toHaveBeenCalledExactlyOnceWith(direction * remaining);
    expect(virtualizer.scrollOffset).toBe(1000 + direction * consumed);
  },
);

it.each([false, true])(
  "classifies an idle or pending offset without layout (pending: %s)",
  (pending) => {
    const state = new TranscriptOffsetState();
    if (pending) {
      state.pendingScrollOffset = { offset: 200, stableFrames: 0, zeroMaxFrames: 0 };
      state.maintenanceScrollOffset = 100;
    }
    const element = document.createElement("div");
    const readGeometry = vi.fn(() => 100);
    for (const key of ["scrollTop", "scrollHeight", "clientHeight"]) {
      Object.defineProperty(element, key, { get: readGeometry });
    }
    expect(isTranscriptProgrammaticScroll(state, element)).toBe(pending);
    expect(readGeometry).not.toHaveBeenCalled();
  },
);

it("keeps maintenance and active commands owned until the committed viewport settles", () => {
  const state = new TranscriptOffsetState();
  const element = document.createElement("div");
  Object.defineProperties(element, {
    clientHeight: { value: 200 },
    scrollHeight: { value: 1000 },
  });
  state.maintenanceScrollOffset = 900;
  element.scrollTop = 800;
  expect(isTranscriptProgrammaticScroll(state, element)).toBe(true);
  element.scrollTop = 400;
  expect(isTranscriptProgrammaticScroll(state, element)).toBe(false);
  state.maintenanceScrollOffset = null;
  state.scrollCommand = { behavior: "smooth", target: "end" };
  expect(isTranscriptProgrammaticScroll(state, element)).toBe(true);
  element.scrollTop = 800;
  expect(isTranscriptProgrammaticScroll(state, element)).toBe(false);
});

it.each([undefined, 1000])(
  "keeps latest through a temporary native end clamp (issued target: %s)",
  (offset) => {
    const element = document.createElement("div");
    let height = 1000;
    Object.defineProperties(element, {
      clientHeight: { value: 200 },
      scrollHeight: { get: () => height },
    });
    element.scrollTop = 800;
    const state = new TranscriptOffsetState();
    const command = { target: "end" as const, behavior: "smooth" as const, offset };
    state.scrollCommand = command;
    const virtualizer = offsetVirtualizer(element, 40);
    virtualizer.targetWindow = window;
    const cancelScroll = vi.fn(() => {
      state.scrollCommand = null;
    });
    onTestFinished(
      observeTranscriptOffset(
        offsetOwner(state, element, {
          canFollowEnd: () => true,
          cancelScroll,
        }),
        virtualizer,
        vi.fn(),
      ),
    );
    expect(state.scrollCommand).toBe(command);
    expect(cancelScroll).not.toHaveBeenCalled();

    command.offset = 1000;
    element.dispatchEvent(new Event("scroll"));
    element.dispatchEvent(new Event("scrollend"));
    expect(cancelScroll).not.toHaveBeenCalled();
    height = 1200;
    element.scrollTop = 998;
    element.dispatchEvent(new Event("scroll"));
    element.dispatchEvent(new Event("scrollend"));
    expect(cancelScroll).not.toHaveBeenCalled();
    element.scrollTop = 1000;
    element.dispatchEvent(new Event("scroll"));
    expect(cancelScroll).toHaveBeenCalledExactlyOnceWith(true);
  },
);

it.each([
  {
    name: "records native end geometry before rendering and pane policy",
    logicalDrift: false,
  },
  {
    name: "reconciles non-clamped virtual drift at an unchanged native offset",
    logicalDrift: true,
  },
])("$name", ({ logicalDrift }) => {
  const element = document.createElement("div");
  let delivered = false;
  const geometryReads: boolean[] = [];
  for (const key of ["scrollHeight", "clientHeight"]) {
    Object.defineProperty(element, key, {
      configurable: true,
      get: () => {
        geometryReads.push(delivered);
        return key === "scrollHeight" ? 120 : 100;
      },
    });
  }
  const virtualizer = offsetVirtualizer(element, 40);
  virtualizer.targetWindow = window;
  const state = new TranscriptOffsetState();
  const endAnchor = new TranscriptEndAnchor(() => {});
  const onOffset = vi.fn();
  const cancelScroll = vi.fn(() => {
    state.scrollCommand = null;
  });
  const onReaderScroll = vi.fn();
  const onRequestEnd = vi.fn();
  const order: string[] = [];
  const recordedEnd: boolean[] = [];
  const paneRecordedEnd: boolean[] = [];
  const deliver = vi.fn((offset: number) => {
    delivered = true;
    recordedEnd.push(endAnchor.isRecordedEnd(offset));
    order.push("virtualizer");
  });
  const onNativeScroll = vi.fn((event: Event) => {
    expect(event.currentTarget).toBe(element);
    expect(event.target).toBe(element);
    paneRecordedEnd.push(endAnchor.isRecordedEnd(element.scrollTop));
    order.push("pane");
  });
  onTestFinished(
    observeTranscriptOffset(
      offsetOwner(state, element, {
        endAnchor,
        cancelScroll,
        onOffset,
        onReaderScroll,
        onRequestEnd,
        onComposerLayout: () => order.push("composer"),
        onNativeScroll,
      }),
      virtualizer,
      deliver,
    ),
  );
  order.length = 0;
  delivered = false;
  geometryReads.length = 0;
  recordedEnd.length = 0;
  element.scrollTop = 20;
  element.dispatchEvent(new Event("scroll"));
  expect(order).toEqual(["composer", "virtualizer", "pane"]);
  expect(state.nativeInputActive).toBe(false);
  expect(deliver).toHaveBeenCalledWith(20, true);
  expect(onOffset).toHaveBeenCalledOnce();
  expect(recordedEnd).toEqual([true]);
  expect(paneRecordedEnd).toEqual([true]);
  expect(geometryReads).toEqual([false, false]);
  state.scrollCommand = { target: "end", behavior: "smooth" };
  element.scrollTop = 12;
  element.dispatchEvent(new Event("scroll"));
  expect(state.scrollCommand?.target).toBe("end");
  expect(cancelScroll).not.toHaveBeenCalled();
  state.scrollCommand = null;
  expect(onReaderScroll).toHaveBeenCalledExactlyOnceWith(true);
  onReaderScroll.mockClear();
  const nested = document.createElement("div");
  element.append(nested);
  order.length = 0;
  nested.dispatchEvent(new Event("scroll"));
  expect(order).toEqual(["composer"]);
  expect(onNativeScroll).toHaveBeenCalledTimes(2);
  nested.addEventListener("wheel", (event) => event.preventDefault(), { once: true });
  nested.dispatchEvent(new WheelEvent("wheel", { deltaY: -240, bubbles: true, cancelable: true }));
  expect(cancelScroll).not.toHaveBeenCalled();
  expect(onReaderScroll).not.toHaveBeenCalled();
  nested.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
  nested.dispatchEvent(
    new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
  );
  expect(onRequestEnd).not.toHaveBeenCalled();
  const end = new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true });
  element.dispatchEvent(end);
  expect(end.defaultPrevented).toBe(true);
  expect(onRequestEnd).toHaveBeenCalledOnce();
  expect(onReaderScroll).not.toHaveBeenCalled();
  for (const tag of ["div", "textarea", "input"]) {
    const target = element.appendChild(document.createElement(tag));
    target.tabIndex = 0;
    const nestedEnd = new KeyboardEvent("keydown", {
      key: "End",
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(nestedEnd);
    expect(nestedEnd.defaultPrevented).toBe(false);
    expect(onRequestEnd).toHaveBeenCalledOnce();
  }
  const modifiedEnd = new KeyboardEvent("keydown", {
    key: "End",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  element.dispatchEvent(modifiedEnd);
  expect(modifiedEnd.defaultPrevented).toBe(false);
  expect(onRequestEnd).toHaveBeenCalledOnce();
  cancelScroll.mockClear();
  onReaderScroll.mockClear();
  element.scrollTop = 12;
  element.dispatchEvent(new Event("scroll"));
  onOffset.mockClear();
  state.scrollCommand = { target: "end", behavior: "smooth", offset: 20 };
  element.scrollTop = 10;
  element.dispatchEvent(new Event("scroll"));
  expect(cancelScroll).not.toHaveBeenCalled();
  expect(state.scrollCommand?.target).toBe("end");
  onOffset.mockClear();
  element.scrollTop = 19;
  expect(isTranscriptProgrammaticScroll(state, element)).toBe(false);
  element.dispatchEvent(new Event("scroll"));
  expect(onOffset).toHaveBeenCalledExactlyOnceWith(0);
  virtualizer.scrollOffset = 19;
  element.dispatchEvent(new WheelEvent("wheel", { deltaY: 1, bubbles: true, cancelable: true }));
  expect(state.nativeInputActive).toBe(true);
  expect(cancelScroll).toHaveBeenCalledOnce();
  expect(state.scrollCommand).toBeNull();
  onOffset.mockClear();
  element.scrollTop = 20;
  element.dispatchEvent(new Event("scroll"));
  expect(onOffset).toHaveBeenCalledExactlyOnceWith(1);
  if (logicalDrift) {
    Object.defineProperties(element, {
      clientHeight: { value: 200 },
      scrollHeight: { value: 1000 },
    });
    virtualizer.scrollOffset = 40;
    deliver.mockClear();
    state.syncNativeOffset?.();
    expect(deliver).toHaveBeenCalledExactlyOnceWith(20, false);
  }
  state.recordProgrammaticScroll?.(20, 20, true);
  expect(state.nativeInputActive).toBe(true);
  element.scrollTop = 21;
  state.recordProgrammaticScroll?.(20, 21, true);
  expect(state.nativeInputActive).toBe(false);
  element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true }));
  expect(state.nativeInputActive).toBe(true);
  element.scrollTop = 20;
  element.dispatchEvent(new Event("scroll"));
  element.dispatchEvent(new Event("scrollend"));
  expect(state.nativeInputActive).toBe(false);
});

it("keeps a scroll key's native input until its own scroll goes idle", () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const element = document.createElement("div");
  Object.defineProperties(element, {
    clientHeight: { value: 200 },
    scrollHeight: { value: 1000 },
  });
  const virtualizer = offsetVirtualizer(element, 40);
  virtualizer.targetWindow = window;
  const state = new TranscriptOffsetState();
  onTestFinished(
    observeTranscriptOffset(
      offsetOwner(state, element, {
        onRequestEnd: vi.fn(),
        onNativeScroll: vi.fn(),
      }),
      virtualizer,
      vi.fn(),
    ),
  );
  element.scrollTop = 800;
  element.dispatchEvent(new Event("scroll"));
  element.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
  );
  vi.advanceTimersByTime(1_000);
  expect(state.nativeInputActive).toBe(true);
  element.scrollTop = 0;
  element.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(1_000);
  expect(state.nativeInputActive).toBe(false);
});

it.each([
  { position: "end", offset: 800, expected: 870, following: true, growthBeforeArrival: 0 },
  { position: "grown end", offset: 870, expected: 940, following: true, growthBeforeArrival: 70 },
  { position: "history", offset: 600, expected: 600, following: false, growthBeforeArrival: 0 },
])("preserves $position after synchronizing a reader before its scroll event", (testCase) => {
  const element = document.createElement("div");
  let scrollHeight = 1000;
  Object.defineProperties(element, {
    clientHeight: { value: 200 },
    scrollHeight: { get: () => scrollHeight },
  });
  element.scrollTop = 400;
  const state = new TranscriptOffsetState();
  const endAnchor = new TranscriptEndAnchor(() => {});
  const policy: ChatScrollHost = {
    renderLifecycle: { afterCommit: () => () => {} },
    chatScrollElement: () => element,
    chatLastScrollTop: 400,
    chatHasAutoScrolled: true,
    chatFollowLocked: false,
    chatReadingHistory: false,
    chatNewMessagesBelow: false,
    chatIsProgrammaticScroll: () => isTranscriptProgrammaticScroll(state, element),
  };
  handleChatScrollTakeover(policy);
  expect(canAutoFollowChat(policy)).toBe(false);

  const virtualizer = new Virtualizer<HTMLDivElement, HTMLElement>({
    count: 0,
    initialOffset: 400,
    getScrollElement: () => element,
    estimateSize: () => 40,
    scrollToFn: (offset) => {
      element.scrollTop = offset;
    },
    observeElementRect: (_, callback) => callback({ width: 800, height: 200 }),
    observeElementOffset: (instance, callback) =>
      observeTranscriptOffset(
        offsetOwner(state, element, {
          endAnchor,
          canFollowEnd: () => canAutoFollowChat(policy),
          onLayoutCorrection: (before, after) => endAnchor.recordLayoutCorrection(before, after),
          onReaderScroll: (towardEnd) => handleChatScrollTakeover(policy, towardEnd),
        }),
        instance,
        callback,
      ),
  });
  const { _didMount: mount, _willUpdate: update } = virtualizer;
  onTestFinished(mount());
  update();
  const onScroll = (event: Event) => handleChatScroll(policy, event);
  element.addEventListener("scroll", onScroll);
  onTestFinished(() => element.removeEventListener("scroll", onScroll));
  element.dispatchEvent(new Event("scroll"));

  scrollHeight += testCase.growthBeforeArrival;
  element.scrollTop = testCase.offset;
  state.syncNativeOffset?.();
  expect(virtualizer.scrollOffset).toBe(testCase.offset);
  element.dispatchEvent(new Event("scroll"));
  expect(canAutoFollowChat(policy)).toBe(testCase.following);

  scrollHeight += 70;
  endAnchor.reconcile(element, canAutoFollowChat(policy), false, () => {
    element.scrollTop = scrollHeight - element.clientHeight;
  });
  expect(element.scrollTop).toBe(testCase.expected);
});

it.each([
  { action: "accumulates separate resize deliveries", command: false, expected: 500 },
  { action: "settles an explicit no-op command before measurement", command: true, expected: 300 },
])("$action while native compensation is clamped", async ({ command, expected }) => {
  installTranscriptDomMocks();
  const element = document.body.appendChild(document.createElement("div"));
  let scrollHeight = 400;
  let scrollTop = 300;
  Object.defineProperties(element, {
    clientHeight: { value: 100 },
    scrollHeight: { get: () => scrollHeight },
    scrollTop: {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, scrollHeight - 100));
      },
    },
    scrollTo: {
      value: (options: ScrollToOptions) => {
        element.scrollTop = options.top ?? element.scrollTop;
      },
    },
  });
  const rows = Array.from({ length: 4 }, (_, index) => {
    const row = element.appendChild(document.createElement("div"));
    row.dataset.index = String(index);
    return row;
  });
  const state = new TranscriptOffsetState();
  const host = { layout: new TranscriptLayoutOwner(vi.fn()), contentElement: null };
  const virtualizer = new Virtualizer<HTMLDivElement, HTMLElement>({
    count: rows.length,
    initialOffset: 300,
    overscan: 3,
    getScrollElement: () => element,
    estimateSize: () => 100,
    scrollToFn: (offset, options, instance) =>
      scrollTranscriptOffset(state, host, 0, offset, options, instance),
    observeElementRect: (_, callback) => callback({ width: 800, height: 100 }),
    observeElementOffset: (instance, callback) =>
      observeTranscriptOffset(offsetOwner(state, element), instance, callback),
    measureElement: (row, entry) => presentation.measureElement(row, entry),
  });
  const presentation = createTranscriptPresentation(
    () => element,
    virtualizer,
    () => rows,
    () => state.syncNativeOffset?.(),
  );
  const { _didMount: mount, _willUpdate: update } = virtualizer;
  const dispose = mount();
  onTestFinished(() => {
    dispose();
    expect(state.readNativeOffset).toBeNull();
    resetTranscriptTestDom();
  });
  update();
  for (const row of rows) {
    virtualizer.measureElement(row);
  }
  for (const observer of resizeObservers) {
    observer.emitTarget(rows[0]!, 800, 200);
  }
  expect(virtualizer.scrollOffset).toBe(400);
  expect(element.scrollTop).toBe(300);
  expect(state.readNativeOffset?.()).toBe(300);

  await Promise.resolve();
  if (command) {
    virtualizer.scrollToOffset(300, { behavior: "instant" });
    state.syncNativeOffset?.();
  } else {
    for (const observer of resizeObservers) {
      observer.emitTarget(rows[1]!, 800, 200);
    }
  }
  expect.soft(virtualizer.scrollOffset).toBe(expected);
  if (!command) {
    scrollHeight = 600;
    update();
    expect(element.scrollTop).toBe(expected);
  }
  expect(state.readNativeOffset?.()).toBe(expected);
  scrollHeight = 100;
  element.scrollTop = 0;
  publishTranscriptScroll(element, {
    type: "resize",
    viewport: { clientHeight: 100, scrollHeight: 100, scrollTop: 0 },
    scrollCorrection: { before: expected, after: 0 },
  });
  expect(state.readNativeOffset?.()).toBe(0);
});

it("preserves manual smooth end requests while data-preview-live is active and rewrites automatic follow", () => {
  const element = document.createElement("div");
  element.setAttribute("data-preview-live", "");
  Object.defineProperties(element, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 1800 },
  });
  element.scrollTop = 0;
  const state = new TranscriptOffsetState();
  const virtualizer = offsetVirtualizer(element, 120);
  const scrollToEnd = vi.spyOn(virtualizer, "scrollToEnd").mockImplementation(() => {});
  const prepareEnd: Parameters<typeof scrollTranscriptToEnd>[6] = (ready) => ready();

  // Explicit manual smooth request (e.g. Latest button or End key) must stay smooth.
  scrollTranscriptToEnd(
    state,
    virtualizer,
    { source: "manual", behavior: "smooth" },
    vi.fn(),
    vi.fn(),
    new TranscriptEndAnchor(() => {}),
    prepareEnd,
    false,
  );
  expect(scrollToEnd).toHaveBeenLastCalledWith({ behavior: "smooth" });
  expect(state.scrollCommand).toMatchObject({
    target: "end",
    source: "manual",
    behavior: "smooth",
  });

  // An automatic follow arriving while that manual smooth command is still in flight preserves smooth.
  scrollTranscriptToEnd(
    state,
    virtualizer,
    { source: "auto", behavior: "smooth" },
    vi.fn(),
    vi.fn(),
    new TranscriptEndAnchor(() => {}),
    prepareEnd,
    false,
  );
  expect(scrollToEnd).toHaveBeenLastCalledWith({ behavior: "smooth" });
  expect(state.scrollCommand).toMatchObject({
    target: "end",
    source: "manual",
    behavior: "smooth",
  });

  // Once the manual smooth scroll arrives within the live-follow window near the bottom,
  // automatic follow hands off cleanly to instant + GPU glide instead of keeping manual smooth stuck.
  element.scrollTop = 1440;
  scrollTranscriptToEnd(
    state,
    virtualizer,
    { source: "auto", behavior: "smooth" },
    vi.fn(),
    vi.fn(),
    new TranscriptEndAnchor(() => {}),
    prepareEnd,
    false,
  );
  expect(scrollToEnd).toHaveBeenLastCalledWith({ behavior: "instant" });
  expect(state.scrollCommand).toMatchObject({
    target: "end",
    source: "auto",
    behavior: "instant",
  });
});

it("glides automatic live follow across overlapping growth, cancels on wheel, and respects reduced motion", () => {
  let reducedMotion = false;
  vi.stubGlobal("matchMedia", () => ({ matches: reducedMotion }));
  let now = 1_000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const frames: FrameRequestCallback[] = [];
  const requestFrame = vi.fn((cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  const cancelFrame = vi.fn();
  vi.stubGlobal("requestAnimationFrame", requestFrame);
  vi.stubGlobal("cancelAnimationFrame", cancelFrame);

  const element = document.createElement("div");
  element.setAttribute("data-preview-live", "");
  Object.defineProperties(element, {
    clientHeight: { value: 400 },
    scrollHeight: { value: 2000 },
  });
  const inner = element.appendChild(document.createElement("div"));
  inner.className = "chat-thread-inner";
  document.body.append(element);

  const animations: Array<{
    keyframes: Keyframe[];
    duration: number;
    playbackRate: number;
    currentTime: number;
    cancelled: boolean;
    cancel: () => void;
  }> = [];
  let computedTranslate = "none";
  const originalGetComputedStyle = window.getComputedStyle;
  vi.spyOn(window, "getComputedStyle").mockImplementation((target, pseudo) => {
    if (target === inner) {
      return { translate: computedTranslate } as CSSStyleDeclaration;
    }
    return originalGetComputedStyle(target, pseudo);
  });
  Object.defineProperty(inner, "animate", {
    value: vi.fn((keyframes: Keyframe[], options?: KeyframeAnimationOptions) => {
      const duration = typeof options === "number" ? options : Number(options?.duration ?? 220);
      const anim = {
        keyframes,
        duration,
        playbackRate: 1,
        currentTime: 0,
        cancelled: false,
        cancel() {
          this.cancelled = true;
          computedTranslate = "none";
        },
      };
      const startTranslate = String((keyframes[0] as { translate?: string })?.translate ?? "0 0px");
      computedTranslate = startTranslate;
      animations.push(anim);
      return anim;
    }),
  });

  const state = new TranscriptOffsetState();
  const virtualizer = offsetVirtualizer(element, 120);
  virtualizer.targetWindow = window;
  const dispose = observeTranscriptOffset(
    offsetOwner(state, element, { canFollowEnd: () => true }),
    virtualizer,
    () => {},
  );
  onTestFinished(() => {
    dispose();
    element.remove();
    clock.mockRestore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // Advance past the 400ms settle grace period.
  now += 500;

  // Manual scroll command must never trigger automatic follow glide.
  state.scrollCommand = { target: "end", source: "manual", behavior: "instant" };
  state.recordProgrammaticScroll?.(100, 136, false);
  expect(animations).toHaveLength(0);

  // Automatic live follow starts a glide and combines overlapping growth mid-flight.
  state.scrollCommand = { target: "end", source: "auto", behavior: "instant" };
  state.recordProgrammaticScroll?.(136, 172, false);
  expect(animations).toHaveLength(1);
  expect(animations[0]!.keyframes[0]).toEqual({ translate: "0 36px" });

  // Simulate partial progress then overlapping 36px paragraph growth.
  computedTranslate = "0px 20px";
  state.recordProgrammaticScroll?.(172, 208, false);
  expect(animations[0]!.cancelled).toBe(true);
  expect(animations).toHaveLength(2);
  expect(animations[1]!.keyframes[0]).toEqual({ translate: "0 56px" });

  // Advance animation frames to completion and verify exact final alignment.
  let frameTime = 1_500;
  for (let i = 0; i < 40 && frames.length > 0; i += 1) {
    const cb = frames.shift()!;
    frameTime += 16;
    cb(frameTime);
  }
  expect(animations[1]!.cancelled).toBe(true);
  expect(computedTranslate).toBe("none");

  // Wheel takeover immediately cancels an active glide.
  state.recordProgrammaticScroll?.(208, 244, false);
  expect(animations).toHaveLength(3);
  expect(animations[2]!.cancelled).toBe(false);
  element.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true, cancelable: true }));
  expect(animations[2]!.cancelled).toBe(true);
  expect(cancelFrame).toHaveBeenCalled();

  // Explicit cancellation (e.g. quoted-message reveal via cancelScroll(false)) cancels an active glide synchronously,
  // while preserveEnd automatic settling leaves it running.
  state.nativeInputActive = false;
  state.recordProgrammaticScroll?.(244, 280, false);
  expect(animations).toHaveLength(4);
  expect(animations[3]!.cancelled).toBe(false);
  state.cancelFollowGrowth?.();
  expect(animations[3]!.cancelled).toBe(true);
  expect(computedTranslate).toBe("none");

  // Reduced motion suppresses follow glide completely.
  state.nativeInputActive = false;
  reducedMotion = true;
  state.recordProgrammaticScroll?.(280, 316, false);
  expect(animations).toHaveLength(4);
});
