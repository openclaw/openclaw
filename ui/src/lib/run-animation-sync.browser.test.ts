import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../styles/lobster-pet.css";
import "../test-helpers/load-styles.ts";
import { installRunAnimationSync } from "./run-animation-sync.ts";

const start = (className: string) => {
  const mark = document.body.appendChild(document.createElement("span"));
  mark.className = className;
  return mark;
};
const animationOf = (mark: Element) => mark.getAnimations({ subtree: true })[0];
const timeOf = (mark: Element) => animationOf(mark)?.currentTime;
const taken = (mark: Element) => expect.poll(() => animationOf(mark)?.playbackRate).toBe(0);

describe.skipIf(navigator.userAgent.includes("jsdom"))("run animation sync", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    installRunAnimationSync();
  });
  afterEach(() => {
    document.body.replaceChildren();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("moves marks together, 12 times per breath, and leaves other animations alone", async () => {
    const pet = start("lob-heisenbug-frame");
    const early = start("session-run-spinner");
    await taken(early);
    vi.advanceTimersByTime(700);
    const late = start("session-glyph__ring");
    await taken(late);
    const times = new Set();
    for (let elapsed = 0; elapsed < 4800; elapsed += 5) {
      vi.advanceTimersByTime(5);
      expect(timeOf(early)).toBe(timeOf(late));
      times.add(timeOf(early));
    }
    expect(times.size).toBeLessThanOrEqual(13);
    expect(animationOf(pet)!.playbackRate).toBe(1);
  });

  it("lets go of a mark that went still and takes it back in step", async () => {
    const running = start("session-glyph__ring");
    const mark = start("session-glyph__ring");
    await taken(running);
    await taken(mark);
    mark.classList.add("session-glyph__ring--queued");
    vi.advanceTimersByTime(400);
    const asked = vi.spyOn(mark, "getAnimations");
    vi.advanceTimersByTime(1200);
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
    mark.classList.remove("session-glyph__ring--queued");
    await taken(mark);
    vi.advanceTimersByTime(400);
    expect(timeOf(mark)).toBe(timeOf(running));
  });

  it("rests while nothing is on screen and catches up afterwards", async () => {
    const mark = start("session-run-spinner");
    mark.style.marginTop = "5000px";
    await taken(mark);
    await expect.poll(() => vi.runOnlyPendingTimers().getTimerCount()).toBe(0);
    const held = Number(timeOf(mark));
    vi.advanceTimersByTime(3000);
    expect(timeOf(mark)).toBe(held);
    mark.style.marginTop = "";
    await expect.poll(() => Number(timeOf(mark))).toBeGreaterThan(held + 2000);
    vi.spyOn(document, "hidden", "get").mockReturnValueOnce(true);
    vi.advanceTimersByTime(800);
    expect(vi.getTimerCount()).toBe(0);
  });
});
