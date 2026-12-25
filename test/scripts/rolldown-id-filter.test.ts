import { describe, expect, it } from "vitest";
import {
  directoryIdFilter,
  exactIdFilter,
  relativeImportFilter,
} from "../../scripts/lib/rolldown-id-filter.mts";

describe("rolldown id filters", () => {
  it("matches normalized Windows ids exactly and escapes regex characters", () => {
    const exact = exactIdFilter("C:\\openclaw\\src\\state\\schema+.ts").id;
    expect(exact.test("C:/openclaw/src/state/schema+.ts")).toBe(true);
    expect(exact.test("C:/openclaw/src/state/schema+.tsx")).toBe(false);
    expect(exact.test("C:/openclaw/src/state/schemaa.ts")).toBe(false);

    const directory = directoryIdFilter("C:\\openclaw\\src\\assets", /[^/]+\.png/u).id;
    expect(directory.test("C:/openclaw/src/assets/icon.png")).toBe(true);
    expect(directory.test("C:/openclaw/src/assets/nested/icon.png")).toBe(false);
  });

  it("matches every relative import that can reach a source, and nothing else", () => {
    const filter = relativeImportFilter("scripts/lib/a.b.mts", "src/voice/sdk-runtime.ts").id;
    for (const id of [
      "./sdk-runtime.js",
      "../voice/sdk-runtime.ts",
      "./lib/a.b.mjs",
      "../a.b.mts",
    ]) {
      expect(filter.test(id), id).toBe(true);
    }
    for (const id of ["sdk-runtime.js", "./my-sdk-runtime.js", "./sdk-runtime.json", "./aXb.mjs"]) {
      expect(filter.test(id), id).toBe(false);
    }
  });
});
