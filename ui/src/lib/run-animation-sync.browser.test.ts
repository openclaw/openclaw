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
    ["session-run-spinner", ""],
    ["chat-reading-indicator", '<svg><path class="claw-icon__jaw"></path></svg>'],
  ])("shows every step of %s on time", async (className, content) => {
    const mark = start(className, content);
    await taken(mark);
    const first = animationOf(mark)!;
    const adopted = first.currentTime;
    while (first.currentTime === adopted) {
      vi.advanceTimersByTime(1);
    }
    const looks = mark.getAnimations({ subtree: true }).map((animation) => {
      const { target } = animation.effect as KeyframeEffect;
      const offset = Number(animation.currentTime) - performance.now();
      const look = () =>
        `${getComputedStyle(target!).opacity} ${getComputedStyle(target!).transform}`;
      const lookAt = (time: number) => {
        const held = animation.currentTime;
        animation.currentTime = time + offset;
        const due = look();
        animation.currentTime = held;
        return due;
      };
      return { look, lookAt, seen: new Set<string>() };
    });
    expect(looks.length).toBeGreaterThan(0);
    for (let elapsed = 0; elapsed < 6000; elapsed += 5) {
      vi.advanceTimersByTime(5);
      const now = performance.now();
      for (const { look, lookAt, seen } of looks) {
        seen.add(look());
        expect([lookAt(now), lookAt(now - 3)]).toContain(look());
      }
    }
    expect(Math.min(...looks.map(({ seen }) => seen.size))).toBeGreaterThan(2);
  });

  it("changes rings and claw in the same few moments", async () => {
    start("session-run-spinner");
    vi.advanceTimersByTime(90);
    start("session-glyph__ring");
    const claw = start("chat-reading-indicator", '<svg><path class="claw-icon__jaw"></path></svg>');
    await taken(claw);
    const marks = document.getAnimations().map(({ effect }) => (effect as KeyframeEffect).target!);
    expect(marks).toHaveLength(3);
    const look = () =>
      marks
        .map((mark) => getComputedStyle(mark).opacity + getComputedStyle(mark).transform)
        .join(" ");
    let shown = look();
    let moments = 0;
    for (let elapsed = 0; elapsed < 4800; elapsed += 5) {
      vi.advanceTimersByTime(5);
      const next = look();
      moments += Number(next !== shown);
      shown = next;
    }
    expect(moments).toBe(12);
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
