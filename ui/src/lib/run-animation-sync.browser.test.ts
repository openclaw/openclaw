import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../pages/chat/components/chat-activity-pills.css";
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
    const title = start("chat-activity-group__label chat-activity-group__label--live text-shimmer");
    title.innerHTML =
      'Running checks<span class="shimmer-light"><span><span data-text="Running checks"></span></span></span>';
    const sweep = () =>
      title
        .getAnimations({ subtree: true })
        .filter((light) => light instanceof CSSAnimation && light.animationName === "text-shimmer")
        .map((light) => light.playState);
    await expect.poll(sweep).toEqual(["paused", "paused"]);
    await expect.poll(() => getComputedStyle(title).opacity).toBe("1");
    const queued = start("session-glyph__ring");
    await expect.poll(() => animationOf(queued).playState).toBe("paused");
    queued.classList.add("session-glyph__ring--queued");
    root.dataset.nativeWindowActive = "true";
    await expect.poll(() => animationOf(mark).playState).toBe("running");
    await expect.poll(sweep).toEqual(["running", "running"]);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await expect.poll(() => animationOf(mark).playState).toBe("paused");
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await expect.poll(() => animationOf(mark).playState).toBe("running");
    expect(queued.getAnimations()).toHaveLength(0);
  });

  it("keeps the claw paused when approval ends a flurry without replacing the icon", async () => {
    const claw = start("chat-reading-indicator chat-reading-indicator--flurry");
    claw.innerHTML = '<svg><path class="claw-icon__jaw" d="M1 1h8v8Z" /></svg>';
    const states = () => claw.getAnimations({ subtree: true }).map((mark) => mark.playState);
    focus(false);
    await expect.poll(states).toEqual(["paused", "paused", "paused", "paused"]);
    const cancelled = vi.fn();
    claw.addEventListener("animationcancel", cancelled);
    claw.classList.remove("chat-reading-indicator--flurry");
    await expect.poll(() => cancelled.mock.calls.length).toBe(2);
    await expect.poll(states).toEqual(["paused", "paused"]);
    focus(true);
    await expect.poll(states).toEqual(["running", "running"]);
    for (const variant of ["southpaw", "shadowbox"]) {
      claw.className = `chat-reading-indicator chat-reading-indicator--${variant}`;
      focus(false);
      const pseudo = variant === "shadowbox" ? "::after" : null;
      expect(getComputedStyle(claw, pseudo).animationPlayState).toBe("paused");
      focus(true);
      expect(getComputedStyle(claw, pseudo).animationPlayState).toBe("running");
    }
  });

  it("leaves nothing tracked on a label that outlives its light", async () => {
    const label = start("text-shimmer");
    label.innerHTML =
      'Compacting<span class="shimmer-light"><span><span data-text="Compacting"></span></span></span>';
    const light = label.querySelector(".shimmer-light")!;
    await expect.poll(() => light.getAttribute("data-run-motion")).toBe("visible");
    light.remove();
    label.classList.remove("text-shimmer");
    expect(label.outerHTML).toBe('<span class="">Compacting</span>');
  });

  it("pauses a pill's light while its dock is inactive", async () => {
    const dock = start("chat-activity-pills");
    dock.innerHTML =
      '<span class="text-shimmer">Working<span class="shimmer-light"><span><span data-text="Working"></span></span></span></span>';
    const sweep = () => dock.getAnimations({ subtree: true }).map((mark) => mark.playState);
    await expect.poll(() => dock.querySelector("[data-run-motion]")).not.toBeNull();
    expect(sweep()).toEqual(["running", "running"]);
    dock.dataset.presented = "false";
    expect(sweep()).toEqual(["paused", "paused"]);
    dock.dataset.presented = "true";
    expect(sweep()).toEqual(["running", "running"]);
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
