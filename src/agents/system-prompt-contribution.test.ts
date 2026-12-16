import { describe, expect, it } from "vitest";
import { formatNativeModelProfilePrompt } from "./system-prompt-contribution.js";

describe("native profile prompt envelope", () => {
  it("preserves caller bytes when the profile contributes nothing", () => {
    const instructions = "  Caller instructions stay.\n";
    expect(formatNativeModelProfilePrompt(undefined, instructions)).toBe(instructions);
    expect(
      formatNativeModelProfilePrompt(
        { stablePrefix: "  ", sectionOverrides: { interaction_style: "\n" } },
        instructions,
      ),
    ).toBe(instructions);
    expect(formatNativeModelProfilePrompt(undefined)).toBe("");
  });

  it("keeps canonical contribution order without adding native system sections", () => {
    const contribution = Object.freeze({
      stablePrefix: " Stable instructions. ",
      dynamicSuffix: " Dynamic instructions. ",
      sectionOverrides: Object.freeze({
        interaction_style: " Style. ",
        execution_bias: " Execution. ",
        tool_call_style: " Tools. ",
      }),
    });
    expect(formatNativeModelProfilePrompt(contribution, "Caller instructions stay.")).toBe(
      [
        "Style.",
        "Execution.",
        "Stable instructions.",
        "Tools.",
        "Caller instructions stay.",
        "Dynamic instructions.",
      ].join("\n\n"),
    );
    expect(contribution.stablePrefix).toBe(" Stable instructions. ");
    expect(contribution.sectionOverrides.interaction_style).toBe(" Style. ");
  });
});
