/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectShellViewport, shellViewport } from "./shell-viewport.ts";

let viewport: EventTarget & { height: number; offsetTop: number; scale: number };
let disconnect: (() => void) | undefined;
let frames: Map<number, FrameRequestCallback>;
let nextFrame = 0;
const root = document.documentElement;
const height = () => root.style.getPropertyValue("--shell-viewport-height");
const inset = () => root.style.getPropertyValue("--shell-safe-area-bottom");
const keyboard = () => root.hasAttribute("data-shell-keyboard");
function flush() {
  const pending = [...frames.values()];
  frames.clear();
  for (const callback of pending) {
    callback(0);
  }
}
function resize(values: Partial<typeof viewport>, event = "resize") {
  Object.assign(viewport, values);
  viewport.dispatchEvent(new Event(event));
  flush();
}
function editor(shadow = false) {
  const input = document.createElement("textarea");
  if (shadow) {
    const host = document.createElement("div");
    document.body.append(host);
    host.attachShadow({ mode: "open" }).append(input);
  } else {
    document.body.append(input);
  }
  input.focus();
  return input;
}

beforeEach(() => {
  viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  frames = new Map();
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerHeight", 844);
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
});
afterEach(() => {
  disconnect?.();
  disconnect = undefined;
  document.body.replaceChildren();
  root.style.removeProperty("--shell-viewport-base");
  vi.unstubAllGlobals();
});

describe("shell visual viewport", () => {
  it.each([
    { focus: "none", heights: [900, 1440, 844], layoutResize: true },
    { focus: "none", heights: [782], layoutResize: false },
    { focus: "editor", heights: [782], layoutResize: false },
    { focus: "button", heights: [480], layoutResize: false },
  ])(
    "bounds $focus occlusion without inventing a keyboard ($heights)",
    ({ focus, heights, layoutResize }) => {
      if (focus === "button") {
        const button = document.createElement("input");
        button.type = "button";
        document.body.append(button);
        button.focus();
      }
      disconnect = connectShellViewport();
      if (focus === "editor") {
        editor();
        flush();
      }
      for (const next of heights) {
        if (layoutResize) {
          vi.stubGlobal("innerHeight", next);
          Object.assign(viewport, { height: next });
          window.dispatchEvent(new Event("resize"));
          flush();
        } else {
          resize({ height: next });
        }
        expect(height()).toBe(`${next}px`);
        expect(inset()).toBe("");
        if (next === 782) {
          resize({ height: 770, offsetTop: 12 }, "scroll");
          expect(height()).toBe("782px");
          expect(inset()).toBe("");
        }
      }
    },
  );

  it.each([false, true])(
    "tracks keyboard pan and dismissal with retained focus (shadow: %s)",
    (shadow) => {
      disconnect = connectShellViewport();
      const input = editor(shadow);
      resize({ height: 480 });
      expect(height()).toBe("480px");
      expect(inset()).toBe("0px");
      expect(keyboard()).toBe(true);
      resize({ height: 440, offsetTop: 70 }, "scroll");
      expect(height()).toBe("510px");
      expect(root.style.getPropertyValue("--shell-visible-height")).toBe("440px");
      expect(keyboard()).toBe(true);
      resize({ height: 844, offsetTop: 0 });
      expect(height()).toBe("844px");
      expect(root.style.getPropertyValue("--shell-visible-height")).toBe("844px");
      expect(inset()).toBe("");
      expect(keyboard()).toBe(false);
      expect(input.matches(":focus")).toBe(true);
    },
  );

  it("cancels keyboard-open drags that would pan Safari's visual viewport", () => {
    const drag = (target: Element, deltaY: number, holdMs = 0) => {
      const touch = (y: number, type: string, timeStamp: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true, composed: true });
        Object.defineProperties(event, {
          touches: { value: [{ clientX: 100, clientY: y }] },
          timeStamp: { value: timeStamp },
        });
        target.dispatchEvent(event);
        return event;
      };
      touch(400, "touchstart", 1000);
      return touch(400 + deltaY, "touchmove", 1000 + holdMs + 16).defaultPrevented;
    };
    const thread = document.createElement("div");
    thread.style.overflowY = "auto";
    const message = document.createElement("p");
    thread.append(message);
    document.body.append(thread);
    Object.defineProperties(thread, {
      scrollHeight: { value: 2000 },
      clientHeight: { value: 400 },
    });
    disconnect = connectShellViewport();
    const input = editor();
    expect(drag(input, -40)).toBe(false);
    resize({ height: 480 });

    expect(drag(input, -40)).toBe(true);
    thread.scrollTop = 1600;
    expect(drag(message, -40)).toBe(true);
    expect(drag(message, 40)).toBe(false);
    thread.scrollTop = 0;
    expect(drag(message, 40)).toBe(true);
    expect(drag(input, -40, 500)).toBe(false);
    resize({ height: 440, offsetTop: 70 }, "scroll");
    expect(drag(input, 40)).toBe(false);
    expect(drag(input, -40)).toBe(true);

    resize({ height: 844 });
    expect(drag(input, -40)).toBe(false);
  });

  it("captures focus before a content-resizing keyboard and restores its inset", () => {
    disconnect = connectShellViewport();
    editor();
    vi.stubGlobal("innerHeight", 480);
    resize({ height: 480 });
    expect(height()).toBe("480px");
    expect(inset()).toBe("0px");
    vi.stubGlobal("innerHeight", 844);
    resize({ height: 844 });
    expect(height()).toBe("844px");
    expect(inset()).toBe("");
  });

  it("keeps the original blur deadline when the Sessions drawer closes early", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      vi.stubGlobal("innerWidth", 844);
      vi.stubGlobal("innerHeight", 858);
      disconnect = connectShellViewport(() => true);
      const pane = document.createElement("openclaw-chat-pane");
      const composer = document.createElement("div");
      composer.className = "agent-chat__composer-combobox";
      const input = document.createElement("textarea");
      composer.append(input);
      pane.append(composer);
      document.body.append(pane);
      input.focus();
      vi.stubGlobal("innerHeight", 540);
      resize({ height: 540 });
      input.blur();
      shellViewport.setNavDrawerOpen(true);
      vi.stubGlobal("innerHeight", 820);
      resize({ height: 820 });
      vi.advanceTimersByTime(350);
      shellViewport.setNavDrawerOpen(false);
      flush();
      expect(shellViewport.portraitKeyboard).toBe(true);
      vi.advanceTimersByTime(150);
      flush();
      expect(shellViewport.portraitKeyboard).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not carry portrait keyboard geometry into landscape", () => {
    disconnect = connectShellViewport();
    editor();
    resize({ height: 480 });
    vi.stubGlobal("innerWidth", 844);
    vi.stubGlobal("innerHeight", 390);
    resize({ height: 390 });
    window.dispatchEvent(new Event("orientationchange"));
    flush();
    expect(height()).toBe("390px");
    expect(inset()).toBe("");
    resize({ height: 210 });
    expect(height()).toBe("210px");
    expect(inset()).toBe("0px");
  });

  it("uses the layout height while the display handoff reports an invalid height", () => {
    disconnect = connectShellViewport();
    editor();
    for (const heightDuringSwitch of [0, -82]) {
      resize({ height: heightDuringSwitch });
      expect(height()).toBe("844px");
      expect(keyboard()).toBe(false);
      expect(inset()).toBe("");
    }
    resize({ height: 451 });
    expect(keyboard()).toBe(true);
    expect(height()).toBe("451px");
  });

  it("refreshes a clipped standalone landscape viewport once per rotation and restores cover", () => {
    const meta = document.createElement("meta");
    meta.name = "viewport";
    const original = "width=device-width, viewport-fit=cover, interactive-widget=resizes-content";
    meta.content = original;
    document.head.append(meta);
    try {
      let clipped = false;
      vi.stubGlobal("matchMedia", () => ({ matches: clipped }));
      disconnect = connectShellViewport();
      clipped = true;
      vi.stubGlobal("innerHeight", 587);
      resize({ height: 587 });
      expect(meta.content).toBe(original);
      window.dispatchEvent(new Event("orientationchange"));
      flush();
      expect(meta.content).toContain("viewport-fit=contain");
      vi.stubGlobal("innerHeight", 669);
      resize({ height: 669, offsetTop: -82 });
      expect(meta.content).toBe(original);
      expect(height()).toBe("669px");
      const input = editor();
      resize({ height: 337, offsetTop: 0 });
      expect(meta.content).toBe(original);
      input.blur();
      resize({ height: 587 });
      expect(meta.content).toContain("viewport-fit=contain");
      flush();
      expect(meta.content).toBe(original);
      window.dispatchEvent(new Event("orientationchange"));
      resize({ scale: 2 });
      expect(meta.content).toBe(original);
      window.dispatchEvent(new Event("orientationchange"));
      resize({ scale: 1 });
      disconnect();
      disconnect = undefined;
      expect(meta.content).toBe(original);
      expect(frames.size).toBe(0);
    } finally {
      meta.remove();
    }
  });

  it("leaves pinch zoom and panning to the browser, including while focused", () => {
    disconnect = connectShellViewport();
    editor();
    resize({ height: 480 });
    resize({ height: 422, scale: 2, offsetTop: 50 });
    expect(height()).toBe("");
    expect(root.style.getPropertyValue("--shell-visible-height")).toBe("");
    expect(inset()).toBe("");
    resize({ height: 480, scale: 1, offsetTop: 0 });
    expect(height()).toBe("480px");
  });

  it("coalesces events, removes root overrides, and releases every listener on disconnect", () => {
    disconnect = connectShellViewport();
    editor();
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("resize"));
    expect(frames.size).toBe(1);
    flush();
    resize({ height: 480 });
    window.dispatchEvent(new Event("resize"));
    disconnect();
    expect(frames.size).toBe(0);
    expect(height()).toBe("");
    expect(root.style.getPropertyValue("--shell-visible-height")).toBe("");
    expect(inset()).toBe("");
    expect(keyboard()).toBe(false);
    resize({ height: 300 });
    window.dispatchEvent(new Event("orientationchange"));
    document.dispatchEvent(new Event("focusin"));
    document.dispatchEvent(new Event("focusout"));
    expect(frames.size).toBe(0);
    disconnect = connectShellViewport();
    expect(height()).toBe("300px");
  });

  it("retains the CSS fallback without VisualViewport", () => {
    vi.stubGlobal("visualViewport", undefined);
    disconnect = connectShellViewport();
    editor();
    window.dispatchEvent(new Event("resize"));
    expect(height()).toBe("");
    expect(root.style.getPropertyValue("--shell-visible-height")).toBe("");
    expect(inset()).toBe("");
    expect(frames.size).toBe(0);
  });
});
