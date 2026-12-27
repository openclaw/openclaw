import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../styles/lobster-pet.css";
import "../test-helpers/load-styles.ts";
import { installRunAnimationSync } from "./run-animation-sync.ts";

const start = (className: string) => {
  const mark = document.body.appendChild(document.createElement("span"));
  mark.className = className;
  return mark;
};
const animationOf = (mark: Element) => mark.getAnimations({ subtree: true })[0]!;

const focus = (active: boolean) => {
  vi.spyOn(document, "hasFocus").mockReturnValue(active);
  window.dispatchEvent(new Event(active ? "focus" : "blur"));
};

describe.skipIf(navigator.userAgent.includes("jsdom"))("run animation sync", () => {
  beforeEach(() => {
    focus(true);
    return installRunAnimationSync();
  });
  afterEach(() => {
    document.body.replaceChildren();
    document.documentElement.removeAttribute("data-native-window-active");
    vi.restoreAllMocks();
  });

  it("runs the original spin at native speed and leaves the pet alone on blur", async () => {
    const pet = start("lob-heisenbug-frame");
    const ring = start("session-run-spinner");
    await expect.poll(() => ring.getAttribute("data-run-motion")).toBe("visible");
    const spin = animationOf(ring);
    expect(spin).toMatchObject({ playbackRate: 1, animationName: "btn-spinner-spin" });
    expect(spin.effect?.getTiming()).toMatchObject({ duration: 1600, easing: "linear" });
    focus(false);
    await expect.poll(() => spin.playState).toBe("paused");
    expect(animationOf(pet).playState).toBe("running");
    focus(true);
    await expect.poll(() => spin.playState).toBe("running");
    expect(animationOf(ring)).toBe(spin);
  });

  it("keeps new work paused in an inactive native window and while the page is hidden", async () => {
    const root = document.documentElement;
    root.dataset.nativeWindowActive = "false";
    const mark = start("session-run-spinner");
    await expect.poll(() => animationOf(mark).playState).toBe("paused");
    const queued = start("session-glyph__ring");
    await expect.poll(() => animationOf(queued).playState).toBe("paused");
    queued.classList.add("session-glyph__ring--queued");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    root.dataset.nativeWindowActive = "true";
    expect(animationOf(mark).playState).toBe("paused");
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await expect.poll(() => animationOf(mark).playState).toBe("running");
    expect(queued.getAnimations()).toHaveLength(0);
  });

  it("resumes a scrolled mark only when both visible and focused", async () => {
    const mark = start("session-run-spinner");
    mark.style.marginTop = "5000px";
    await expect.poll(() => animationOf(mark).playState).toBe("paused");
    focus(false);
    mark.style.marginTop = "";
    await expect.poll(() => mark.getAttribute("data-run-motion")).toBe("visible");
    expect(animationOf(mark).playState).toBe("paused");
    focus(true);
    await expect.poll(() => animationOf(mark).playState).toBe("running");
  });
});
