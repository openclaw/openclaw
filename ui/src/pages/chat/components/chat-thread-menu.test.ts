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

afterEach(() => {
  resetThreadPresentation();
  document.body.replaceChildren();
  // Unstub before uninstalling the fake clock so its frame function cannot leak.
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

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

  const bubble = document.body.appendChild(document.createElement("div"));
  bubble.className = "chat-bubble";
  Object.assign(bubble, { messageActions: { copyMarkdown: "Synthetic message" } });
  bubble.addEventListener("contextmenu", (event) =>
    handleTranscriptContextMenu(event, { paneId: "hover-escape-menu" }),
  );
  bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  const button = expectDefined(
    document.querySelector<HTMLButtonElement>('.chat-reply-context-menu [role="menuitem"]'),
    "message action",
  );
  expect(document.activeElement).toBe(button);
  // The old hover's renderer resolves after the menu has taken focus.
  await settleTooltip(tooltip);
  for (const callback of frames.splice(0)) {
    callback(0);
  }
  button.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
  expect(button.isConnected).toBe(false);
});

it("lets Escape close the message menu before the first animation frame", () => {
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const onFocusComposer = vi.fn();
  const bubble = document.body.appendChild(document.createElement("div"));
  bubble.className = "chat-bubble";
  Object.assign(bubble, { messageActions: { copyMarkdown: "Synthetic message" } });
  bubble.addEventListener("contextmenu", (event) =>
    handleTranscriptContextMenu(event, { paneId: "escape-menu", onFocusComposer }),
  );
  bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  const button = expectDefined(
    document.querySelector<HTMLButtonElement>('.chat-reply-context-menu [role="menuitem"]'),
    "message action",
  );
  expect(document.activeElement).toBe(button);
  const escape = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  button.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(true);
  expect(button.isConnected).toBe(false);
  expect(onFocusComposer).toHaveBeenCalledOnce();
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

  bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  const button = expectDefined(
    document.querySelector<HTMLButtonElement>(".chat-reply-context-menu button"),
    "context copy action",
  );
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
    bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const button = expectDefined(
      document.querySelector<HTMLButtonElement>('.chat-reply-context-menu [role="menuitem"]'),
      "copy selection action",
    );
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
