import { expect, it } from "vitest";
import { confirmationPages, revealInvisibleConfirmChars } from "./mcp-app-confirm-text.ts";
it("distinguishes controls from literal escape text and preserves JSON round trips", () => {
  for (const char of [
    "\u061c",
    "\u200e",
    "\u200f",
    "\u200b",
    "\u2028",
    "\u2029",
    "\u202e",
    "\ufeff",
    "\u2066",
    "\u{e0067}",
  ]) {
    const shown = revealInvisibleConfirmChars(JSON.stringify(char));
    expect(shown).not.toContain(char);
    expect(JSON.parse(shown)).toBe(char);
    expect(shown).not.toBe(revealInvisibleConfirmChars(JSON.stringify(shown.slice(1, -1))));
  }
  expect(revealInvisibleConfirmChars(JSON.stringify("a\u200db"))).toBe(JSON.stringify("a\u200db"));
});
it("keeps astral characters intact at page boundaries", () => {
  const json = JSON.stringify("x".repeat(19998) + "😀tail");
  const pages = confirmationPages(json);
  expect(pages.read(1)).toBe('😀tail"');
  expect(pages.read(0) + pages.read(1)).toBe(json);
});
