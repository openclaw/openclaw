/* @vitest-environment jsdom */
import { Virtualizer } from "@tanstack/virtual-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeChatHost } from "../chat-host.test-support.ts";
import { canAutoFollowChat, handleChatScroll, handleChatScrollTakeover } from "../scroll.ts";
import { contact } from "../test-helpers/chat-transcript-native.tsx";
import { TranscriptEndAnchor } from "./chat-transcript-end-anchor.ts";
import { TranscriptLayoutOwner } from "./chat-transcript-layout-owner.ts";
import { scheduledCallbacks } from "./chat-transcript-layout.test-support.ts";
import {
  createOffsetVirtualizer,
  recordOffsets,
  readerScroll,
} from "./chat-transcript-offset-observer.test-support.ts";
import {
  isTranscriptProgrammaticScroll,
  isTranscriptMaintenanceScroll,
  observeTranscriptOffset,
  scrollTranscriptOffset,
  scrollTranscriptToEnd,
  TranscriptOffsetState,
} from "./chat-transcript-offset-observer.ts";
import {
  CHAT_TRANSCRIPT_END_THRESHOLD_PX,
  publishTranscriptScroll,
  type TranscriptNativeScroll,
} from "./chat-transcript-scroll-events.ts";
import { applyPendingScrollOffset } from "./chat-transcript-scroll-restore.ts";
import { clampedMeasurements, offsetOwner } from "./chat-transcript.test-support.ts";

it("keeps a restored offset's delayed native event programmatic", () => {
  const { element, state, virtualizer } = clampedMeasurements();
  expect(element.scrollTop).toBe(300);
  const events = recordOffsets(element, ({ delta, programmatic }) => ({ delta, programmatic }));
  state.pendingScrollOffset = { offset: 0, stableFrames: 0, zeroMaxFrames: 0 };

  applyPendingScrollOffset({
    offsetState: state,
    virtualizer,
    getScrollElement: () => element,
    isConnected: () => true,
    isContentReady: () => true,
    getRowCount: () => 4,
    pendingScrollFrame: null,
    onReaderScroll: vi.fn(),
  });

  expect(element.scrollTop).toBe(0);
  expect(state.pendingScrollOffset).toBeNull();
  events.length = 0;
  element.dispatchEvent(new Event("scroll"));
  expect(events).toEqual([{ delta: 0, programmatic: true }]);
});

it.each(["instant", "smooth", "cancelled", "end"] as const)(
  "hands a revealed message to the reader only on arrival: %s",
  (arrival) => {
    const element = document.createElement("div");
    Object.defineProperties(element, {
      clientHeight: { value: 300 },
      scrollHeight: { value: 1000 },
    });
    const state = new TranscriptOffsetState();
    const virtualizer = createOffsetVirtualizer(element, { estimateSize: () => 100 }, false);
    virtualizer.scrollElement = element;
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

it.each(["dispose", "reconnect", "command", "write"] as const)(
  "does not pin a completed reveal after its reader callback changes ownership: %s",
  (boundary) => {
    const element = document.createElement("div");
    Object.defineProperties(element, {
      clientHeight: { value: 300 },
      scrollHeight: { value: 1000 },
    });
    const state = new TranscriptOffsetState();
    const virtualizer = createOffsetVirtualizer(element, {}, false);
    virtualizer.scrollElement = element;
    virtualizer.targetWindow = window;
    let pinMessage = vi.fn();
    const originalPinMessage = pinMessage;
    const replacementCommand = { target: "end", behavior: "smooth", offset: 700 } as const;
    let replace = true;
    let disconnect = () => {};
    const owner = offsetOwner(state, element, {
      pinMessage: (anchor) => pinMessage(anchor),
      onReaderScroll: () => {
        if (!replace) {
          return;
        }
        replace = false;
        if (boundary === "dispose" || boundary === "reconnect") {
          disconnect();
          if (boundary === "reconnect") {
            pinMessage = vi.fn();
            disconnect = observeTranscriptOffset(owner, virtualizer, vi.fn());
          }
        } else if (boundary === "command") {
          state.scrollCommand = replacementCommand;
        } else {
          element.scrollTop = 420;
          state.recordProgrammaticScroll?.(400, 420, true);
        }
      },
    });
    disconnect = observeTranscriptOffset(owner, virtualizer, vi.fn());
    onTestFinished(() => disconnect());
    state.scrollCommand = {
      target: "message-offset",
      behavior: "instant",
      offset: 400,
      anchor: { messageKey: "original", rowKey: "original-row", top: 150 },
    };
    element.scrollTop = 400;
    state.recordProgrammaticScroll?.(0, 400, false);

    expect(originalPinMessage).not.toHaveBeenCalled();
    expect(pinMessage).not.toHaveBeenCalled();
    if (boundary === "command") {
      expect(state.scrollCommand).toBe(replacementCommand);
    }
    if (!state.recordProgrammaticScroll) {
      disconnect = observeTranscriptOffset(owner, virtualizer, vi.fn());
    }
    const anchor = { messageKey: "successor", rowKey: "successor-row", top: 120 };
    state.scrollCommand = {
      target: "message-offset",
      behavior: "instant",
      offset: element.scrollTop,
      anchor,
    };
    state.recordProgrammaticScroll?.(element.scrollTop, element.scrollTop, false);
    expect(pinMessage).toHaveBeenCalledExactlyOnceWith(anchor);
  },
);

it.each([false, true])(
  "retires the current reveal receipt while preserving delayed native echoes (new write: %s)",
  (newWrite) => {
    const animation = scheduledCallbacks(false);
    const element = document.createElement("div");
    Object.defineProperties(element, {
      clientHeight: { value: 300 },
      scrollHeight: { value: 1000 },
    });
    const state = new TranscriptOffsetState();
    const virtualizer = createOffsetVirtualizer(element, {}, false);
    virtualizer.scrollElement = element;
    virtualizer.targetWindow = window;
    const pinMessage = vi.fn();
    const onReaderScroll = vi.fn();
    const onNativeScroll = vi.fn();
    onTestFinished(
      observeTranscriptOffset(
        offsetOwner(state, element, { pinMessage, onReaderScroll, onNativeScroll }),
        virtualizer,
        vi.fn(),
      ),
    );
    const anchor = { messageKey: "original", rowKey: "original-row", top: 150 };
    state.scrollCommand = { target: "message-offset", behavior: "smooth", offset: 400, anchor };
    element.scrollTop = 400;
    element.dispatchEvent(new Event("scroll"));
    expect(pinMessage).toHaveBeenCalledExactlyOnceWith(anchor);
    expect(state.maintenanceScrollOffset).toBe(400);
    expect(animation.frames.size).toBe(1);
    const retire = animation.takeFrame();
    if (newWrite) {
      element.scrollTop = 420;
      state.recordProgrammaticScroll?.(400, 420, true);
    }
    retire();
    expect(state.maintenanceScrollOffset).toBe(newWrite ? 420 : null);

    onNativeScroll.mockClear();
    element.dispatchEvent(new Event("scroll"));
    expect(onNativeScroll).toHaveBeenCalledOnce();
    expect(onNativeScroll.mock.calls[0]![0]).toMatchObject({
      programmatic: true,
      maintenance: true,
    });
    expect(pinMessage).toHaveBeenCalledExactlyOnceWith(anchor);
    expect(onReaderScroll).toHaveBeenCalledExactlyOnceWith(false);
    animation.takeFrame()();
    expect(state.maintenanceScrollOffset).toBeNull();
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
  const virtualizer = createOffsetVirtualizer(element, { estimateSize: () => 120 }, false);
  virtualizer.scrollElement = element;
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
  const virtualizer = createOffsetVirtualizer(element, { estimateSize: () => 120 }, false);
  virtualizer.scrollElement = element;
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
  const virtualizer = createOffsetVirtualizer(element, { estimateSize: () => 120 }, false);
  virtualizer.scrollElement = element;
  virtualizer.scrollOffset = 1000;
  virtualizer.targetWindow = window;
  const onWheel = vi.fn();
  const onHistoryIntent = vi.fn();
  const onOffset = vi.fn();
  onTestFinished(
    observeTranscriptOffset(
      offsetOwner(state, element, { onOffset, onWheel, onHistoryIntent }),
      virtualizer,
      (offset) => {
        virtualizer.scrollOffset = offset;
      },
    ),
  );
  onWheel.mockClear();
  onOffset.mockClear();
  return { element, state, virtualizer, onWheel, onOffset, onHistoryIntent };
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
    const virtualizer = createOffsetVirtualizer(element);
    virtualizer.scrollElement = element;
    virtualizer.targetWindow = window;
    const cancelScroll = vi.fn(() => {
      state.scrollCommand = null;
    });
    onTestFinished(
      observeTranscriptOffset(
        offsetOwner(state, element, { canFollowEnd: () => true, cancelScroll }),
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
  const nativeViewport = { clientHeight: 100, scrollHeight: 120 };
  for (const key of ["scrollHeight", "clientHeight"] as const) {
    Object.defineProperty(element, key, {
      configurable: true,
      get: () => {
        geometryReads.push(delivered);
        return nativeViewport[key];
      },
    });
  }
  const virtualizer = createOffsetVirtualizer(element);
  virtualizer.scrollElement = element;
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
  const onNativeScroll = vi.fn((scroll: TranscriptNativeScroll) => {
    expect(scroll.viewport).toEqual({
      scrollTop: element.scrollTop,
      ...nativeViewport,
    });
    paneRecordedEnd.push(endAnchor.isRecordedEnd(scroll.viewport.scrollTop));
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
  expect(order).toEqual(["composer", "pane", "virtualizer"]);
  expect(onNativeScroll).toHaveBeenCalledExactlyOnceWith(readerScroll(20, 20, 100, 120));
  expect(state.nativeInputActive).toBe(false);
  expect(deliver).toHaveBeenCalledWith(20, true);
  expect(onOffset).toHaveBeenCalledOnce();
  expect(recordedEnd).toEqual([true]);
  expect(paneRecordedEnd).toEqual([true]);
  expect(geometryReads).toEqual([false, false, false, false]);
  // Earlier PageUp motion can arrive while a newer Latest prepares its destination.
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
    nativeViewport.clientHeight = 200;
    nativeViewport.scrollHeight = 1000;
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
  const virtualizer = createOffsetVirtualizer(element, { estimateSize: () => 40 }, false);
  virtualizer.scrollElement = element;
  virtualizer.targetWindow = window;
  const state = new TranscriptOffsetState();
  onTestFinished(
    observeTranscriptOffset(
      offsetOwner(state, element, { onRequestEnd: vi.fn(), onNativeScroll: vi.fn() }),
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
  const policy = makeChatHost({
    renderLifecycle: { afterCommit: () => () => {} },
    chatScrollElement: () => element,
    chatLastScrollTop: 400,
    chatHasAutoScrolled: true,
    chatFollowLocked: false,
    chatReadingHistory: false,
    chatNewMessagesBelow: false,
    chatHistoryPagination: { hasMore: false },
    chatIsProgrammaticScroll: () => isTranscriptProgrammaticScroll(state, element),
  });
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
          onNativeScroll: (scroll) => handleChatScroll(policy, scroll),
        }),
        instance,
        callback,
      ),
  });
  const { _didMount: mount, _willUpdate: update } = virtualizer;
  onTestFinished(mount());
  update();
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
  const { element, range, state, virtualizer, update, measure } = clampedMeasurements();
  measure(0, 200);
  expect(virtualizer.scrollOffset).toBe(400);
  expect(element.scrollTop).toBe(300);
  expect(state.readNativeOffset?.()).toBe(300);

  await Promise.resolve();
  if (command) {
    virtualizer.scrollToOffset(300, { behavior: "instant" });
    state.syncNativeOffset?.();
  } else {
    measure(1, 200);
  }
  expect.soft(virtualizer.scrollOffset).toBe(expected);
  if (!command) {
    range.height = 600;
    update();
    expect(element.scrollTop).toBe(expected);
  }
  expect(state.readNativeOffset?.()).toBe(expected);
  range.height = 100;
  element.scrollTop = 0;
  publishTranscriptScroll(element, {
    type: "resize",
    viewport: { clientHeight: 100, scrollHeight: 100, scrollTop: 0 },
    scrollCorrection: { before: expected, after: 0 },
  });
  expect(state.readNativeOffset?.()).toBe(0);
});

it("preserves reader policy when virtual measurement retries a clamped adjustment", () => {
  const policy = makeChatHost({
    chatHasAutoScrolled: true,
    chatFollowLocked: true,
    chatReadingHistory: true,
    chatLastScrollTop: 300,
  });
  const { element, range, state, virtualizer, update, owner, measure } = clampedMeasurements();
  policy.chatScrollElement = () => element;
  policy.chatIsProgrammaticScroll = () => isTranscriptProgrammaticScroll(state, element);
  policy.chatIsMaintenanceScroll = () => isTranscriptMaintenanceScroll(state, element);
  Object.assign(owner, {
    canFollowEnd: () => canAutoFollowChat(policy),
    onReaderScroll: (towardEnd: boolean | undefined) => handleChatScrollTakeover(policy, towardEnd),
    onNativeScroll: (scroll: TranscriptNativeScroll) => handleChatScroll(policy, scroll),
  });
  const native = (offset = element.scrollTop) => {
    element.scrollTop = offset;
    element.dispatchEvent(new Event("scroll"));
  };
  measure(0, 200);
  expect(virtualizer.scrollOffset).toBe(400);
  expect(element.scrollTop).toBe(300);
  native();
  // Partial and complete sizer commits retry the same absolute target.
  for (const [height, offset] of [
    [416, 316],
    [500, 400],
  ] as const) {
    range.height = height;
    update();
    expect(element.scrollTop).toBe(offset);
    native();
    expect([policy.chatFollowLocked, policy.chatReadingHistory]).toEqual([true, true]);
  }
  range.height -= 8;
  native(392);
  expect([policy.chatFollowLocked, policy.chatReadingHistory]).toEqual([true, true]);
  element.dispatchEvent(new WheelEvent("wheel", { deltaY: 1 }));
  expect([policy.chatFollowLocked, policy.chatReadingHistory]).toEqual([false, false]);
  expect(isTranscriptProgrammaticScroll(state, element)).toBe(false);
});

it("forecasts a clamped wheel before one history intent without writing its position", () => {
  const { element, virtualizer, onWheel, onHistoryIntent } = createWheelForecastObserver();
  element.scrollTop = 0;
  virtualizer.scrollOffset = 0;
  const order: string[] = [];
  onWheel.mockImplementation(() => order.push("forecast"));
  onHistoryIntent.mockImplementation(() => order.push("history"));
  const write = vi.spyOn(virtualizer, "scrollToOffset");
  const event = new WheelEvent("wheel", { deltaY: -240, bubbles: true, cancelable: true });
  element.dispatchEvent(event);
  expect(onWheel).toHaveBeenCalledExactlyOnceWith(-240);
  expect(onHistoryIntent).toHaveBeenCalledExactlyOnceWith(event);
  expect(order).toEqual(["forecast", "history"]);
  expect(event.defaultPrevented).toBe(false);
  expect(element.scrollTop).toBe(0);
  expect(virtualizer.scrollOffset).toBe(0);
  expect(write).not.toHaveBeenCalled();
});

it.each(["native publication", "reader policy"] as const)(
  "keeps a successor reveal owned after %s reconnects the same viewport",
  (boundary) => {
    const element = document.createElement("div");
    Object.defineProperties(element, {
      clientHeight: { value: 200 },
      scrollHeight: { value: 1000 },
    });
    element.scrollTop = 800;
    const state = new TranscriptOffsetState();
    const successorCommand = {
      behavior: "instant",
      target: "message-offset",
      offset: 800,
    } as const;
    state.scrollCommand = { ...successorCommand };
    const virtualizer = createOffsetVirtualizer(element);
    virtualizer.scrollElement = element;
    virtualizer.targetWindow = window;
    const successorReader = vi.fn();
    const successorNative = vi.fn();
    const successor = offsetOwner(state, element, {
      canFollowEnd: () => true,
      onReaderScroll: successorReader,
      onNativeScroll: successorNative,
    });
    const successorCapture = vi.spyOn(successor.endAnchor, "capture");
    const reconnect = () => {
      disconnect();
      disconnect = observeTranscriptOffset(successor, virtualizer, vi.fn());
      state.scrollCommand = successorCommand;
    };
    const oldReader = vi.fn(() => {
      if (boundary === "reader policy") {
        reconnect();
      }
    });
    const oldNative = vi.fn(() => {
      if (boundary === "native publication") {
        reconnect();
      }
    });
    const previous = offsetOwner(state, element, {
      canFollowEnd: () => true,
      onReaderScroll: oldReader,
      onNativeScroll: oldNative,
    });
    const previousCapture = vi.spyOn(previous.endAnchor, "capture");
    let disconnect = observeTranscriptOffset(previous, virtualizer, vi.fn());
    onTestFinished(() => disconnect());

    element.dispatchEvent(new Event("scroll"));
    expect(virtualizer.scrollElement).toBe(element);
    expect(state.scrollCommand).toBe(successorCommand);
    expect(successorNative).not.toHaveBeenCalled();
    expect(successorReader).not.toHaveBeenCalled();
    expect(previousCapture).not.toHaveBeenCalled();
    expect(oldReader.mock.calls).toEqual(boundary === "reader policy" ? [[true]] : []);

    // Only the successor's own native arrival may settle its command and capture the tail.
    element.dispatchEvent(new Event("scroll"));
    expect(state.scrollCommand).toBeNull();
    expect(successorNative).toHaveBeenCalledExactlyOnceWith(readerScroll(800, 0));
    expect(successorReader).toHaveBeenCalledExactlyOnceWith(true);
    expect(successorCapture).toHaveBeenCalledExactlyOnceWith(
      element,
      CHAT_TRANSCRIPT_END_THRESHOLD_PX,
    );
    expect(oldNative).toHaveBeenCalledExactlyOnceWith(readerScroll(800, 0));
    expect(previousCapture).not.toHaveBeenCalled();
    expect(oldReader.mock.calls).toEqual(boundary === "reader policy" ? [[true]] : []);
  },
);
