import JSON5 from "json5";
import { expect, it, vi } from "vitest";
import { warnIfJSON5CommentsWillBeStripped } from "./json5-comments.js";

it("warns per write only for actual comments in generated JSON5 documents", () => {
  const filePath = "/tmp/openclaw.json";
  const message = `Config write will strip JSON5 comments from ${filePath}.`;
  for (const quote of ['"', "'"]) {
    for (let backslashes = 0; backslashes < 4; backslashes++) {
      const slashes = "\\".repeat(backslashes);
      const value = `https://example.invalid/a ${slashes}"double // literal" ${slashes}'single /* literal */' ${slashes}`;
      const encoded = value.replaceAll("\\", "\\\\").replaceAll(quote, "\\" + quote);
      for (const comment of ["", "// actual comment\n", "/* actual comment */"]) {
        const raw = `{ value: ${quote}${encoded}${quote}, ${comment} count: 1 }`;
        const context = JSON.stringify({ quote, backslashes, comment });
        expect(JSON5.parse(raw), context).toEqual({ value, count: 1 });
        for (const skipOutputLogs of [false, true]) {
          const warn = vi.fn();
          for (let attempt = 0; attempt < 2; attempt++) {
            warnIfJSON5CommentsWillBeStripped({ raw, filePath, warn, skipOutputLogs });
          }
          expect(warn.mock.calls, `${context}, quiet=${skipOutputLogs}`).toEqual(
            comment && !skipOutputLogs ? [[message], [message]] : [],
          );
        }
      }
    }
  }
});
