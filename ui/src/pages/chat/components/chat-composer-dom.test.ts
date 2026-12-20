import { afterEach, expect, it, vi } from "vitest";
import { registerComposerEditor } from "../../../lib/composer-input.ts";
import {
  adjustTextareaHeight,
  disconnectTextareaOverflowObserver,
  handleTextareaOverflowInteraction,
  observeTextareaOverflow,
  scheduleTextareaHeightAdjustment,
} from "./chat-composer-dom.ts";
import { subscribeTranscriptScroll } from "./chat-transcript-scroll-events.ts";

afterEach(() => vi.restoreAllMocks());

it("returns a programmatically measured capped draft to native content sizing on input", () => {
  vi.spyOn(CSS, "supports").mockReturnValue(true);
  const combobox = document.createElement("div");
  combobox.className = "agent-chat__composer-combobox";
  const textarea = document.createElement("textarea");
  combobox.append(textarea);
  textarea.style.cssText = "max-height:156px;min-height:36px;line-height:24px;border:0";
  textarea.value = "A long draft\n".repeat(3000);
  Object.defineProperties(textarea, {
    scrollHeight: { value: 72_000 },
    clientHeight: { value: 156 },
  });
  observeTextareaOverflow(textarea);
  try {
    adjustTextareaHeight(textarea);
    expect(textarea.style.height).toBe("156px");
    textarea.value += "Still growing";
    adjustTextareaHeight(textarea, { nativeInput: true });
    expect(textarea.style.height).toBe("");
  } finally {
    disconnectTextareaOverflowObserver(textarea);
  }
});

it.each([156, 288])("does not measure a growing draft already capped at %ipx", (cap) => {
  const textarea = document.createElement("textarea");
  textarea.style.cssText = `max-height:${cap}px;min-height:36px;line-height:24px;padding:6px;box-sizing:border-box;border:0`;
  textarea.value = "A long draft\n".repeat(3000);
  let draftHeight = 72_000;
  const scrollHeight = vi.fn(() => draftHeight);
  Object.defineProperties(textarea, {
    scrollHeight: { get: scrollHeight },
    clientHeight: { get: () => Math.min(draftHeight, cap) },
    offsetHeight: { get: () => Math.min(draftHeight, cap) },
  });
  observeTextareaOverflow(textarea);
  try {
    adjustTextareaHeight(textarea);
    expect(textarea.style.height).toBe(`${cap}px`);
    expect(textarea.style.overflowY).toBe("auto");
    scrollHeight.mockClear();

    textarea.value += "Still growing";
    handleTextareaOverflowInteraction({ type: "input", currentTarget: textarea } as Event & {
      currentTarget: HTMLTextAreaElement;
    });
    adjustTextareaHeight(textarea, { nativeInput: true });

    expect(scrollHeight).not.toHaveBeenCalled();
    expect(textarea.style.height).toBe(`${cap}px`);
    expect(textarea.hasAttribute("data-scroll-fade-bottom")).toBe(false);

    draftHeight = 36;
    textarea.value = "Short again";
    adjustTextareaHeight(textarea, { nativeInput: true });
    expect(scrollHeight).toHaveBeenCalled();
    expect(textarea.style.height).toBe("36px");
    expect(textarea.style.overflowY).toBe("hidden");
  } finally {
    disconnectTextareaOverflowObserver(textarea);
  }
});

it("remeasures a capped draft after replacement or a scheduled layout change", async () => {
  const textarea = document.createElement("textarea");
  textarea.style.cssText = "max-height:156px;min-height:36px;line-height:24px;padding:6px;border:0";
  textarea.value = "A long draft\n".repeat(3000);
  let draftHeight = 72_000;
  const scrollHeight = vi.fn(() => draftHeight);
  Object.defineProperties(textarea, {
    scrollHeight: { get: scrollHeight },
    clientHeight: { get: () => Math.min(draftHeight, 156) },
  });
  document.body.append(textarea);
  observeTextareaOverflow(textarea);
  try {
    adjustTextareaHeight(textarea);
    draftHeight = 36;
    textarea.value = "\u200b".repeat(textarea.value.length);
    adjustTextareaHeight(textarea, { nativeInput: true });
    expect(textarea.style.height).toBe("36px");

    draftHeight = 72_000;
    textarea.value = "Long again\n".repeat(3000);
    adjustTextareaHeight(textarea);
    scrollHeight.mockClear();
    textarea.style.maxHeight = "288px";
    scheduleTextareaHeightAdjustment(textarea);
    await Promise.resolve();
    expect(scrollHeight).toHaveBeenCalled();
    expect(textarea.style.height).toBe("288px");
  } finally {
    disconnectTextareaOverflowObserver(textarea);
    textarea.remove();
  }
});

it("waits for delivered geometry instead of measuring a mounted field", async () => {
  const textarea = document.createElement("textarea");
  document.body.append(textarea);
  const clientHeight = vi.fn(() => 36);
  Object.defineProperty(textarea, "clientHeight", { get: clientHeight });
  const rect = vi.spyOn(textarea, "getBoundingClientRect");
  observeTextareaOverflow(textarea);
  try {
    expect(clientHeight).not.toHaveBeenCalled();
    expect(rect).not.toHaveBeenCalled();
    await new Promise(requestAnimationFrame);
    expect(clientHeight).not.toHaveBeenCalled();
    expect(rect).not.toHaveBeenCalled();
  } finally {
    disconnectTextareaOverflowObserver(textarea);
    textarea.remove();
  }
});

it.each([
  { borderBoxSize: [], richEditor: false },
  { borderBoxSize: [{ inlineSize: 320, blockSize: 36 }], richEditor: false },
  { borderBoxSize: [{ inlineSize: 320, blockSize: 36 }], richEditor: true },
])(
  "uses the delivered field width instead of measuring in the resize callback (%j)",
  async ({ borderBoxSize, richEditor }) => {
    let deliver: ResizeObserverCallback | undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          deliver ??= callback;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    const editor = document.createElement("div");
    const requestSync = vi.fn();
    const stopEditor = richEditor
      ? registerComposerEditor(textarea, {
          element: editor,
          focusElement: editor,
          scrollElement: editor,
          coordsAtPos: () => null,
          isAtomicRange: () => false,
          sync: vi.fn(),
          requestSync,
          focus: vi.fn(),
          select: vi.fn(),
          replace: vi.fn(),
          replaceAll: vi.fn(),
          undo: vi.fn(),
        })
      : undefined;
    const thread = document.createElement("div");
    const onLayout = vi.fn();
    const unsubscribe = subscribeTranscriptScroll(thread, onLayout);
    observeTextareaOverflow(textarea, () => thread);
    try {
      await new Promise(requestAnimationFrame);
      const rect = vi.spyOn(textarea, "getBoundingClientRect");
      const entry = { target: richEditor ? editor : textarea, borderBoxSize };
      deliver?.([entry as unknown as ResizeObserverEntry], {} as ResizeObserver);
      expect(rect).not.toHaveBeenCalled();
      const frame = vi.spyOn(window, "requestAnimationFrame");
      if (borderBoxSize.length) {
        Object.defineProperties(editor, {
          clientHeight: { value: 60 },
          scrollHeight: { value: 84 },
        });
        onLayout.mockClear();
        entry.borderBoxSize = [{ inlineSize: 180, blockSize: 60 }];
        deliver?.([entry as unknown as ResizeObserverEntry], {} as ResizeObserver);
        if (richEditor) {
          expect(frame).not.toHaveBeenCalled();
          expect(requestSync).not.toHaveBeenCalled();
          expect(editor.hasAttribute("data-composer-overflow")).toBe(true);
          expect(textarea.hasAttribute("data-composer-overflow")).toBe(true);
          expect(onLayout).toHaveBeenCalledWith({ type: "composer-layout", changed: true });
        } else {
          expect(frame).toHaveBeenCalledOnce();
          const cancelFrame = vi.spyOn(window, "cancelAnimationFrame");
          disconnectTextareaOverflowObserver(textarea);
          expect(cancelFrame).toHaveBeenCalledWith(frame.mock.results[0]?.value);
        }
      }
    } finally {
      disconnectTextareaOverflowObserver(textarea);
      unsubscribe();
      stopEditor?.();
      textarea.remove();
      vi.unstubAllGlobals();
    }
  },
);
