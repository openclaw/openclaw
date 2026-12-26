import { CombinedAutocompleteProvider, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSlashCommands, shouldSubmitExactArgumentCompletion } from "../commands.js";
import { editorTheme } from "../theme/theme.js";
import { createTuiAutocompleteProvider } from "../tui-autocomplete.js";
import { CustomEditor } from "./custom-editor.js";

describe("CustomEditor", () => {
  let editor: CustomEditor;
  let onSubmit: ReturnType<typeof vi.fn<(text: string) => void>>;
  let onCtrlD: ReturnType<typeof vi.fn<() => void>>;
  beforeEach(() => {
    editor = new CustomEditor({ requestRender: vi.fn() } as unknown as TUI, editorTheme);
    editor.onSubmit = onSubmit = vi.fn<(text: string) => void>();
    editor.onCtrlD = onCtrlD = vi.fn<() => void>();
  });
  afterEach(() => vi.restoreAllMocks());

  async function complete(text: string) {
    const commands = getSlashCommands();
    editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, process.cwd()));
    editor.shouldSubmitAutocomplete = (value) =>
      shouldSubmitExactArgumentCompletion(value, commands);
    for (const character of text) {
      editor.handleInput(character);
    }
    await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
    editor.handleInput("\r");
  }

  it("uses Ctrl+D to request exit only when the editor is empty", () => {
    editor.handleInput("\u0004");

    expect(onCtrlD).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("");
  });

  it("Ctrl+D deletes a complete grapheme without exiting nonempty input", () => {
    editor.setText("a👨‍👩‍👧‍👦b");
    editor.handleInput("\u001b[D");
    editor.handleInput("\u001b[D");
    editor.handleInput("\u0004");

    expect(editor.getText()).toBe("ab");
    expect(onCtrlD).not.toHaveBeenCalled();
  });

  it.each([
    ["AltGr characters", ["\u001b[64::113;7u", "\u001b[8364::101;7u"], "@€"],
    ["key release ignored", ["\u001b[214;1u", "\u001b[214;1:3u"], "Ö"],
  ] as const)("handles Kitty input: %s", (_name, keys, expected) => {
    for (const key of keys) {
      editor.handleInput(key);
    }
    expect(editor.getText()).toBe(expected);
  });

  it("submits an exact sole argument completion with one Enter", async () => {
    await complete("/think high");

    expect(onSubmit).toHaveBeenCalledWith("/think high");
    expect(editor.getText()).toBe("");
  });

  it("keeps Enter as completion acceptance when multiple arguments match", async () => {
    await complete("/fast o");

    expect(onSubmit).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("/fast on");
  });

  it("completes and submits /help with one Enter", async () => {
    await complete("/help");

    expect(onSubmit).toHaveBeenCalledWith("/help");
  });

  it("preserves multiline boundaries around an accepted command completion", async () => {
    editor.setText("\n");
    editor.handleInput("\u001b[A");
    await complete("/hel");

    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("/help\n");
  });

  it("dispatches Ctrl+V, Alt+V, bracketed paste interception, and empty Backspace hooks", () => {
    const onPasteImage = vi.fn();
    const onBracketedPaste = vi.fn((content: string) => content === "/tmp/shot.png");
    const onBackspaceEmpty = vi.fn(() => true);
    editor.onPasteImage = onPasteImage;
    editor.onBracketedPaste = onBracketedPaste;
    editor.onBackspaceEmpty = onBackspaceEmpty;

    editor.handleInput("\u0016");
    editor.handleInput("\u001bv");
    expect(onPasteImage).toHaveBeenCalledTimes(2);

    editor.handleInput("\u001b[200~/tmp/shot.png\u001b[201~");
    expect(onBracketedPaste).toHaveBeenCalledWith("/tmp/shot.png");
    expect(editor.getText()).toBe("");

    editor.handleInput("\u001b[200~normal paste\u001b[201~");
    expect(editor.getText()).toBe("normal paste");

    editor.handleInput("\u007f");
    expect(onBackspaceEmpty).not.toHaveBeenCalled();

    editor.setText("");
    editor.handleInput("\u007f");
    expect(onBackspaceEmpty).toHaveBeenCalledTimes(1);
  });

  it("recalls queued messages on Up from the first line only", () => {
    const onRecallQueued = vi.fn(() => true);
    editor.onRecallQueued = onRecallQueued;
    editor.setText("line 1\nline 2");
    editor.handleInput("\u001b[A");
    expect(onRecallQueued).not.toHaveBeenCalled();
    editor.handleInput("\u001b[A");
    expect(onRecallQueued).toHaveBeenCalledTimes(1);
  });

  it("moves up inside a wrapped draft before recalling queued messages", () => {
    const onRecallQueued = vi.fn(() => true);
    const tui = { requestRender: vi.fn(), terminal: { rows: 24 } } as unknown as TUI;
    editor = new CustomEditor(tui, editorTheme);
    editor.onRecallQueued = onRecallQueued;
    editor.setText("word ".repeat(12).trim());
    editor.render(24);
    const end = editor.getCursor().col;
    editor.handleInput("\u001b[A");
    expect(onRecallQueued).not.toHaveBeenCalled();
    expect(editor.getCursor().col).toBeLessThan(end);
    editor.handleInput("\u001b[A");
    editor.handleInput("\u001b[A");
    editor.handleInput("\u001b[A");
    expect(onRecallQueued).toHaveBeenCalled();
  });

  it("keeps input history on Up when nothing is queued", () => {
    editor.onRecallQueued = vi.fn(() => false);
    editor.addToHistory("earlier");
    editor.handleInput("\u001b[A");
    expect(editor.getText()).toBe("earlier");
  });

  it.each(["\u001b[13;5u", "\u001b[27;5;13~", "\u0018\u0013"])("sends now on %j", (keys) => {
    const onSendNow = vi.fn(() => true);
    editor.onSendNow = onSendNow;
    editor.setText("urgent");
    for (const key of keys.startsWith("\u001b") ? [keys] : keys) {
      editor.handleInput(key);
    }
    expect(onSendNow).toHaveBeenCalledOnce();
    expect(editor.getText()).toBe("urgent");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("opens a pending side answer with Ctrl+X then Ctrl+O without toggling tools or editing the draft", () => {
    const openAnswer = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    editor.onOpenSideAnswer = openAnswer;
    const toggleTools = vi.fn();
    editor.onCtrlO = toggleTools;
    editor.setText("draft");
    editor.handleInput("\x18");
    expect(editor.getText()).toBe("draft");
    expect(openAnswer).not.toHaveBeenCalled();
    editor.handleInput("\x0f");
    expect(openAnswer).toHaveBeenCalledOnce();
    expect(toggleTools).not.toHaveBeenCalled();
    editor.handleInput("\x0f");
    expect(openAnswer).toHaveBeenCalledOnce();
    expect(toggleTools).toHaveBeenCalledOnce();
    editor.handleInput("\x18");
    editor.handleInput("\x0f");
    expect(openAnswer).toHaveBeenCalledTimes(2);
    expect(toggleTools).toHaveBeenCalledTimes(2);
    expect(editor.getText()).toBe("draft");
  });

  it("opens an unread answer from autocomplete without sending or toggling tools", async () => {
    editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(getSlashCommands(), process.cwd()),
    );
    const open = vi.fn(() => true);
    const send = vi.fn(() => true);
    const toggle = vi.fn();
    editor.onOpenSideAnswer = open;
    editor.onSendNow = send;
    editor.onCtrlO = toggle;
    for (const key of "/hel") {
      editor.handleInput(key);
    }
    await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
    editor.handleInput("\x18");
    editor.handleInput("\x0f");
    expect(open).toHaveBeenCalledOnce();
    expect(toggle).not.toHaveBeenCalled();
    expect(editor.isShowingAutocomplete()).toBe(true);
    editor.handleInput("\x18");
    editor.handleInput("\x13");
    expect(send).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("/hel");
  });

  it("types the key after an unfinished Ctrl+X chord", () => {
    const onSendNow = vi.fn(() => true);
    editor.onSendNow = onSendNow;
    editor.setText("abc");
    editor.handleInput("\u0018");
    editor.handleInput("d");
    editor.handleInput("\u0013");
    expect(onSendNow).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("abcd");
  });

  it("does not read the whole draft for a printable key", () => {
    editor.onBackspaceEmpty = vi.fn(() => true);
    editor.setText("first line\nsecond line");
    const getText = vi.spyOn(editor, "getText");
    for (const key of "hello") {
      editor.handleInput(key);
    }

    expect(getText).not.toHaveBeenCalled();
    expect(editor.onBackspaceEmpty).not.toHaveBeenCalled();
  });

  it("replaces complete emoji shortcodes atomically on the closing colon", () => {
    const changes: string[] = [];
    editor.onChange = (value) => changes.push(value);
    for (const ch of "hi :heart:") {
      editor.handleInput(ch);
    }
    expect(editor.getText()).toBe("hi ❤️");
    expect(changes.at(-1)).toBe("hi ❤️");

    editor.handleInput("\u001f");
    expect(editor.getText()).toBe("hi :heart");

    editor.setText("done :+1");
    editor.handleInput("\u001b[58;2u");
    expect(editor.getText()).toBe("done 👍");

    editor.setText("mark :x");
    editor.handleInput(":");
    expect(editor.getText()).toBe("mark ❌");
  });

  it("replaces mid-line and multiline shortcodes while preserving surrounding text", () => {
    editor.setText("line 1\nhi :heart there");
    for (let index = 0; index < " there".length; index += 1) {
      editor.handleInput("\u001b[D");
    }
    editor.handleInput(":");
    expect(editor.getText()).toBe("line 1\nhi ❤️ there");
    expect(editor.getCursor()).toEqual({ line: 1, col: "hi ❤️".length });
  });

  it("opens emoji suggestions on two characters and accepts without submitting", async () => {
    editor.setAutocompleteProvider(
      createTuiAutocompleteProvider(getSlashCommands(), process.cwd()),
    );
    for (const ch of "hi :hea") {
      editor.handleInput(ch);
    }
    await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
    editor.handleInput("\r");

    expect(editor.getText()).toBe("hi ❤️");
    expect(editor.isShowingAutocomplete()).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();

    for (const ch of " :sm") {
      editor.handleInput(ch);
    }
    await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
    editor.handleInput("\u001b");
    expect(editor.isShowingAutocomplete()).toBe(false);
    expect(editor.getText()).toBe("hi ❤️ :sm");
  });

  it("keeps unknown, pasted, literal, and disabled shortcodes untouched", () => {
    for (const ch of ":notanemoji:") {
      editor.handleInput(ch);
    }
    expect(editor.getText()).toBe(":notanemoji:");

    editor.setText("");
    editor.handleInput("\u001b[200~:heart:\u001b[201~");
    expect(editor.getText()).toBe(":heart:");

    editor.setText("");
    editor.handleInput("\u001b[200~:heart");
    editor.handleInput(":");
    editor.handleInput("\u001b[201~");
    expect(editor.getText()).toBe(":heart:");

    for (const literal of [
      "`:heart`",
      "/session :heart",
      "!echo :heart",
      "\\:heart",
      "https://example.com/:heart",
    ]) {
      editor.setText(literal);
      editor.handleInput(":");
      expect(editor.getText()).toBe(`${literal}:`);
    }

    editor.emojiShortcodesEnabled = false;
    editor.setText(":heart");
    editor.handleInput(":");
    expect(editor.getText()).toBe(":heart:");
  });

  it("keeps character jump mode aligned with shortcuts and open autocomplete", async () => {
    const onEscape = vi.fn();
    const onCtrlC = vi.fn();
    editor.onEscape = onEscape;
    editor.onCtrlC = onCtrlC;

    editor.setText(":heart");
    editor.handleInput("\u001d");
    editor.handleInput(":");
    expect(editor.getText()).toBe(":heart");

    editor.handleInput("\u001d");
    editor.handleInput("\u0003");
    expect(onCtrlC).toHaveBeenCalledTimes(1);

    editor.handleInput("\u001d");
    editor.handleInput("\u001b");
    expect(onEscape).toHaveBeenCalledTimes(1);

    editor.setAutocompleteProvider(
      createTuiAutocompleteProvider(getSlashCommands(), process.cwd()),
    );
    editor.setText("");
    for (const ch of "a :heart") {
      editor.handleInput(ch);
    }
    await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
    editor.handleInput("\u001d");
    editor.handleInput(":");
    expect(editor.getText()).toBe("a :heart");
  });
});

describe("CustomEditor in screen reader mode", () => {
  const make = (screenReader: boolean) => {
    const editor = new CustomEditor(
      { requestRender: vi.fn(), terminal: { rows: 40 } } as unknown as TUI,
      editorTheme,
      screenReader,
    );
    editor.focused = true;
    editor.setText("hello");
    return editor.render(40);
  };

  it("starts the input line with a $ marker and drops border rows", () => {
    const lines = make(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.startsWith("$ hello")).toBe(true);
    expect(lines[0]).toContain("\u001b_pi:c\u0007");
  });

  it("says how many draft lines are hidden and keeps the $ marker on the first text row", () => {
    const editor = new CustomEditor(
      { requestRender: vi.fn(), terminal: { rows: 24 } } as unknown as TUI,
      editorTheme,
      true,
    );
    editor.setText(Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n"));
    const lines = editor.render(40);
    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe("3 more lines above");
    expect(lines[1]?.startsWith("$ line 3")).toBe(true);
    expect(lines.join("\n")).not.toContain("─");
  });

  it("wraps the hidden line notice to a narrow terminal and keeps the direction", () => {
    const editor = new CustomEditor(
      { requestRender: vi.fn(), terminal: { rows: 24 } } as unknown as TUI,
      editorTheme,
      true,
    );
    editor.setText(Array.from({ length: 10 }, (_, index) => `${index}`).join("\n"));
    const lines = editor.render(10);
    expect(lines.slice(0, 2)).toEqual(["more lines", "above"]);
    expect(lines.every((line) => visibleWidth(line) <= 10)).toBe(true);
  });

  it("parks the cursor on the selected suggestion while autocomplete is open", async () => {
    const { default: chalk } = await import("chalk");
    const saved = chalk.level;
    chalk.level = 0;
    try {
      const editor = new CustomEditor(
        { requestRender: vi.fn(), terminal: { rows: 40 } } as unknown as TUI,
        editorTheme,
        true,
      );
      editor.focused = true;
      editor.setAutocompleteProvider(
        new CombinedAutocompleteProvider(getSlashCommands(), process.cwd()),
      );
      for (const character of "/hel") {
        editor.handleInput(character);
      }
      await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
      const lines = editor.render(60);
      const parked = lines.filter((line) => line.includes("\u001b_pi:c\u0007"));
      expect(parked).toHaveLength(1);
      expect(parked[0]?.startsWith("    \u001b_pi:c\u0007help")).toBe(true);
      expect(lines[0]?.startsWith("$ /hel")).toBe(true);
    } finally {
      chalk.level = saved;
    }
  });

  it("keeps the bordered layout without the marker by default", () => {
    const lines = make(false);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join("")).not.toContain("$ ");
  });
});
