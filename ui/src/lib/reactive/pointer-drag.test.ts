import { createRoot } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createPointerDrag } from "./pointer-drag.ts";

afterEach(() => vi.restoreAllMocks());

function pointer(type: string, pointerId = 7) {
  return new PointerEvent(type, { pointerId, bubbles: true });
}

function fixture(options?: Parameters<typeof createPointerDrag>[0]) {
  const target = document.createElement("div");
  const captured = new Set<number>();
  target.setPointerCapture = vi.fn((id) => captured.add(id));
  target.hasPointerCapture = (id) => captured.has(id);
  const releasePointerCapture = vi.fn((id: number) => {
    captured.delete(id);
    target.dispatchEvent(pointer("lostpointercapture", id));
  });
  target.releasePointerCapture = releasePointerCapture;
  const { drag, dispose } = createRoot((stop) => ({
    drag: createPointerDrag(options),
    dispose: stop,
  }));
  onTestFinished(dispose);
  const handlers = { move: vi.fn(), end: vi.fn(), cancel: vi.fn() };
  return { drag, dispose, target, captured, handlers, releasePointerCapture };
}

it("only admits one pointer and ignores other pointers throughout its lifetime", () => {
  const { drag, target, handlers } = fixture();
  expect(drag.start(pointer("pointerdown"), target, handlers)).toBe(true);
  expect(drag.start(pointer("pointerdown", 8), target, handlers)).toBe(false);
  window.dispatchEvent(pointer("pointermove", 8));
  window.dispatchEvent(pointer("pointerup", 8));
  window.dispatchEvent(pointer("pointercancel", 8));
  target.dispatchEvent(pointer("lostpointercapture", 8));
  expect(handlers.move).not.toHaveBeenCalled();
  expect(handlers.end).not.toHaveBeenCalled();
  expect(handlers.cancel).not.toHaveBeenCalled();
  window.dispatchEvent(pointer("pointermove"));
  expect(handlers.move).toHaveBeenCalledOnce();
  window.dispatchEvent(pointer("pointerup"));
  expect(handlers.end).toHaveBeenCalledOnce();
  expect(handlers.cancel).not.toHaveBeenCalled();
});

it("releases capture before completion and can start another gesture from the completion callback", () => {
  const { drag, target, captured, handlers, releasePointerCapture } = fixture();
  handlers.end.mockImplementation(() => {
    expect(captured.has(7)).toBe(false);
    expect(drag.start(pointer("pointerdown", 8), target, handlers)).toBe(true);
  });
  drag.start(pointer("pointerdown"), target, handlers);
  window.dispatchEvent(pointer("pointerup"));
  expect(releasePointerCapture).toHaveBeenCalledExactlyOnceWith(7);
  expect(handlers.end).toHaveBeenCalledOnce();
  expect(handlers.cancel).not.toHaveBeenCalled();
  expect(captured.has(8)).toBe(true);
});

const cancellations: Array<[string, (state: ReturnType<typeof fixture>) => void, boolean]> = [
  ["pointercancel", () => window.dispatchEvent(pointer("pointercancel")), true],
  ["lostpointercapture", ({ target }) => target.dispatchEvent(pointer("lostpointercapture")), true],
  ["blur", () => window.dispatchEvent(new Event("blur")), true],
  ["explicit", ({ drag }) => drag.cancel(), true],
  ["dispose", ({ dispose }) => dispose(), false],
];

it.each(cancellations)(
  "retires a gesture on %s and ignores later pointer events",
  (_reason, cancel, canRestart) => {
    const state = fixture();
    const { drag, target, captured, handlers } = state;
    drag.start(pointer("pointerdown"), target, handlers);
    cancel(state);
    expect(captured.size).toBe(0);
    expect(handlers.cancel).toHaveBeenCalledOnce();
    window.dispatchEvent(pointer("pointermove"));
    window.dispatchEvent(pointer("pointerup"));
    drag.cancel();
    expect(handlers.move).not.toHaveBeenCalled();
    expect(handlers.end).not.toHaveBeenCalled();
    expect(handlers.cancel).toHaveBeenCalledOnce();
    expect(drag.start(pointer("pointerdown", 8), target, handlers)).toBe(canRestart);
  },
);

it("tracks synthetic input when the browser has no pointer to capture", () => {
  const { drag, target, handlers } = fixture();
  target.setPointerCapture = () => {
    throw new DOMException("No active pointer", "NotFoundError");
  };
  expect(drag.start(pointer("pointerdown"), target, handlers)).toBe(true);
  window.dispatchEvent(pointer("pointerup"));
  expect(handlers.end).toHaveBeenCalledOnce();
});

it("coalesces moves to one per frame, flushes the latest on end, and drops it on cancel", () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => frames.delete(id));
  const runFrames = () => {
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach((callback) => callback(0));
  };
  const move = (clientX: number) =>
    window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, clientX }));
  const { drag, target, handlers } = fixture({ coalesceMoves: true });
  const positions = () => handlers.move.mock.calls.map(([event]) => event.clientX);

  drag.start(pointer("pointerdown"), target, handlers);
  move(1);
  move(2);
  expect(handlers.move).not.toHaveBeenCalled();
  runFrames();
  expect(positions()).toEqual([2]);
  runFrames();
  expect(positions()).toEqual([2]);
  move(3);
  handlers.end.mockImplementation(() => expect(positions()).toEqual([2, 3]));
  window.dispatchEvent(pointer("pointerup"));
  expect(handlers.end).toHaveBeenCalledOnce();
  expect(frames.size).toBe(0);

  drag.start(pointer("pointerdown"), target, handlers);
  move(4);
  drag.cancel();
  runFrames();
  expect(positions()).toEqual([2, 3]);
  expect(handlers.cancel).toHaveBeenCalledOnce();
});
