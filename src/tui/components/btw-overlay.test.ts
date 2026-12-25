import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { normalizeTestText } from "../../../test/helpers/normalize-text.js";
import { BtwOverlay } from "./btw-overlay.js";

const make = (copy = vi.fn(async () => true), isError = false, answer = "It is 4.") => {
  const close = vi.fn();
  const requestRender = vi.fn();
  const overlay = new BtwOverlay(
    { question: "2+2?", text: answer, isError },
    { close, copy, requestRender, rows: () => 24 },
  );
  overlay.focused = true;
  return { overlay, close, copy, requestRender };
};
const strip = (line: string) => normalizeTestText(line.split(CURSOR_MARKER).join("")).trim();
const text = (overlay: BtwOverlay) => overlay.render(60).map(strip);
const cursorRow = (overlay: BtwOverlay) =>
  strip(overlay.render(60).find((line) => line.includes(CURSOR_MARKER)) ?? "");

describe("BtwOverlay", () => {
  it("leads with 'Your btw answer:' and puts the cursor on it when opened", () => {
    const { overlay } = make();
    expect(cursorRow(overlay)).toBe("Your btw answer: It is 4.");
    expect(text(overlay).filter(Boolean)).toEqual([
      "Your btw answer: It is 4.",
      "Question: 2+2?",
      "Esc or Enter: close. c: copy answer.",
    ]);
  });

  it("reads each row of a short answer and repaints only when focus changes", async () => {
    const { overlay, requestRender } = make(undefined, false, "one\ntwo\nthree");
    expect(cursorRow(overlay)).toBe("Your btw answer: one");
    overlay.handleInput("\x1b[A");
    expect(requestRender).not.toHaveBeenCalled();
    for (const row of ["two", "three"]) {
      overlay.handleInput("\x1b[B");
      expect(cursorRow(overlay)).toBe(row);
    }
    overlay.handleInput("c");
    await vi.waitFor(() => expect(cursorRow(overlay)).toBe("Copied to clipboard."));
    overlay.handleInput("\x1b[B");
    expect(cursorRow(overlay)).toBe("three");
    requestRender.mockClear();
    overlay.handleInput("\x1b[B");
    expect(requestRender).not.toHaveBeenCalled();
    overlay.handleInput("\x1b[A");
    expect(cursorRow(overlay)).toBe("two");
  });

  it("scrolls long answers with the arrow and page keys, including after a copy", async () => {
    let height = 12;
    const answer = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    const requestRender = vi.fn();
    const overlay = new BtwOverlay(
      { question: "long?", text: answer },
      { close: vi.fn(), copy: async () => true, requestRender, rows: () => height },
    );
    overlay.focused = true;
    const first = text(overlay);
    expect(first.length).toBeLessThanOrEqual(12);
    expect(first[0]).toBe("Your btw answer: line 1");
    expect(first).toContain("Question: long?");
    overlay.handleInput("c");
    await vi.waitFor(() => expect(cursorRow(overlay)).toBe("Copied to clipboard."));
    overlay.handleInput("\x1b[B");
    expect(cursorRow(overlay)).toBe("line 2");
    overlay.handleInput("\x1b[6~");
    expect(text(overlay).some((line) => line.startsWith("Lines "))).toBe(true);
    for (let i = 0; i < 10; i++) {
      overlay.handleInput("\x1b[6~");
    }
    const last = text(overlay);
    expect(last).toContain("line 40");
    expect(last).toContain("Question: long?");
    expect(cursorRow(overlay)).toBe("line 40");
    for (const line of [39, 38, 37]) {
      overlay.handleInput("\x1b[A");
      expect(cursorRow(overlay)).toBe(`line ${line}`);
    }
    for (const line of [38, 39, 40]) {
      overlay.handleInput("\x1b[B");
      expect(cursorRow(overlay)).toBe(`line ${line}`);
    }
    height = 60;
    expect(cursorRow(overlay)).toBe("line 40");
    expect(text(overlay)[0]).toBe("Your btw answer: line 1");
    height = 10;
    expect(cursorRow(overlay)).toBe("line 40");
    overlay.handleInput("\x1b[5~");
    expect(text(overlay)).not.toContain("line 40");
    for (let i = 0; i < 40; i++) {
      overlay.handleInput("\x1b[5~");
    }
    expect(cursorRow(overlay)).toBe("Your btw answer: line 1");
    expect(requestRender).toHaveBeenCalled();
  });

  it("keeps focus on an answer row when a wider terminal unwraps the answer", () => {
    const { overlay } = make(undefined, false, "alpha bravo charlie delta echo");
    overlay.render(12);
    overlay.handleInput("\x1b[6~");
    expect(overlay.render(12)[0]).not.toContain(CURSOR_MARKER);
    expect(cursorRow(overlay)).toBe("Your btw answer: alpha bravo charlie delta echo");
  });

  it("keeps the same passage across repeated widening and narrowing", () => {
    const answer = Array.from({ length: 48 }, (_, i) => `word-${i}`).join(" ");
    const { overlay } = make(undefined, false, answer);
    const focus = (width: number) =>
      strip(overlay.render(width).find((row) => row.includes(CURSOR_MARKER)) ?? "");
    focus(16);
    for (let i = 0; i < 8; i++) {
      overlay.handleInput("\x1b[B");
    }
    const narrow = focus(16);
    const firstWord = narrow.split(" ")[0];
    expect(firstWord).toMatch(/^word-\d+$/u);
    expect(focus(44).split(" ")).toContain(firstWord);
    expect(focus(16)).toBe(narrow);
  });

  it("bounds a wrapped question and keeps focus visible on tiny terminals", async () => {
    let height = 4;
    const overlay = new BtwOverlay(
      { question: "long question ".repeat(20), text: "one\ntwo\nthree" },
      { close: vi.fn(), copy: async () => true, requestRender: vi.fn(), rows: () => height },
    );
    overlay.focused = true;
    const frame = () => overlay.render(28);
    expect(frame().length).toBeLessThanOrEqual(height);
    expect(frame().some((line) => line.includes("Esc or Enter: close"))).toBe(true);
    overlay.handleInput("\x1b[B");
    expect(frame().find((line) => line.includes(CURSOR_MARKER))).toContain("two");
    height = 1;
    overlay.handleInput("c");
    await vi.waitFor(() => expect(frame()).toEqual([`${CURSOR_MARKER}Copied to clipboard.`]));
    overlay.handleInput("\x1b[B");
    expect(frame().map(strip)).toEqual(["three"]);
    expect(frame()[0]).toContain(CURSOR_MARKER);
  });

  it("labels an error answer", () => {
    const { overlay } = make(undefined, true);
    expect(cursorRow(overlay)).toBe("btw error: It is 4.");
  });

  it("closes on Esc and Enter", () => {
    const { overlay, close } = make();
    overlay.handleInput("\x1b");
    overlay.handleInput("\r");
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("copies whitespace and RTL text without terminal controls or display isolation", async () => {
    const { overlay, copy, requestRender } = make(undefined, false, "  \x1b[31mשלום\x1b[0m\n  x\n");
    overlay.handleInput("c");
    await vi.waitFor(() => expect(requestRender).toHaveBeenCalledTimes(1));
    expect(copy).toHaveBeenCalledExactlyOnceWith("  שלום\n  x\n");
    expect(cursorRow(overlay)).toBe("Copied to clipboard.");
  });

  it("reports a failed copy at the cursor", async () => {
    const { overlay, requestRender } = make(vi.fn(async () => false));
    overlay.handleInput("c");
    await vi.waitFor(() => expect(requestRender).toHaveBeenCalled());
    expect(overlay.render(80)).toContain(
      `${CURSOR_MARKER}Copy failed. Select the answer text in your terminal to copy it.`,
    );
    expect(overlay.render(20)).toContain(`${CURSOR_MARKER}Select text to copy.`);
  });
});
