/* @vitest-environment jsdom */

import { createRoot, flush } from "solid-js";
import { describe, expect, it } from "vitest";
import { TestConnection } from "./desktop-mobile-keyboard.test-support.ts";
import { createDesktopMobileKeyboard } from "./desktop-mobile-keyboard.ts";

describe("desktop mobile keyboard", () => {
  it("keeps held modifiers when refilling the active input", () => {
    const connection = new TestConnection();
    const input = document.createElement("textarea");
    const [keyboard, dispose] = createRoot(
      (disposeRoot) => [createDesktopMobileKeyboard(() => connection), disposeRoot] as const,
    );
    flush();
    keyboard.inputRef(input);
    input.addEventListener("input", (event) => keyboard.handleInput(event as InputEvent));
    try {
      keyboard.handleKeyboardEvent(
        new KeyboardEvent("keydown", { key: "Shift", code: "ShiftLeft", shiftKey: true }),
      );
      keyboard.reset(input);
      input.value += "p";
      input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: "p" }));

      expect(connection.events).toEqual([
        "keydown:ShiftLeft",
        "keyup:ShiftLeft",
        "text:p",
        "keydown:ShiftLeft",
      ]);
    } finally {
      dispose();
    }
  });

  it.each(["beforeinput", "select"])("preserves null-data paste boundaries using %s", (type) => {
    const pastes: string[] = [];
    const connection = Object.assign(new TestConnection(), {
      sendNativePaste(text: string) {
        pastes.push(text);
      },
    });
    const input = document.createElement("textarea");
    const [keyboard, dispose] = createRoot(
      (disposeRoot) => [createDesktopMobileKeyboard(() => connection), disposeRoot] as const,
    );
    flush();
    keyboard.inputRef(input);
    input.addEventListener(type, () => keyboard.rememberSelection(input));
    input.addEventListener("input", (event) => keyboard.handleInput(event as InputEvent));
    try {
      keyboard.handleKeyboardEvent(
        new KeyboardEvent("keydown", { key: "Shift", code: "ShiftLeft", shiftKey: true }),
      );
      const original = input.value;
      const oversized = "_".repeat(16 * 1024) + "x";
      input.select();
      input.dispatchEvent(new Event(type));
      input.setRangeText(oversized, 0, original.length, "end");
      input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste" }));
      expect(input.value).toBe(original);
      const boundary = "🦀".repeat(4096);
      input.value += boundary;
      input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste" }));
      expect(pastes).toEqual([oversized, boundary]);
      expect(connection.events).toEqual(["keydown:ShiftLeft"]);
    } finally {
      dispose();
    }
  });
});
