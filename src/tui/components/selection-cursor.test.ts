import {
  CURSOR_MARKER,
  visibleWidth,
  type Component,
  type SelectItem,
} from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { filterableSelectListTheme } from "../theme/theme.js";
import { buildSessionChoices } from "../tui-session-picker.js";
import { FilterableSelectList } from "./filterable-select-list.js";
import { select } from "./render.test-support.js";
import { SelectionCursor } from "./selection-cursor.js";
import { createSearchableSelectList } from "./selectors.js";

const list = (lines: string[]) => {
  const inner: Component & { focused: boolean; lines: string[] } = {
    focused: false,
    lines,
    render() {
      return this.lines;
    },
    invalidate: () => undefined,
  };
  return { inner, wrapper: new SelectionCursor(inner) };
};

const strip = (lines: string[]) => lines.map((line) => line.split(CURSOR_MARKER).join(""));

function createPicker(
  kind: "session" | "model",
  items: SelectItem[],
  maxVisible: number,
  rows?: () => number,
) {
  const picker =
    kind === "session"
      ? new FilterableSelectList(maxVisible, filterableSelectListTheme)
      : createSearchableSelectList([], maxVisible);
  picker.screenReaderRows = rows;
  picker.setItems(items);
  return picker;
}

describe("SelectionCursor", () => {
  it("changes only the cursor, not the row text, when the selection moves", () => {
    const { inner, wrapper } = list([`search: ${CURSOR_MARKER}`, "→ one", "  two"]);
    wrapper.focused = true;
    const first = wrapper.render(40);
    expect(first).toEqual(["search: ", `  ${CURSOR_MARKER}one`, "  two"]);
    expect(inner.focused).toBe(true);
    inner.lines = [`search: ${CURSOR_MARKER}`, "  one", "→ two"];
    const second = wrapper.render(40);
    expect(strip(second)).toEqual(strip(first));
    expect(second[2]).toContain(CURSOR_MARKER);
  });

  it("keeps label text that looks like an arrow, a counter or a divider", () => {
    const { wrapper } = list(["→ step one", "  indented  detail", "───", "", "→ 1/2", "  3/4"]);
    wrapper.focused = true;
    expect(strip(wrapper.render(40))).toEqual([
      "→ step one",
      "  indented  detail",
      "───",
      "",
      "  1/2",
      "  3/4",
    ]);
  });

  it("shows the session picker without its divider or position counter", () => {
    const sessions = Array.from({ length: 12 }, (_, index) => ({ key: `agent:main:s${index}` }));
    const picker = new FilterableSelectList(9, filterableSelectListTheme);
    picker.screenReaderRows = () => 24;
    picker.setItems(buildSessionChoices(sessions));
    const wrapper = new SelectionCursor(picker);
    wrapper.focused = true;
    const rows = strip(wrapper.render(80)).map((row) => row.trimEnd());
    expect(rows.slice(1)).toEqual(Array.from({ length: 9 }, (_, index) => `  s${index}`));
  });

  it("reads actual model labels and descriptions without guessing column boundaries", () => {
    const picker = createSearchableSelectList([
      { value: "model", label: "opencode-go/glm-5.3-air", description: "GLM 5.3" },
      { value: "alias", label: "hi  there", description: "now" },
      { value: "default", label: "my-default", description: "default" },
      { value: "plain", label: "Build  staging" },
    ]);
    picker.screenReaderRows = () => 24;
    const wrapper = new SelectionCursor(picker);
    wrapper.focused = true;
    expect(strip(wrapper.render(80)).slice(2)).toEqual([
      "  opencode-go/glm-5.3-air, GLM 5.3",
      "  hi  there, now",
      "  my-default, default",
      "  Build  staging",
    ]);
  });

  it("leaves prompt text with double spaces and a bare 3/4 line alone", () => {
    const { wrapper } = list(["Pick one:  fast  or  slow", "3/4", "→ yes", "  no"]);
    wrapper.focused = true;
    expect(strip(wrapper.render(80))).toEqual([
      "Pick one:  fast  or  slow",
      "3/4",
      "  yes",
      "  no",
    ]);
  });

  it("keeps session titles literal and speaks descriptions only when present", () => {
    const items = buildSessionChoices([
      { key: "agent:main:main", lastMessagePreview: "just now · hi, this is a test" },
      { key: "agent:main:deploy", derivedTitle: "→ Build  東京" },
      { key: "agent:main:other", derivedTitle: "two  spaces", lastMessagePreview: "2d" },
    ]);
    const picker = new FilterableSelectList(9, filterableSelectListTheme);
    picker.screenReaderRows = () => 24;
    picker.setItems(items);
    const wrapper = new SelectionCursor(picker);
    wrapper.focused = true;
    const rows = wrapper.render(80);
    expect(strip(rows).slice(1)).toEqual([
      "  main, just now · hi, this is a test",
      "  → Build  東京 (deploy)",
      "  two  spaces (other), 2d",
    ]);
    expect(rows[1]).toBe(`  ${CURSOR_MARKER}main, just now · hi, this is a test`);
    wrapper.handleInput("\x1b[B");
    expect(wrapper.render(80)[2]).toBe(`  ${CURSOR_MARKER}→ Build  東京 (deploy)`);
    expect(wrapper.render(13).every((line) => visibleWidth(line) <= 13)).toBe(true);

    const normal = new FilterableSelectList(9, filterableSelectListTheme);
    normal.setItems(items);
    const normalRows = normal.render(80).join("\n");
    expect(normalRows).toContain("→ Build 東京 (deploy)");
    expect(normalRows).not.toContain("main, just now");
  });

  describe.each(["session", "model"] as const)("%s picker window", (kind) => {
    it.each([false, true])("keeps selection in the expected rows (stable=%s)", (stable) => {
      const labels = Array.from({ length: 20 }, (_, i) => `item-${String(i).padStart(2, "0")}`);
      const items = labels.map((label, i) => ({ label, value: String(i) }));
      const picker = createPicker(kind, items, 5, stable ? () => 24 : undefined);
      const expectWindow = (start: number) =>
        expect(
          picker
            .render(80)
            .join("\n")
            .match(/item-\d{2}/gu),
        ).toEqual(labels.slice(start, start + 5));
      expectWindow(0);
      for (let i = 1; i <= 6; i++) {
        picker.handleInput("\x1b[B");
        expectWindow(Math.max(0, i - (stable ? 4 : 2)));
      }
      expect(select(picker)?.value).toBe("6");
      picker.handleInput("\x1b[A");
      expectWindow(stable ? 2 : 3);
    });
  });

  it.each(["session", "model"] as const)(
    "keeps the selected %s visible as the terminal shrinks",
    (kind) => {
      let height = 4;
      const items = Array.from({ length: 12 }, (_, i) => ({
        value: String(i),
        label: `item ${i}`,
      }));
      const picker = createPicker(kind, items, 9, () => height);
      const wrapper = new SelectionCursor(picker);
      wrapper.focused = true;
      for (let i = 0; i < 10; i++) {
        if (i === 5) {
          height = 1;
        }
        const rows = wrapper.render(40);
        expect(rows.length).toBeLessThanOrEqual(height);
        expect(rows.find((row) => row.includes(CURSOR_MARKER))).toBe(`  ${CURSOR_MARKER}item ${i}`);
        wrapper.handleInput("\x1b[B");
      }
      height = 8;
      expect(wrapper.render(40)).toContain(`  ${CURSOR_MARKER}item 10`);
    },
  );

  it("tracks focus itself when the wrapped list has no focused field", () => {
    const inner: Component = { render: () => ["  one", "→ two"], invalidate: () => undefined };
    const wrapper = new SelectionCursor(inner);
    wrapper.focused = true;
    expect(wrapper.render(40)).toEqual(["  one", `  ${CURSOR_MARKER}two`]);
  });

  it("leaves output alone when unfocused or nothing is selected", () => {
    const unfocused = list(["→ a"]).wrapper;
    expect(unfocused.render(40)).toEqual(["→ a"]);
    const none = list([`Question? ${CURSOR_MARKER}`]).wrapper;
    none.focused = true;
    expect(none.render(40)).toEqual([`Question? ${CURSOR_MARKER}`]);
  });
});
