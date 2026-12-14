import { describe, expect, it } from "vitest";
import { buildHyperThinkingSection } from "./hyper-orchestration.js";

describe("Hyper thinking guidance", () => {
  it("directs the turn through the hyper-think runner", () => {
    const section = buildHyperThinkingSection({ enabled: true });
    expect(section[0]).toBe("## Hyper Thinking");
    const text = section.join("\n");
    expect(text).toContain("base the answer on its synthesis");
    expect(text).toContain("N branches (default 3) at max effort");
    expect(text).toContain("`hyper-think` skill");
    expect(text).toContain("python3 -m hyperthink --endpoint <v1> --model <model>");
    expect(text).toContain("about N+1 model requests");
    expect(text).toContain("bypasses no tool or approval policy");
  });

  it("stays empty when Hyper is off", () => {
    expect(buildHyperThinkingSection({ enabled: false })).toEqual([]);
  });
});
