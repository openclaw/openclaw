/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  createRichTooltip,
  dispatchMousePointer,
  hoverTrigger,
  settleTooltip,
} from "../../../components/tooltip.test-support.ts";
import { restorePropertyDescriptor } from "../../../test-helpers/property-descriptor.ts";
import {
  handleTranscriptContextMenu,
  resetThreadPresentation,
} from "./chat-thread-interactions.ts";
import { moveThreadMenuFocus } from "./chat-thread-menu.tsx";

afterEach(() => {
  resetThreadPresentation();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function openMenuAction(bubble: HTMLElement, label: string, selector = '[role="menuitem"]') {
  bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  return expectDefined(
    document.querySelector<HTMLButtonElement>(`.chat-reply-context-menu ${selector}`),
    label,
  );
}

function pressEscape(button: HTMLButtonElement) {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  button.dispatchEvent(event);
  return event;
}

function openMessageMenu(props: Parameters<typeof handleTranscriptContextMenu>[1]) {
  const bubble = document.body.appendChild(document.createElement("div"));
  bubble.className = "chat-bubble";
  Object.assign(bubble, { messageActions: { copyMarkdown: "Synthetic message" } });
  bubble.addEventListener("contextmenu", (event) => handleTranscriptContextMenu(event, props));
  const button = openMenuAction(bubble, "message action");
  expect(document.activeElement).toBe(button);
  return button;
}

it("closes the message menu on Escape after a previous hover tooltip finishes loading", async () => {
  vi.useFakeTimers();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  const { tooltip, trigger } = createRichTooltip("Stop Escape", "Stop");
  document.body.append(tooltip);
  await settleTooltip(tooltip);
  hoverTrigger(trigger);
  vi.advanceTimersByTime(150);
  dispatchMousePointer(trigger, "pointerleave");

  const button = openMessageMenu({ paneId: "hover-escape-menu" });
  await settleTooltip(tooltip);
  for (const callback of frames.splice(0)) {
    callback(0);
  }
  pressEscape(button);
  expect(button.isConnected).toBe(false);
});

it("lets Escape close the message menu before the first animation frame", () => {
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const onFocusComposer = vi.fn();
  const button = openMessageMenu({ paneId: "escape-menu", onFocusComposer });
  const escape = pressEscape(button);
  expect(escape.defaultPrevented).toBe(true);
  expect(button.isConnected).toBe(false);
  expect(onFocusComposer).toHaveBeenCalledOnce();
});

function mountMenuKeyboardFixture(options: { runWorking?: boolean } = {}) {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
  const group = document.body.appendChild(document.createElement("div"));
  group.className = "chat-group user";
  const bubble = group.appendChild(document.createElement("div"));
  bubble.className = "chat-bubble";
  bubble.dataset.entryId = "entry-1";
  bubble.dataset.messageId = "message-1";
  Object.assign(bubble, {
    messageActions: { replyTarget: { messageId: "message-1", text: "hello" } },
  });
  const props = {
    paneId: "menu-keyboard",
    onSetReply: vi.fn(),
    onRewindMessage: vi.fn(() => true),
    onForkMessage: vi.fn(),
    ...(options.runWorking ? { runWorking: true } : {}),
  };
  bubble.addEventListener("contextmenu", (event) => handleTranscriptContextMenu(event, props));
  bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  const items = [
    ...document.querySelectorAll<HTMLButtonElement>(
      '.chat-reply-context-menu button[role="menuitem"]',
    ),
  ];
  return { bubble, items, props };
}

function press(key: string) {
  document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

it("moves menu focus with Arrow keys, Home, and End with wrapping", () => {
  const { items } = mountMenuKeyboardFixture();

  expect(items.map((button) => button.textContent?.trim())).toEqual([
    "Reply",
    "Rewind to here",
    "Fork from here",
  ]);
  expect(document.activeElement).toBe(items[0]);

  press("ArrowDown");
  expect(document.activeElement).toBe(items[1]);
  press("ArrowDown");
  expect(document.activeElement).toBe(items[2]);
  press("ArrowDown");
  expect(document.activeElement).toBe(items[0]);
  press("ArrowUp");
  expect(document.activeElement).toBe(items[2]);
  press("Home");
  expect(document.activeElement).toBe(items[0]);
  press("End");
  expect(document.activeElement).toBe(items[2]);
});

it("skips disabled menu items and wraps around them", () => {
  const menu = document.body.appendChild(document.createElement("div"));
  menu.setAttribute("role", "menu");
  const buttons = ["Reply", "Rewind", "Fork"].map((label, index) => {
    const button = menu.appendChild(document.createElement("button"));
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.textContent = label;
    button.disabled = index === 1;
    return button;
  });
  const [reply, , fork] = buttons.map((button) => expectDefined(button, "menu item"));

  reply.focus();
  expect(moveThreadMenuFocus(menu, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(fork);
  expect(moveThreadMenuFocus(menu, "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(reply);
  expect(moveThreadMenuFocus(menu, "Escape")).toBe(false);
});

it("dismisses the menu on Tab", () => {
  mountMenuKeyboardFixture();

  expect(document.querySelector(".chat-reply-context-menu")).not.toBeNull();
  press("Tab");
  expect(document.querySelector(".chat-reply-context-menu")).toBeNull();
});

it("keeps failed context-copy feedback visible and retries before dismissing the menu", async () => {
  const writeText = vi
    .fn()
    .mockRejectedValueOnce(new Error("Clipboard denied"))
    .mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const fallbackDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");
  Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
  onTestFinished(() => {
    restorePropertyDescriptor(document, "execCommand", fallbackDescriptor);
  });
  const group = document.body.appendChild(document.createElement("div"));
  group.className = "chat-group assistant";
  const bubble = group.appendChild(document.createElement("div"));
  bubble.className = "chat-bubble";
  Object.assign(bubble, { messageActions: { copyMarkdown: "Synthetic commentary" } });
  bubble.addEventListener("contextmenu", (event) =>
    handleTranscriptContextMenu(event, { paneId: "copy-feedback" }),
  );

  const button = openMenuAction(bubble, "context copy action", "button");
  expect(button.textContent?.trim()).toBe("Copy as markdown");
  button.click();
  await vi.waitFor(() => expect(button.textContent?.trim()).toBe("Couldn’t copy. Try again."));
  expect(button.isConnected).toBe(true);
  button.click();
  await vi.waitFor(() => expect(button.isConnected).toBe(false));
  expect(writeText).toHaveBeenNthCalledWith(1, "Synthetic commentary");
  expect(writeText).toHaveBeenNthCalledWith(2, "Synthetic commentary");
});

it.each([
  {
    scenario: "expanded after open",
    open: [0, 1],
    click: [0, 22],
    expected: "Hello brave new world!",
  },
  { scenario: "shrunk after open", open: [0, 22], click: [6, 11], expected: "brave" },
  { scenario: "cleared by the tap", open: [0, 5], click: null, expected: "Hello" },
])(
  "copy selection reads the live selection at click time when $scenario",
  async ({ open, click, expected }) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const bubble = document.body.appendChild(document.createElement("div"));
    bubble.className = "chat-bubble";
    const text = bubble.appendChild(document.createTextNode("Hello brave new world!"));
    bubble.addEventListener("contextmenu", (event) =>
      handleTranscriptContextMenu(event, { paneId: "live-selection-copy" }),
    );
    const selection = expectDefined(window.getSelection(), "selection");
    const select = (start: number, end: number) => {
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, end);
      selection.removeAllRanges();
      selection.addRange(range);
    };
    select(open[0]!, open[1]!);
    const button = openMenuAction(bubble, "copy selection action");
    expect(button.textContent?.trim()).toBe("Copy");
    if (click) {
      select(click[0]!, click[1]!);
    } else {
      selection.removeAllRanges();
    }
    button.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(expected));
  },
);

it("keeps native animation frames working after menu mocks are restored", async () => {
  let delivered = false;
  const frame = requestAnimationFrame(() => {
    delivered = true;
  });
  onTestFinished(() => cancelAnimationFrame(frame));
  await vi.waitFor(() => expect(delivered).toBe(true));
});
