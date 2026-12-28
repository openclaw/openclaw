import { describe, expect, it } from "vitest";
import { projectVibeMistralModels, resolveVibeMistralModelId } from "./vibe-model.js";

describe("Vibe model routing", () => {
  it("uses the ACP spelling for the same versioned Mistral model", () => {
    expect(resolveVibeMistralModelId("mistral-large-4", ["mistral-large-4-0"])).toBe(
      "mistral-large-4-0",
    );
    expect(resolveVibeMistralModelId("mistral-medium-3-5", ["mistral-medium-3.5"])).toBe(
      "mistral-medium-3.5",
    );
  });

  it("does not substitute an unlisted or ambiguous model", () => {
    expect(
      resolveVibeMistralModelId("mistral-large-latest", ["mistral-large-4-0"]),
    ).toBeUndefined();
    expect(
      resolveVibeMistralModelId("mistral-large-4", ["mistral-large-4-0", "mistral-large-4.0"]),
    ).toBeUndefined();
  });

  it("projects only configured Mistral matches without rewriting the native route", () => {
    const rows = [
      { provider: "acp-vibe", id: "mistral-large-4-0", nativeRuntime: "acp-vibe" },
      { provider: "acp-vibe", id: "local", nativeRuntime: "acp-vibe" },
    ];
    expect(
      projectVibeMistralModels(rows, [
        { provider: "mistral", model: "mistral-large-4" },
        { provider: "mistral", model: "mistral-large-latest" },
        { provider: "other", model: "local" },
      ]),
    ).toEqual([{ provider: "mistral", id: "mistral-large-4", nativeRuntime: "acp-vibe" }]);
    expect(rows[0]?.provider).toBe("acp-vibe");
  });
});
