import { describe, expect, it } from "vitest";
import { setJsonlOcPath } from "../../jsonl/edit.js";
import { parseJsonl } from "../../jsonl/parse.js";
import { parseOcPath } from "../../oc-path.js";

function rt(raw: string): string {
  return parseJsonl(raw).raw;
}

describe("jsonl byte-fidelity", () => {
  it("single line no trailing newline", () => {
    expect(rt('{"a":1}')).toBe('{"a":1}');
  });

  it.each([
    { ending: "CRLF", raw: '{"a":1}\r\n{"b":2}\r\n', expected: '{"a":2}\r\n{"b":2}\r\n' },
    { ending: "LF", raw: '{"a":1}\n{"b":2}\n', expected: '{"a":2}\n{"b":2}\n' },
  ])("$ending input preserves $ending after a structural edit", ({ raw, expected }) => {
    const ast = parseJsonl(raw);
    const result = setJsonlOcPath(ast, parseOcPath("oc://events/L1/a"), {
      kind: "number",
      value: 2,
    });
    expect(result.raw).toBe(expected);
  });
});
