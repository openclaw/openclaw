import { parse as parseAcorn } from "acorn";
import { describe, expect, it, vi } from "vitest";
import { createStandaloneParser } from "../../scripts/lib/bun-standalone-parser.mjs";

describe("standalone parser reuse", () => {
  it("parses identical source and order-independent options once", () => {
    const owner = vi.fn(parseAcorn);
    const parse = createStandaloneParser(owner);
    const source = "export const value = 1;";
    const first = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    expect(first.body[0]?.type).toBe("ExportNamedDeclaration");
    expect(parse(source, { sourceType: "module", ecmaVersion: "latest" })).toBe(first);
    expect(owner).toHaveBeenCalledTimes(1);
  });

});
