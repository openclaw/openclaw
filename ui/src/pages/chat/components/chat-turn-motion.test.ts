/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { observeTurnMotion } from "./chat-turn-motion.ts";

it("keeps a tool summary bright through a burst and fades status without animating the timer", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const thread = document.body.appendChild(document.createElement("div"));
  thread.setAttribute("data-preview-live", "");
  const button = thread.appendChild(document.createElement("button"));
  button.className = "chat-activity-group__summary";
  const label = button.appendChild(document.createElement("span"));
  label.className = "chat-activity-group__label";
  const status = thread.appendChild(document.createElement("span"));
  status.className = "chat-working-indicator__status";
  const phase = status.appendChild(document.createElement("span"));
  const timer = status.appendChild(document.createElement("span"));
  timer.className = "chat-working-indicator__elapsed";
  const motion = Object.assign(new EventTarget(), { currentTime: 85 });
  const animate = vi.fn(() => motion);
  for (const element of [button, phase, timer]) {
    Object.defineProperty(element, "animate", { value: animate });
  }
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    vi.unstubAllGlobals();
  });
  label.textContent = "Reading";
  await Promise.resolve();
  label.textContent = "Read 2 files";
  phase.textContent = "Thinking";
  timer.textContent = "2s";
  await Promise.resolve();
  expect(animate.mock.contexts).toEqual([button, phase]);
  expect(motion.currentTime).toBe(85);
});

it("does not dim an existing command when it finishes", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const thread = document.body.appendChild(document.createElement("div"));
  thread.setAttribute("data-preview-live", "");
  const button = thread.appendChild(document.createElement("button"));
  button.className = "chat-activity-group__summary";
  const label = button.appendChild(document.createElement("span"));
  label.className = "chat-activity-group__label chat-activity-group__label--live text-shimmer";
  const text = label.appendChild(document.createTextNode("Running ls"));
  const animate = vi.fn(() => new EventTarget());
  Object.defineProperty(button, "animate", { value: animate });
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    vi.unstubAllGlobals();
  });
  label.classList.remove("text-shimmer");
  text.data = "Ran ls";
  await Promise.resolve();
  expect(animate).not.toHaveBeenCalled();
});

it("animates the reasoning container when the reader opens it", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const thread = document.body.appendChild(document.createElement("div"));
  const group = thread.appendChild(document.createElement("div"));
  group.className = "chat-reasoning";
  const button = group.appendChild(document.createElement("button"));
  button.ariaExpanded = "false";
  button.addEventListener("click", () => {
    button.ariaExpanded = "true";
  });
  group.getBoundingClientRect = () =>
    new DOMRect(0, 0, 400, button.ariaExpanded === "true" ? 110 : 22);
  const animate = vi.fn(() => ({ cancel: vi.fn() }));
  Object.defineProperty(group, "animate", { value: animate });
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    vi.unstubAllGlobals();
  });
  button.click();
  await Promise.resolve();
  expect(animate).toHaveBeenCalledWith(
    [expect.objectContaining({ height: "22px" }), expect.objectContaining({ height: "110px" })],
    expect.anything(),
  );
});

it("keeps an inert visual snapshot of tool cards while collapsing an activity group", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const thread = document.body.appendChild(document.createElement("div"));
  const group = thread.appendChild(document.createElement("div"));
  group.className = "chat-activity-group is-open";
  const button = group.appendChild(document.createElement("button"));
  button.className = "chat-activity-group__summary";
  button.setAttribute("aria-expanded", "true");
  const body = group.appendChild(document.createElement("div"));
  body.className = "chat-activity-group__body";
  body.id = "activity-body-1";
  const card = body.appendChild(document.createElement("div"));
  card.id = "tool-card-1";
  card.textContent = "Read file.ts";
  button.addEventListener("click", () => {
    button.setAttribute("aria-expanded", "false");
    body.setAttribute("hidden", "");
    body.replaceChildren();
  });
  group.getBoundingClientRect = () =>
    new DOMRect(0, 0, 400, button.getAttribute("aria-expanded") === "true" ? 104 : 23);
  const animation = Object.assign(new EventTarget(), { cancel: vi.fn() });
  const animate = vi.fn(() => animation);
  Object.defineProperty(group, "animate", { value: animate });
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    vi.unstubAllGlobals();
  });
  button.click();
  await Promise.resolve();
  const ghost = group.querySelector<HTMLElement>("[data-collapse-ghost]");
  expect(ghost).not.toBeNull();
  expect(ghost?.textContent).toContain("Read file.ts");
  expect(ghost?.getAttribute("aria-hidden")).toBe("true");
  expect(ghost?.querySelector("[id]")).toBeNull();
  expect(animate).toHaveBeenCalledWith(
    [expect.objectContaining({ height: "104px" }), expect.objectContaining({ height: "23px" })],
    expect.anything(),
  );
  animation.dispatchEvent(new Event("finish"));
  expect(group.querySelector("[data-collapse-ghost]")).toBeNull();
});

it.each([false, true])(
  "applies disclosure geometry before paint (reduced motion: %s)",
  async (matches) => {
    vi.stubGlobal("matchMedia", () => ({ matches }));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const thread = document.body.appendChild(document.createElement("div"));
    const group = thread.appendChild(document.createElement("div"));
    const button = group.appendChild(document.createElement("button"));
    button.className = "chat-activity-group__summary";
    button.ariaExpanded = "false";
    button.addEventListener("click", () => {
      button.ariaExpanded = String(button.ariaExpanded !== "true");
    });
    group.getBoundingClientRect = () =>
      new DOMRect(0, 0, 400, button.ariaExpanded === "true" ? 96 : 21);
    const animate = vi.fn(() => ({ cancel: vi.fn() }));
    Object.defineProperty(group, "animate", { value: animate });
    const release = observeTurnMotion(thread);
    onTestFinished(() => {
      release();
      thread.remove();
    });
    for (const [from, to] of [
      [21, 96],
      [96, 21],
    ]) {
      button.click();
      await Promise.resolve();
      if (matches) {
        expect(animate).not.toHaveBeenCalled();
      } else {
        expect(animate).toHaveBeenLastCalledWith(
          [
            expect.objectContaining({ height: from + "px" }),
            expect.objectContaining({ height: to + "px" }),
          ],
          expect.anything(),
        );
      }
    }
  },
);

it("shades each append before paint even when a previous fade has a pending frame", async () => {
  const highlights = new Map<string, Set<StaticRange>>();
  const request = vi.fn(() => 1);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("CSS", { highlights });
  vi.stubGlobal("Highlight", Set);
  vi.stubGlobal("requestAnimationFrame", request);
  const thread = document.body.appendChild(document.createElement("div"));
  thread.setAttribute("data-preview-live", "");
  thread.className = "chat-bubble streaming";
  const content = thread.appendChild(document.createElement("div"));
  content.className = "chat-text";
  const text = content
    .appendChild(document.createElement("p"))
    .appendChild(document.createTextNode("A"));
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    vi.unstubAllGlobals();
  });
  const shaded = () =>
    [...highlights.values()].flatMap((layer) =>
      [...layer].map((range) => text.data.slice(range.startOffset, range.endOffset)),
    );
  text.appendData(" second");
  await Promise.resolve();
  expect(shaded()).toEqual(["second"]);
  text.appendData(" chunk");
  await Promise.resolve();
  expect(shaded()).toEqual(["second", "chunk"]);
  expect(request).toHaveBeenCalledOnce();
});

it("fades formatted appends together without a second fade on code or tables", async () => {
  const highlights = new Map<string, Set<StaticRange>>();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("CSS", { highlights });
  vi.stubGlobal("Highlight", Set);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  const thread = document.body.appendChild(document.createElement("div"));
  thread.setAttribute("data-preview-live", "");
  thread.className = "chat-bubble streaming";
  const content = thread.appendChild(document.createElement("div"));
  content.className = "chat-text";
  const rows = (
    [
      ["h2", "span"],
      ["li", "em"],
      ["p", "strong"],
      ["p", "code"],
      ["table", "p"],
    ] as const
  ).map(([tag, child]) => {
    const row = content.appendChild(document.createElement(tag));
    const host = row.appendChild(document.createElement(child));
    return host.appendChild(document.createTextNode("Before"));
  });
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    vi.unstubAllGlobals();
  });
  for (const row of rows) {
    row.appendData("more".repeat(40));
  }
  await Promise.resolve();
  const ranges = [...highlights.values()].flatMap((layer) => Array.from(layer));
  expect(ranges.map((range) => range.startContainer)).toEqual(rows.slice(0, 3));
  expect(ranges.every((range) => range.startOffset === 6 && range.endOffset === 166)).toBe(true);
});

it("shows the latest tool label immediately without stacking fades during a burst", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const thread = document.body.appendChild(document.createElement("div"));
  thread.setAttribute("data-preview-live", "");
  const label = thread.appendChild(document.createElement("span"));
  label.className = "chat-activity-group__label";
  const text = label.appendChild(document.createTextNode("Reading"));
  const motion = new EventTarget();
  const animate = vi.fn(() => motion);
  Object.defineProperty(label, "animate", { value: animate });
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    vi.unstubAllGlobals();
  });
  text.data = "Read 2 files";
  await Promise.resolve();
  Object.assign(motion, { currentTime: 90 });
  text.data = "Read 3 files";
  await Promise.resolve();
  expect(thread.textContent).toBe("Read 3 files");
  expect(animate).toHaveBeenCalledOnce();
  expect(motion).toHaveProperty("currentTime", 0);
  motion.dispatchEvent(new Event("finish"));
  text.data = "Checking results";
  await Promise.resolve();
  expect(animate).toHaveBeenCalledTimes(2);
});

it("fades the tool icon and label together when a new label node replaces the last", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const thread = document.body.appendChild(document.createElement("div"));
  thread.setAttribute("data-preview-live", "");
  const row = thread.appendChild(document.createElement("button"));
  row.className = "chat-activity-group__summary";
  const content = row.appendChild(document.createElement("span"));
  content.className = "chat-tool-disclosure__content";
  content.textContent = "Reading";
  const animate = vi.fn(() => new EventTarget());
  Object.defineProperty(row, "animate", { value: animate });
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    vi.unstubAllGlobals();
  });
  const label = document.createElement("span");
  label.className = "chat-activity-group__label";
  label.textContent = "Searching";
  content.replaceChildren(label);
  await Promise.resolve();
  expect(animate).toHaveBeenCalledOnce();
  expect(row.textContent).toBe("Searching");
});

it("continues the current fade on save and reveals the stream again when it advances", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const thread = document.body.appendChild(document.createElement("div"));
  thread.setAttribute("data-preview-live", "");
  const body = thread.appendChild(document.createElement("div"));
  body.className = "chat-agent-run-body";
  body.setAttribute("data-chat-streaming", "true");
  const clock = vi.spyOn(performance, "now").mockReturnValue(10);
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    clock.mockRestore();
    vi.unstubAllGlobals();
  });
  const bubble = (streaming: boolean) => {
    const item = document.createElement("div");
    item.className = streaming ? "chat-bubble streaming" : "chat-bubble";
    const prose = item.appendChild(document.createElement("div"));
    prose.className = "chat-text";
    prose.textContent = "Checking";
    const animate = vi.fn();
    Object.defineProperty(prose, "animate", { value: animate });
    body.append(item);
    return { item, prose, animate };
  };
  const live = bubble(true);
  await Promise.resolve();
  clock.mockReturnValue(75);
  const saved = bubble(false);
  await Promise.resolve();
  expect(saved.animate).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ delay: -65 }),
  );
  expect(live.item.hasAttribute("data-preview-superseded")).toBe(true);
  live.prose.textContent = "Another check";
  await Promise.resolve();
  expect(live.item.hasAttribute("data-preview-superseded")).toBe(false);
});

it("fades commentary mounted with its group without replaying a saved message", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const thread = document.body.appendChild(document.createElement("div"));
  thread.setAttribute("data-preview-live", "");
  const clock = vi.spyOn(performance, "now").mockReturnValue(10);
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    clock.mockRestore();
    vi.unstubAllGlobals();
  });
  const mount = async (id: string) => {
    const body = document.createElement("div");
    body.className = "chat-agent-run-body";
    body.setAttribute("data-chat-streaming", "true");
    const bubble = body.appendChild(document.createElement("div"));
    bubble.className = "chat-bubble";
    bubble.dataset.messageId = id;
    const prose = bubble.appendChild(document.createElement("div"));
    prose.className = "chat-text";
    prose.textContent = "Checking";
    const animate = vi.fn();
    Object.defineProperty(prose, "animate", { value: animate });
    thread.replaceChildren(body);
    await Promise.resolve();
    return animate;
  };
  expect(await mount("first")).toHaveBeenCalledOnce();
  clock.mockReturnValue(400);
  expect(await mount("first")).not.toHaveBeenCalled();
  expect(await mount("second")).toHaveBeenCalledOnce();
});

it("moves the active animation to the saved paragraph instead of restarting it", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  class Effect {
    constructor(public target: Element) {}
  }
  vi.stubGlobal("KeyframeEffect", Effect);
  const thread = document.body.appendChild(document.createElement("div"));
  thread.setAttribute("data-preview-live", "");
  const body = thread.appendChild(document.createElement("div"));
  body.className = "chat-agent-run-body";
  body.setAttribute("data-chat-streaming", "true");
  const release = observeTurnMotion(thread);
  onTestFinished(() => {
    release();
    thread.remove();
    vi.unstubAllGlobals();
  });
  const live = document.createElement("div");
  live.className = "chat-bubble streaming";
  const prose = live.appendChild(document.createElement("div"));
  prose.className = "chat-text";
  const paragraph = prose.appendChild(document.createElement("p"));
  paragraph.textContent = "Reading";
  const animation = { effect: new Effect(paragraph), playState: "running" };
  const animate = vi.fn(() => animation);
  Object.defineProperty(paragraph, "animate", { value: animate });
  body.append(live);
  await Promise.resolve();
  const saved = document.createElement("div");
  saved.className = "chat-bubble";
  const replacement = saved.appendChild(document.createElement("div"));
  replacement.className = "chat-text";
  replacement.textContent = paragraph.textContent;
  Object.defineProperty(replacement, "animate", { value: animate });
  live.replaceWith(saved);
  await Promise.resolve();
  expect(animation.effect.target).toBe(replacement);
  expect(animate).toHaveBeenCalledOnce();
});

it.each([90, 600])(
  "keeps a completed progress item's original fade when saved after %i ms",
  async (elapsed) => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("CSS", { supports: () => true });
    const thread = document.body.appendChild(document.createElement("div"));
    thread.setAttribute("data-preview-live", "");
    const body = thread.appendChild(document.createElement("div"));
    body.setAttribute("data-chat-streaming", "true");
    body.className = "chat-agent-run-body";
    const clock = vi.spyOn(performance, "now").mockReturnValue(10);
    const release = observeTurnMotion(thread);
    onTestFinished(() => {
      release();
      thread.remove();
      clock.mockRestore();
      vi.unstubAllGlobals();
    });
    const show = async (messageId: string, progressId: string) => {
      const bubble = document.createElement("div");
      bubble.className = "chat-bubble";
      bubble.dataset.messageId = messageId;
      bubble.dataset.progressId = progressId;
      const prose = bubble.appendChild(document.createElement("div"));
      prose.className = "chat-text";
      prose.textContent = "Checking the logs.";
      const animate = vi.fn();
      Object.defineProperty(prose, "animate", { value: animate });
      body.replaceChildren(bubble);
      await Promise.resolve();
      return animate;
    };
    const first = await show("stream-seg:session:a", "a");
    expect(first).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledWith(
      [
        expect.objectContaining({ maskSize: "100% 100%", opacity: 0 }),
        expect.objectContaining({ maskSize: "100% calc(100% + 1lh)", opacity: 1 }),
      ],
      expect.objectContaining({ duration: 210 }),
    );
    clock.mockReturnValue(10 + elapsed);
    const saved = await show("msg:id:saved:0", "a");
    if (elapsed < 210) {
      expect(saved).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ delay: -elapsed }),
      );
    } else {
      expect(saved).not.toHaveBeenCalled();
    }
    expect(await show("stream-seg:session:b", "b")).toHaveBeenCalledOnce();
  },
);
