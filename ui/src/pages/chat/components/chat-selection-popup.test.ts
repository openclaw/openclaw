import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { showChatAnnotationEditor } from "./chat-annotation-editor.tsx";
import { resolveChatCommentAnchor } from "./chat-comment-anchor.ts";
import { handleChatSelectionPointerUp, removeChatSelectionPopup } from "./chat-selection-popup.tsx";

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(100, 100, 100, 20),
  });
});
afterAll(() => {
  delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
});

function selection(text: string, end?: number) {
  const thread = document.body.appendChild(document.createElement("div"));
  thread.className = "chat-thread";
  thread.innerHTML =
    '<div class="chat-bubble" data-message-id="assistant-1" data-entry-id="entry-1"><div class="chat-text"></div></div>';
  const body = thread.querySelector(".chat-text")!;
  body.textContent = text;
  if (end !== undefined) {
    selectRange(body.firstChild as Text, 0, end);
  }
  return thread;
}

function selectRange(node: Text, start: number, end: number) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selected = window.getSelection();
  selected?.removeAllRanges();
  selected?.addRange(range);
}

async function pointerUp(
  thread: HTMLElement,
  options: Partial<Parameters<typeof handleChatSelectionPointerUp>[1]> = {},
  settle = true,
) {
  handleChatSelectionPointerUp({ currentTarget: thread } as unknown as PointerEvent, {
    paneId: "pane-a",
    onAskSideChat: onAskSideChatSpy,
    onAskNewSession: onAskNewSessionSpy,
    ...options,
  });
  if (settle) {
    vi.runAllTimers();
    await vi.dynamicImportSettled();
  }
}

const popup = () => document.querySelector(".chat-selection-popup");
const dialog = () => document.querySelector("[role=dialog]");
function scrollTranscript() {
  const transcript = document.body.appendChild(document.createElement("div"));
  transcript.className = "chat-transcript";
  transcript.dispatchEvent(new Event("scroll", { bubbles: false }));
}
function key(
  input: EventTarget,
  value: string,
  options: KeyboardEventInit = {},
  timeStamp?: number,
) {
  const event = new KeyboardEvent("keydown", { key: value, bubbles: true, ...options });
  if (timeStamp !== undefined) {
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
  }
  input.dispatchEvent(event);
  return event;
}

const onAskSideChatSpy = vi.fn();
const onAskNewSessionSpy = vi.fn();

afterEach(() => {
  removeChatSelectionPopup();
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
  onAskSideChatSpy.mockReset();
  onAskNewSessionSpy.mockReset();
  vi.useRealTimers();
});

describe("chat selection popup", () => {
  beforeEach(() => vi.useFakeTimers());

  it("ignores outside, cross-message, and collapsed selections", async () => {
    const thread = selection("bubble text");
    const outside = document.createElement("p");
    outside.textContent = "outside text";
    document.body.appendChild(outside);
    selectRange(outside.firstChild as Text, 0, 7);
    await pointerUp(thread);
    expect(popup()).toBeNull();
    window.getSelection()?.removeAllRanges();
    await pointerUp(thread);
    expect(popup()).toBeNull();
    const sibling = thread.appendChild(document.createElement("div"));
    sibling.className = "chat-bubble";
    sibling.textContent = "Second message";
    selectRange(thread.querySelector(".chat-text")!.firstChild as Text, 0, 6);
    await pointerUp(thread);
    expect(popup()).not.toBeNull();
    window.getSelection()!.getRangeAt(0).setEnd(sibling.firstChild!, 6);
    document.dispatchEvent(new Event("selectionchange"));
    expect(popup()).toBeNull();
    await pointerUp(thread);
    expect(popup()).toBeNull();
  });

  it.each(["chat-bubble", "chat-spoken-response"])(
    "allows quotes from %s but reserves pins for saved messages",
    async (className) => {
      const thread = selection("Pending speech", 7);
      const bubble = thread.querySelector<HTMLElement>(".chat-bubble")!;
      bubble.className = className;
      if (className === "chat-spoken-response") {
        const label = document.createElement("div");
        label.className = "chat-spoken-response__label";
        label.textContent = "Spoken response";
        bubble.prepend(label);
      }
      delete bubble.dataset.messageId;
      delete bubble.dataset.entryId;
      const onAddToChat = vi.fn();
      const actions = { onAddToChat, onAddToHomeAgent: vi.fn() };
      await pointerUp(thread, actions);
      expect(window.getSelection()?.toString()).toBe("Pending");
      const buttons = [...popup()!.querySelectorAll("button")];
      expect(buttons.map((button) => button.textContent)).toEqual([
        "Add to Home agent",
        "Ask in side chat",
        "New session",
      ]);
      buttons[2]!.click();
      expect(onAskNewSessionSpy).toHaveBeenCalledWith({ text: "Pending", start: 0, end: 7 });

      bubble.dataset.entryId = "saved-entry";
      selectRange(thread.querySelector(".chat-text")!.firstChild as Text, 0, 7);
      await pointerUp(thread, actions);
      popup()!.querySelector<HTMLButtonElement>('[aria-label="Add to chat"]')!.click();
      expect(onAddToChat).toHaveBeenCalledWith(
        { text: "Pending", start: 0, end: 7, entryId: "saved-entry" },
        expect.anything(),
      );
      const source = onAddToChat.mock.calls[0]![0];
      expect(resolveChatCommentAnchor([bubble], source)?.range.toString()).toBe("Pending");
      const label = bubble.querySelector(".chat-spoken-response__label");
      if (label) {
        selectRange(label.firstChild as Text, 0, 6);
        await pointerUp(thread, actions);
        expect(popup()).toBeNull();
      }
    },
  );

  it("keeps only the latest pending selection popup", async () => {
    const thread = selection("replacement selection", 11);
    const firstAskSideChat = vi.fn();
    const secondAskSideChat = vi.fn();
    void pointerUp(thread, { onAskSideChat: firstAskSideChat }, false);
    void pointerUp(thread, { onAskSideChat: secondAskSideChat }, false);
    vi.advanceTimersToNextTimer();
    await vi.dynamicImportSettled();
    expect(popup()?.getAttribute("aria-label")).toBe("Selection actions");
    (document.body.querySelector(".chat-selection-popup button") as HTMLButtonElement).click();
    expect(firstAskSideChat).not.toHaveBeenCalled();
    expect(secondAskSideChat).toHaveBeenCalledWith(
      { text: "replacement", start: 0, end: 11, messageId: "assistant-1", entryId: "entry-1" },
      expect.objectContaining({ top: 100, left: 100 }),
    );
    expect(window.getSelection()?.isCollapsed).toBe(true);
    expect(popup()).toBeNull();
  });

  it("adds the current passage and its offsets after the toolbar opens", async () => {
    const thread = selection("Review the deployment checklist.", 6);
    const onAddToChat = vi.fn();
    await pointerUp(thread, { onAddToChat });
    selectRange(thread.querySelector(".chat-text")!.firstChild as Text, 0, 21);
    document.dispatchEvent(new Event("selectionchange"));
    popup()!.querySelector<HTMLButtonElement>('[aria-label="Add to chat"]')!.click();
    expect(onAddToChat.mock.lastCall?.[0]).toMatchObject({
      text: "Review the deployment",
      start: 0,
      end: 21,
    });
  });

  it("passes the selected range to Home without starting a side chat", async () => {
    const thread = selection("send to home agent", 12);
    const onAddToHomeAgent = vi.fn();
    const onAddToChat = vi.fn();
    await pointerUp(thread, { onAddToChat, onAddToHomeAgent });
    const buttons = [...popup()!.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Add to chat",
      "Add to Home agent",
      "Ask in side chat",
      "New session",
    ]);
    buttons[1]!.click();
    expect(onAddToHomeAgent).toHaveBeenCalledWith(
      { text: "send to home", start: 0, end: 12, messageId: "assistant-1", entryId: "entry-1" },
      expect.objectContaining({ top: 100, left: 100 }),
    );
    expect(onAskSideChatSpy).not.toHaveBeenCalled();
    expect(onAddToChat).not.toHaveBeenCalled();
    expect(popup()).toBeNull();
    expect(window.getSelection()?.isCollapsed).toBe(true);
  });

  it("routes New session to the new-session launcher", async () => {
    const thread = selection("route this passage", 5);
    await pointerUp(thread);
    const buttons = [...popup()!.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Ask in side chat",
      "New session",
    ]);
    buttons[1]!.click();
    expect(onAskNewSessionSpy).toHaveBeenCalledWith({
      text: "route",
      start: 0,
      end: 5,
      messageId: "assistant-1",
      entryId: "entry-1",
    });
    expect(onAskSideChatSpy).not.toHaveBeenCalled();
    expect(popup()).toBeNull();
    expect(window.getSelection()?.isCollapsed).toBe(true);
  });

  it.each(["scroll", "collapse", "whitespace"])("dismisses the toolbar on %s", async (action) => {
    const thread = selection("dismiss me later", 7);
    await pointerUp(thread);
    expect(popup()).not.toBeNull();
    if (action === "scroll") {
      scrollTranscript();
    } else {
      if (action === "whitespace") {
        selectRange(thread.querySelector(".chat-text")!.firstChild as Text, 7, 8);
      } else {
        window.getSelection()?.removeAllRanges();
      }
      document.dispatchEvent(new Event("selectionchange"));
    }
    expect(popup()).toBeNull();
  });

  it.each([
    ["pending", "pane-a", false],
    ["pending", "pane-b", true],
    ["mounted", "pane-b", true],
  ] as const)("retiring %s selection owner %s leaves popup=%s", async (phase, pane, retained) => {
    const thread = selection("Keep this selection", 4);
    void pointerUp(thread, { onAskSideChat: onAskSideChatSpy }, false);
    if (phase === "mounted") {
      vi.runAllTimers();
      await vi.dynamicImportSettled();
    }
    removeChatSelectionPopup(pane);
    vi.runAllTimers();
    await vi.dynamicImportSettled();
    expect(popup() !== null).toBe(retained);
    removeChatSelectionPopup("pane-a");
    expect(popup()).toBeNull();
  });
});

describe("chat annotation editor", () => {
  function editor(options: Partial<Parameters<typeof showChatAnnotationEditor>[0]>) {
    const callbacks = { onSave: vi.fn(), onCancel: vi.fn() };
    showChatAnnotationEditor({
      paneId: "pane-a",
      anchorRect: new DOMRect(100, 100, 100, 20),
      comment: "",
      ...callbacks,
      ...options,
    });
    return { input: document.querySelector("textarea")!, ...callbacks };
  }

  it.each([
    [{}, "keyup"],
    [{ ctrlKey: true }, "blur"],
    [{ metaKey: true }, "timeout"],
  ] as const)("ignores Safari composition Enter (%j, %s)", (modifiers, release) => {
    const { input, onSave } = editor({ comment: "日本語" });
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const end = new CompositionEvent("compositionend", { bubbles: true, data: "日本語" });
    input.dispatchEvent(end);
    for (const offset of [1, 100]) {
      if (offset === 100 && release !== "timeout") {
        input.dispatchEvent(
          release === "blur"
            ? new FocusEvent("blur")
            : new KeyboardEvent("keyup", { key: "Enter", bubbles: true }),
        );
      }
      const enter = key(
        input,
        "Enter",
        { keyCode: 13, cancelable: true, ...modifiers },
        end.timeStamp + (release === "timeout" ? offset : 1),
      );
      expect(enter.defaultPrevented).toBe(offset === 100);
      expect(onSave).toHaveBeenCalledTimes(offset === 100 ? 1 : 0);
      expect(dialog() !== null).toBe(offset !== 100);
    }
    expect(onSave).toHaveBeenCalledWith("日本語");
  });

  it.each(["legacy IME Escape", "layout scroll", "viewport resize"])(
    "preserves unsaved comments on %s",
    (action) => {
      const ime = action === "legacy IME Escape";
      const { input, onSave, onCancel } = editor({ expanded: ime });
      const text = ime ? "変換中のコメント" : "Short layout control.";
      input.value = text;
      if (ime) {
        expect(key(input, "Escape", { cancelable: true, keyCode: 229 }).defaultPrevented).toBe(
          false,
        );
      } else {
        input.dispatchEvent(new Event("input", { bubbles: true }));
        if (action === "layout scroll") {
          scrollTranscript();
        } else {
          window.dispatchEvent(new Event("resize"));
        }
        expect(document.activeElement).toBe(input);
      }
      expect(dialog()).not.toBeNull();
      expect(input.value).toBe(text);
      expect(onSave).not.toHaveBeenCalled();
      expect(onCancel).not.toHaveBeenCalled();
      if (ime) {
        key(input, "Escape");
        expect(dialog()).toBeNull();
        expect(onCancel).toHaveBeenCalledOnce();
      }
    },
  );

  it("keeps rejected saves editable and retires a stale owner", () => {
    const controller = new AbortController();
    const onSave = vi.fn(() => false);
    const { input } = editor({ readSignal: controller.signal, onSave });
    key(input, "Enter");
    expect(dialog()).not.toBeNull();
    controller.abort();
    expect(dialog()).toBeNull();
    expect(onSave).toHaveBeenCalledOnce();
  });

  it("deletes only through the explicit Delete control", () => {
    const onDelete = vi.fn();
    const { onSave } = editor({ expanded: true, onDelete });
    document.querySelector<HTMLButtonElement>(".chat-annotation-editor__delete")!.click();
    expect(onDelete).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it.each([
    ["transcript scroll", { comment: "Saved comment", expanded: true }, scrollTranscript],
    [
      "an outside interaction",
      {},
      () => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })),
    ],
    ["Escape", {}, () => key(document, "Escape")],
    ["its owner retiring the pane", {}, () => removeChatSelectionPopup("pane-a")],
  ] as const)("still dismisses an untouched editor through %s", (_name, options, dismiss) => {
    editor(options);
    dismiss();
    expect(dialog()).toBeNull();
  });
});
