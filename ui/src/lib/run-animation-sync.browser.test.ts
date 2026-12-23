import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../test-helpers/load-styles.ts";
import { installRunAnimationSync } from "./run-animation-sync.ts";

const hasBrowserLayout = !navigator.userAgent.toLowerCase().includes("jsdom");

const start = (className: string, content = "") => {
  const mark = document.body.appendChild(document.createElement("span"));
  mark.className = className;
  mark.innerHTML = content;
  return mark;
};
const animationOf = (mark: Element) => mark.getAnimations({ subtree: true })[0];
const taken = (mark: Element) => expect.poll(() => animationOf(mark)?.playbackRate).toBe(0);

describe.skipIf(!hasBrowserLayout)("run animation sync", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    installRunAnimationSync();
  });
  afterEach(() => {
    document.body.replaceChildren();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("breathes marks in step whenever they start, and leaves queued ones still", async () => {
    const early = start("session-run-spinner");
    await taken(early);
    vi.advanceTimersByTime(700);
    const late = start("session-glyph__ring session-glyph__ring--queued");
    const inner = start("chat-processes__spinner");
    await taken(inner);
    expect(late.getAnimations()).toHaveLength(0);
    late.classList.remove("session-glyph__ring--queued");
    await taken(late);
    const times = [early, inner, late].map((mark) => animationOf(mark)?.currentTime);
    expect(new Set(times).size).toBe(1);
  });

  it.each([
    { marks: ["session-run-spinner"], changes: 12 },
    { marks: ["chat-reading-indicator"], changes: 6 },
    { marks: ["session-run-spinner", "chat-reading-indicator"], changes: 12 },
  ])("shows each step of $marks on time, in $changes moments", async ({ marks, changes }) => {
    for (const mark of marks) {
      vi.advanceTimersByTime(90);
      await taken(start(mark, '<svg><path class="claw-icon__jaw"></path></svg>'));
    }
    const animations = document.getAnimations();
    expect(animations).toHaveLength(marks.length);
    const look = () =>
      animations
        .map(({ effect }) => getComputedStyle((effect as KeyframeEffect).target!))
        .map(({ opacity, transform }) => `${opacity} ${transform}`)
        .join(" ");
    const lookAt = (time: number) => {
      const held = animations.map(({ currentTime }) => currentTime);
      animations.forEach((animation) => (animation.currentTime = time));
      const due = look();
      animations.forEach((animation, index) => (animation.currentTime = held[index]!));
      return due;
    };
    let shown = look();
    let moments = 0;
    for (let elapsed = 0; elapsed < 4800; elapsed += 5) {
      vi.advanceTimersByTime(5);
      const next = look();
      expect([lookAt(performance.now()), lookAt(performance.now() - 3)]).toContain(next);
      moments += Number(next !== shown);
      shown = next;
    }
    expect(moments).toBe(changes);
  });

  it("holds a paused mark until it runs again", async () => {
    const mark = start("session-run-spinner");
    await taken(mark);
    mark.style.animationPlayState = "paused";
    const held = animationOf(mark)!.currentTime;
    vi.advanceTimersByTime(2000);
    expect(animationOf(mark)!.currentTime).toBe(held);
    mark.style.animationPlayState = "running";
    vi.advanceTimersByTime(2000);
    expect(animationOf(mark)!.currentTime).toBeGreaterThan(Number(held));
  });

  it("rests while the tab is hidden and catches up when it is back", async () => {
    const mark = start("session-run-spinner");
    await taken(mark);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    vi.advanceTimersByTime(4800);
    expect(vi.getTimerCount()).toBe(0);
    hidden.mockRestore();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(animationOf(mark)!.currentTime).toBe(performance.now());
  });

  it("leaves smooth and one-off animations to CSS", async () => {
    document.body.innerHTML = `<style>@keyframes test-fade { to { opacity: 0.5; } }</style>
      <p style="animation: test-fade 1s linear infinite"></p><p style="animation: test-fade 9s steps(3)"></p>`;
    const started = vi.fn();
    document.addEventListener("animationstart", started);
    await expect.poll(() => started.mock.calls.length).toBe(2);
    expect(document.getAnimations().map((animation) => animation.playbackRate)).toEqual([1, 1]);
  });
});
