// @vitest-environment node
import { describe, expect, it } from "vitest";
import CASES from "../../../apps/shared/OpenClawKit/Tests/OpenClawKitTests/Fixtures/model-compact-names.json" with { type: "json" };
import { compactModelName } from "./model-compact-name.ts";

// iOS runs the same file, so both platforms shorten the same names.
describe("compact model names", () => {
  it.each(CASES.names)("$name ($modelId beside $maker) reads $expected", (item) => {
    expect(compactModelName(item.name, item.modelId, item.maker ?? undefined)).toBe(item.expected);
  });
});
