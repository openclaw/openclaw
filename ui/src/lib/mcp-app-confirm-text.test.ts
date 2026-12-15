import { expect, it } from "vitest";
import { revealInvisibleConfirmChars } from "./mcp-app-confirm-text.ts";

it("reveals invisible and bidi characters as visible escapes", () => {
  expect(revealInvisibleConfirmChars("a\u200bb")).toBe("a[U+200B]b");
  expect(revealInvisibleConfirmChars("safe\u202epath")).toBe("safe[U+202E]path");
  expect(revealInvisibleConfirmChars("\u202b/home")).toBe("[U+202B]/home");
  expect(revealInvisibleConfirmChars("x\ufeffy")).toBe("x[U+FEFF]y");
  expect(revealInvisibleConfirmChars("\u{e0001}tag")).toBe("[U+E0001]tag");
  expect(revealInvisibleConfirmChars("\u2066iso\u2069")).toBe("[U+2066]iso[U+2069]");
  expect(revealInvisibleConfirmChars("flag\u{e0067}b\u{e0062}")).toBe("flag[U+E0067]b[U+E0062]");
  expect(revealInvisibleConfirmChars("plain text")).toBe("plain text");
});

it("keeps legitimate joiners intact and is idempotent", () => {
  expect(revealInvisibleConfirmChars("co\u200doperate")).toBe("co\u200doperate");
  const once = revealInvisibleConfirmChars("a\u200bb\u202ec");
  expect(revealInvisibleConfirmChars(once)).toBe(once);
});
