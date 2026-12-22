import { afterEach, describe, expect, it } from "vitest";
import "../test-helpers/load-styles.ts";
import { installRunAnimationSync } from "./run-animation-sync.ts";

const hasBrowserLayout = !navigator.userAgent.toLowerCase().includes("jsdom");

const start = (className: string) => {
  const mark = document.body.appendChild(document.createElement("span"));
  mark.className = className;
  return mark;
};
const startTimes = (marks: Element[]) =>
  marks.map((mark) => mark.getAnimations({ subtree: true })[0]?.startTime);

afterEach(() => {
  document.body.replaceChildren();
});

describe.skipIf(!hasBrowserLayout)("run animation sync", () => {
  it("breathes marks in step whenever they start, and leaves queued ones still", async () => {
    installRunAnimationSync();
    const early = start("session-run-spinner");
    await expect.poll(() => startTimes([early])).toEqual([0]);
    const late = start("session-glyph__ring session-glyph__ring--queued");
    const inner = start("chat-processes__spinner");
    await expect.poll(() => startTimes([early, inner])).toEqual([0, 0]);
    expect(late.getAnimations()).toHaveLength(0);
    late.classList.remove("session-glyph__ring--queued");
    await expect.poll(() => startTimes([early, late, inner])).toEqual([0, 0, 0]);
  });
});
