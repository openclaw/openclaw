import {
  type Component,
  CURSOR_MARKER,
  stripTerminalSequences,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { getSlashCommands } from "../commands.js";
import { editorTheme, withScreenReaderTheme } from "../theme/theme.js";
import { createTuiAutocompleteProvider } from "../tui-autocomplete.js";
import { createTuiReferences } from "../tui-references.js";
import { ComposerLayout } from "./composer-layout.js";
import { CustomEditor } from "./custom-editor.js";

function setup(history: string[], terminalRows = 24, attachment = "", screenReader = false) {
  const terminal = { rows: terminalRows };
  const editor = new CustomEditor(
    { requestRender: vi.fn(), terminal } as unknown as TUI,
    editorTheme,
    screenReader,
  );
  editor.focused = true;
  editor.setAutocompleteProvider(
    createTuiAutocompleteProvider(getSlashCommands(), "/nonexistent-tui-fixture"),
  );
  const attachments = new Text(attachment, 0, 0);
  const background: Component = { render: () => history, invalidate: () => {} };
  const layout = new ComposerLayout({
    composerStart: attachments,
    suggestionRowsAbove: () => editor.renderedInlineSuggestionRows(),
    terminalRows: () => terminal.rows,
  });
  for (const component of [background, attachments, editor]) {
    layout.addChild(component);
  }
  const type = (text: string) => {
    for (const character of text) {
      editor.handleInput(character);
    }
  };
  const open = async (text: string) => {
    type(text);
    await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
  };
  const cursorRow = () => layout.render(80).findIndex((row) => row.includes(CURSOR_MARKER));
  const row = (text: string) => layout.render(80).findIndex((line) => line.includes(text));
  return { editor, layout, type, open, cursorRow, row };
}

const messages = (count: number) => Array.from({ length: count }, (_, index) => `message ${index}`);

describe("ComposerLayout", () => {
  it("inserts references without sending, shifting the input, or putting styles in history", async () => {
    const { editor, open, cursorRow, row } = setup(messages(20));
    const refs = createTuiReferences(
      [{ name: "status" }],
      [{ name: "review", source: "skill", skillReferenceable: true, description: "Check a patch" }],
      [{ id: "writer" }],
    );
    editor.references = refs;
    editor.setAutocompleteProvider(
      createTuiAutocompleteProvider([], "/nonexistent-tui-fixture", undefined, {
        references: refs,
      }),
    );
    const send = vi.fn();
    editor.onSubmit = send;
    const position = cursorRow();
    await open("ask @wri");
    expect(row("@writer")).toBeGreaterThanOrEqual(0);
    expect(row("@writer")).toBeLessThan(position);
    expect(cursorRow()).toBe(position);
    editor.handleInput("\t");
    await open("to $rev");
    editor.handleInput("\r");
    expect(send).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("ask @writer to $review ");
    editor.handleInput("\u001b[D");
    editor.handleInput("\u001b[D");
    const rendered = editor.render(13);
    expect(rendered.join("").split(CURSOR_MARKER)).toHaveLength(2);
    expect(
      rendered
        .slice(1, -1)
        .map((line) => stripTerminalSequences(line).trim())
        .join(" "),
    ).toBe("ask @writer to $review");
    editor.handleInput("\r");
    expect(send).toHaveBeenCalledWith("ask @writer to $review ");
  });

  it("draws emoji suggestions over the rows above an input that stays put", async () => {
    const { editor, layout, type, open, cursorRow, row } = setup(messages(20));
    type("ship :h");
    const closed = layout.render(80);
    const inputRow = cursorRow();

    await open("e");
    expect(layout.render(80)).toHaveLength(closed.length);
    expect(cursorRow()).toBe(inputRow);
    expect(row("→ ")).toBe(inputRow - 7);
    expect(row("(1/")).toBe(inputRow - 2);

    editor.handleInput("\u001b[B");
    expect(row("→ ")).toBe(inputRow - 6);

    editor.handleInput("\u001b");
    expect(cursorRow()).toBe(inputRow);
    expect(row("message 19")).toBe(19);
    expect(layout.render(80)).toHaveLength(closed.length);
  });

  it("keeps multiline drafts and pending attachments visible below the suggestions", async () => {
    const { editor, open, cursorRow, row } = setup(messages(20), 24, "[Image #1: a.png]");
    editor.setText("first line\n");
    await open(":he");

    expect(row("(1/")).toBe(19);
    expect(row("[Image #1: a.png]")).toBe(20);
    expect(row("first line")).toBe(22);
    expect(cursorRow()).toBe(23);
  });

  it("scrolls a cropped list to the selection when few rows are above the input", async () => {
    const { editor, layout, open, row } = setup(messages(3));
    await open(":he");
    expect(layout.render(80)).toHaveLength(6);
    expect(row("→ ")).toBe(0);
    for (let index = 0; index < 4; index += 1) {
      editor.handleInput("\u001b[B");
      expect(row("→ ")).toBeGreaterThanOrEqual(0);
      expect(row("→ ")).toBeLessThan(3);
    }
  });

  it("keeps the screen reader cursor visible when the selected emoji moves past the cropped window", async () => {
    await withScreenReaderTheme(async () => {
      const { editor, layout, open } = setup(messages(3), 24, "", true);
      await open(":he");
      layout.render(80);
      for (let i = 0; i < 4; i++) {
        editor.handleInput("\u001b[B");
        const rows = layout.render(80);
        const focused = rows.findIndex((line) => line.includes(CURSOR_MARKER));
        expect(focused).toBeGreaterThanOrEqual(0);
        expect(focused).toBeLessThan(3);
      }
    });
  });

  it("stays inside a short viewport and falls back below when no row is free", async () => {
    const short = setup(messages(20), 5);
    await short.open(":he");
    expect(short.row("→ ")).toBe(18);
    expect(short.row("message 17")).toBe(17);

    const full = setup([], 24);
    await full.open(":he");
    expect(full.row("→ ")).toBe(full.cursorRow() + 2);
  });

  it("leaves slash suggestions below the input", async () => {
    const { open, cursorRow, row } = setup(messages(20));
    await open("/s");
    expect(row("→ ")).toBe(cursorRow() + 2);
  });

  it("hides a Kitty image only while suggestions cover part of it", async () => {
    const image = "\u001b_Ga=T,i=7,c=10,r=5;AAAA\u001b\\";
    const { editor, open, row } = setup([...messages(10), image, "", "", "", "", "footer"]);
    expect(row(image)).toBe(10);
    await open(":he");
    expect(row(image)).toBe(-1);
    expect(row("message 9")).toBe(9);
    editor.handleInput("\u001b");
    expect(row(image)).toBe(10);

    const clear = setup([image, "", "", "", "", ...messages(6)]);
    await clear.open(":he");
    expect(clear.row(image)).toBe(0);
  });
});
