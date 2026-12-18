// @vitest-environment node
import { describe, expect, it } from "vitest";
import CASES from "../../../apps/shared/OpenClawKit/Tests/OpenClawKitTests/Fixtures/model-compact-names.json" with { type: "json" };
import { compactModelName } from "./model-compact-name.ts";

describe("compact model names", () => {
  it.each(CASES.names)("$name ($modelId beside $maker) reads $expected", (item) => {
    expect(compactModelName(item.name, item.modelId, item.maker ?? undefined)).toBe(item.expected);
  });

  it.each(["constructor", "toString", "valueOf", "__proto__", "hasOwnProperty"])(
    "ignores Object.prototype key %s in maker or model namespace",
    (key) => {
      expect(compactModelName("Model A", `openrouter/${key}/model-a`, "openrouter")).toBe(
        "Model A",
      );
      expect(compactModelName("Model A", "custom/model-a", key)).toBe("Model A");
    },
  );
});
