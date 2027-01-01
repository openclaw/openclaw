/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import {
  renderComposerFixture,
  resetComposerFixture,
  renderComposerInto,
} from "./chat-composer.test-support.ts";

afterEach(() => resetComposerFixture());

const getComposerTextarea = (container: HTMLElement) => container.querySelector("textarea")!;

function keyEvent(type = "keydown", options: KeyboardEventInit = {}) {
  return new KeyboardEvent(type, { key: "Enter", bubbles: true, cancelable: true, ...options });
}

function timedEnter(end: Event, offset: number, options: KeyboardEventInit): KeyboardEvent {
  return Object.defineProperty(keyEvent("keydown", options), "timeStamp", {
    value: end.timeStamp + offset,
  });
}

it.each(["keyup", "blur", "keydown"])(
  "allows an immediate deliberate Enter after %s without affecting another composer",
  (type) => {
    const first = renderComposerFixture({ draft: "日本語" });
    const second = renderComposerFixture({ draft: "another draft" });
    const textarea = getComposerTextarea(first.container);
    const end = new CompositionEvent("compositionend", { bubbles: true });
    textarea.dispatchEvent(end);
    const enter = () => timedEnter(end, 1, { cancelable: false });
    getComposerTextarea(second.container).dispatchEvent(enter());
    expect(second.props.onSend).toHaveBeenCalledOnce();
    expect(first.props.onSend).not.toHaveBeenCalled();

    textarea.dispatchEvent(
      type === "blur"
        ? new FocusEvent("blur")
        : keyEvent(type, { key: type === "keydown" ? "Meta" : "Enter", cancelable: false }),
    );
    textarea.dispatchEvent(enter());
    expect(first.props.onSend).toHaveBeenCalledOnce();
  },
);

it.each([
  { sendShortcut: "enter", modifiers: {}, confirmOffset: -1 },
  { sendShortcut: "enter", modifiers: {}, confirmOffset: 1 },
  { sendShortcut: "modifier-enter", modifiers: { ctrlKey: true }, confirmOffset: 1 },
  { sendShortcut: "modifier-enter", modifiers: { metaKey: true }, confirmOffset: 1 },
] as const)(
  "keeps a Safari composition-confirm Enter in the draft: %j",
  ({ sendShortcut, modifiers, confirmOffset }) => {
    const { container, props } = renderComposerFixture({ sendShortcut });
    const { onSend, onDraftChange } = props;
    const textarea = getComposerTextarea(container);
    textarea.style.height = "42px";
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    for (const value of ["shi", "shichang"]) {
      textarea.value = value;
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    }
    expect(textarea.style.height).toBe("42px");
    textarea.value = "日本語";
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    const end = new CompositionEvent("compositionend", { bubbles: true, data: "日本語" });
    textarea.dispatchEvent(end);
    expect(textarea.style.height).not.toBe("42px");
    renderComposerInto(container, { ...props, draft: "日本語" });

    for (const offset of [confirmOffset, 99, 100]) {
      const enter = timedEnter(end, offset, { keyCode: 13, ...modifiers });
      textarea.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(offset === 100);
      expect(onSend).toHaveBeenCalledTimes(offset === 100 ? 1 : 0);
      if (offset !== 100) {
        expect(textarea.value).toBe("日本語");
      }
    }
    expect(onDraftChange).toHaveBeenCalledWith("日本語", undefined);
  },
);

it("leaves active IME keys to the browser and recovers Enter-send after blur", () => {
  const onHistoryKeydown = vi.fn(() => true);
  const { container, props } = renderComposerFixture({ onHistoryKeydown, draft: "hello" });
  const textarea = getComposerTextarea(container);

  textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  textarea.value = "dangqian";
  for (const key of ["Enter", "ArrowUp"]) {
    const event = keyEvent("keydown", { key });
    textarea.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  }
  expect(props.onSend).not.toHaveBeenCalled();
  expect(onHistoryKeydown).not.toHaveBeenCalled();
  expect(textarea.value).toBe("dangqian");

  textarea.dispatchEvent(new FocusEvent("blur", { bubbles: true }));

  const enterEvent = keyEvent();
  textarea.dispatchEvent(enterEvent);

  expect(enterEvent.defaultPrevented).toBe(true);
  expect(props.onSend).toHaveBeenCalledOnce();
});

function composeInto(textarea: HTMLTextAreaElement, steps: string[]): CompositionEvent {
  const base = textarea.value;
  textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  for (const step of steps) {
    textarea.value = base + step;
    textarea.dispatchEvent(
      new CompositionEvent("compositionupdate", { bubbles: true, data: step }),
    );
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  }
  const data = steps.at(-1) ?? "";
  const end = new CompositionEvent("compositionend", { bubbles: true, data });
  textarea.dispatchEvent(end);
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true, data }));
  return end;
}

it.each([
  {
    browser: "Chrome",
    composingEnter: { keyCode: 229, isComposing: true },
    commitEnter: { keyCode: 13 },
  },
  { browser: "Safari", composingEnter: null, commitEnter: { keyCode: 229 } },
] as const)(
  "sends a Korean draft once, last syllable included, on the Enter that commits it in $browser",
  ({ composingEnter, commitEnter }) => {
    const { container, props } = renderComposerFixture({ draft: "" });
    const textarea = getComposerTextarea(container);
    textarea.value = "안녕하세";
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    for (const step of ["ㅇ", "요"]) {
      textarea.value = `안녕하세${step}`;
      textarea.dispatchEvent(
        new CompositionEvent("compositionupdate", { bubbles: true, data: step }),
      );
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    }
    if (composingEnter) {
      const first = keyEvent("keydown", composingEnter);
      textarea.dispatchEvent(first);
      expect(first.defaultPrevented).toBe(false);
      expect(props.onSend).not.toHaveBeenCalled();
    }
    const end = new CompositionEvent("compositionend", { bubbles: true, data: "요" });
    textarea.dispatchEvent(end);

    const commit = timedEnter(end, 1, commitEnter);
    textarea.dispatchEvent(commit);

    expect(commit.defaultPrevented).toBe(true);
    expect(props.onDraftChange).toHaveBeenLastCalledWith("안녕하세요", undefined);
    expect(props.onSend).toHaveBeenCalledOnce();
  },
);

it("sends consonant-only Korean replies like ㅇㅋ on one Enter", () => {
  const { container, props } = renderComposerFixture({ draft: "" });
  const textarea = getComposerTextarea(container);
  composeInto(textarea, ["ㅇ"]);
  const end = composeInto(textarea, ["ㅋ"]);
  textarea.dispatchEvent(keyEvent("keydown", { keyCode: 229, isComposing: true }));

  const commit = timedEnter(end, 1, { keyCode: 13 });
  textarea.dispatchEvent(commit);

  expect(commit.defaultPrevented).toBe(true);
  expect(props.onDraftChange).toHaveBeenLastCalledWith("ㅇㅋ", undefined);
  expect(props.onSend).toHaveBeenCalledOnce();
});

it.each([
  { label: "Japanese", data: "日本語" },
  { label: "Chinese", data: "中文" },
])("keeps the Enter that confirms $label conversion in the draft", ({ data }) => {
  const { container, props } = renderComposerFixture({ draft: "" });
  const textarea = getComposerTextarea(container);
  const end = composeInto(textarea, [data]);
  for (const options of [{ keyCode: 229 }, { keyCode: 13 }]) {
    const enter = timedEnter(end, 1, options);
    textarea.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
  }
  expect(props.onSend).not.toHaveBeenCalled();
  expect(textarea.value).toBe(data);
});

it.each([
  { label: "sends Korean", before: "안녕하세", data: "요", sends: true },
  { label: "sends consonant-only Korean", before: "ㅇ", data: "ㅋ", sends: true },
  { label: "keeps Japanese", before: "", data: "日本語", sends: false },
  { label: "keeps Japanese after Korean text", before: "한글 ", data: "日本語", sends: false },
])("$label when IBus commits the text after an empty compositionend", ({ before, data, sends }) => {
  const { container, props } = renderComposerFixture({ draft: "" });
  const textarea = getComposerTextarea(container);
  textarea.value = before;
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const end = composeInto(textarea, [data, ""]);
  textarea.value = before + data;
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true, data }));

  const commit = timedEnter(end, -6, { keyCode: 13 });
  textarea.dispatchEvent(commit);

  expect(commit.defaultPrevented).toBe(sends);
  expect(props.onSend).toHaveBeenCalledTimes(sends ? 1 : 0);
  expect(props.onDraftChange).toHaveBeenLastCalledWith(before + data, undefined);
});

it("keeps Shift+Enter as a line break after Korean composition", () => {
  const { container, props } = renderComposerFixture({ draft: "" });
  const textarea = getComposerTextarea(container);
  const end = composeInto(textarea, ["한", "한ㄱ", "한글"]);

  const shiftEnter = timedEnter(end, 1, { keyCode: 13, shiftKey: true });
  textarea.dispatchEvent(shiftEnter);

  expect(shiftEnter.defaultPrevented).toBe(false);
  expect(props.onSend).not.toHaveBeenCalled();
});

it("leaves Enter to the browser while a Korean syllable is still composing", () => {
  const { container, props } = renderComposerFixture({ draft: "" });
  const textarea = getComposerTextarea(container);
  textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  textarea.value = "가";
  textarea.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "가" }));

  const enter = keyEvent("keydown", { keyCode: 229, isComposing: true });
  textarea.dispatchEvent(enter);

  expect(enter.defaultPrevented).toBe(false);
  expect(props.onSend).not.toHaveBeenCalled();
});
