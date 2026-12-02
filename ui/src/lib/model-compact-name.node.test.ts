// @vitest-environment node
import { describe, expect, it } from "vitest";
import CASES from "../../../apps/shared/OpenClawKit/Tests/OpenClawKitTests/Fixtures/model-compact-names.json" with { type: "json" };
import { compactModelName, compactModelNames } from "./model-compact-name.ts";

// iOS, macOS and Android run the same file, so every platform shortens the same names.
describe("compact model names", () => {
  it.each(CASES.names)("$name ($modelId beside $maker) reads $expected", (item) => {
    expect(compactModelName(item.name, item.modelId, item.maker ?? undefined)).toBe(item.expected);
  });

  it.each(CASES.sets)("$about", (set) => {
    expect(
      compactModelNames(set.items.map((item) => ({ ...item, maker: item.maker ?? undefined }))),
    ).toEqual(set.expected);
  });
});
