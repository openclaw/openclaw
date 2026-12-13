/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import { TranscriptEndAnchor } from "./chat-transcript-end-anchor.ts";
import { subscribeTranscriptScroll } from "./chat-transcript-scroll-events.ts";

const correction = (before: number, after: number, resumeFollow = false) => ({
  before,
  after,
  resumeFollow,
});

function fixture(offset = 600) {
  const element = document.createElement("div");
  let height = 400;
  const readHeight = vi.fn(() => height);
  const readContent = vi.fn(() => 1000);
  Object.defineProperties(element, {
    clientHeight: { get: readHeight },
    scrollHeight: { get: readContent },
  });
  element.scrollTop = offset;
  const anchor = new TranscriptEndAnchor(() => {});
  anchor.recordViewport(element);
  readHeight.mockClear();
  readContent.mockClear();
  return {
    element,
    anchor,
    commit: (changed: boolean, canFollow: boolean) =>
      anchor.commitComposerResize(element, changed, canFollow, false),
    readHeight,
    readContent,
    resize: (next: number) => (height = next),
  };
}

it.each(["reader", "uncaptured", "suspended"] as const)(
  "records the new end without following when end anchoring cannot act: %s",
  (reason) => {
    const { element, anchor, resize } = fixture();
    if (reason !== "uncaptured") {
      anchor.capture(element);
    }
    resize(300);
    const follow = vi.fn();
    anchor.reconcile(element, reason !== "reader", reason === "suspended", follow);
    expect(anchor.isRecordedEnd(700)).toBe(true);
    expect(element.scrollTop).toBe(600);
    expect(follow).not.toHaveBeenCalled();
  },
);

it.each([
  ["unchanged viewport", 600, 600, 400, true, 600, false],
  ["near end", 594, 594, 300, true, 700, false],
  ["native return before viewport resize", 0, 600, 400, false, 600, true],
] as const)(
  "preserves composer resize intent after %s",
  (_, offset, before, height, canFollow, after, resumeFollow) => {
    const { element, anchor, commit, resize } = fixture(offset);
    const resized = vi.fn();
    onTestFinished(subscribeTranscriptScroll(element, resized));
    anchor.invalidateComposerResize(true);
    element.scrollTop = before;
    resize(height);
    expect(commit(true, canFollow)).toEqual({ before, after, resumeFollow });
    expect(element.scrollTop).toBe(after);
    if (height === 400 && !resumeFollow) {
      expect(resized).not.toHaveBeenCalled();
    } else {
      expect(resized).toHaveBeenCalledWith(expect.objectContaining({ resumeFollow }));
    }
  },
);

it.each([true, false])("keeps follow through shrink/regrowth: %s", (canFollow) => {
  const { element, anchor, commit, resize } = fixture(canFollow ? 600 : 550);
  anchor.invalidateComposerResize(canFollow);
  resize(500);
  element.scrollTop = 500;
  expect(commit(true, canFollow)).toEqual(correction(canFollow ? 600 : 500, 500));
  if (!canFollow) {
    anchor.reconcile(element, false, false, vi.fn());
  }
  anchor.invalidateComposerResize(canFollow);
  resize(canFollow ? 450 : 400);
  expect(commit(true, canFollow)).toEqual(correction(500, canFollow ? 550 : 500));
});

it("preserves a capped editor's end intent until late native ancestor scrolling settles", () => {
  const { element, anchor, commit, readHeight, readContent } = fixture();
  for (let index = 0; index < 10; index += 1) {
    anchor.invalidateComposerResize(true);
    expect(commit(false, true)).toBeNull();
  }
  expect(readHeight).not.toHaveBeenCalled();
  expect(readContent).not.toHaveBeenCalled();
  expect(element.scrollTop).toBe(600);
  element.scrollTop = 500;
  expect(commit(true, true)).toEqual(correction(500, 600));
});

it("retires pending maintenance when the reader takes over", () => {
  const { element, anchor, commit, resize, readContent } = fixture();
  anchor.invalidateComposerResize(true);
  anchor.cancelComposerResize();
  resize(300);
  element.scrollTop = 200;
  expect(commit(true, true)).toBeNull();
  expect(readContent).not.toHaveBeenCalled();
  expect(element.scrollTop).toBe(200);
});

it("holds the end it captured until reconciliation follows the grown range", () => {
  const { element, anchor, resize } = fixture();
  anchor.capture(element);
  resize(300);
  expect(anchor.holdsEnd(element)).toBe(true);
  const follow = vi.fn();
  anchor.reconcile(element, true, false, follow);
  expect(follow).toHaveBeenCalledOnce();
});

it("checks observed end state and uncaptured holdsEnd without reading scrollTop", () => {
  const { element, anchor } = fixture();
  anchor.capture(element);
  const readScrollTop = vi.spyOn(element, "scrollTop", "get");
  expect(anchor.holdsObservedEnd(600)).toBe(true);
  expect(anchor.holdsObservedEnd(590)).toBe(false);
  anchor.clear();
  expect(anchor.holdsEnd(element)).toBe(false);
  expect(readScrollTop).not.toHaveBeenCalled();
});
