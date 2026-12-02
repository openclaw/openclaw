import { describe, expect, it } from "vitest";
import { assertRequiredParams, REQUIRED_PARAM_GROUPS } from "./agent-tools.params.js";

function validate(edits: unknown) {
  assertRequiredParams({ path: "USER.md", edits }, REQUIRED_PARAM_GROUPS.edit, "edit");
}

describe("edit replacement validation", () => {
  it("identifies the replacement with an empty oldText", () => {
    expect(() =>
      validate([
        { oldText: "old", newText: "new" },
        { oldText: "", newText: "appended line" },
      ]),
    ).toThrow("edits[1].oldText must be a non-empty string");
  });

  it("retains the missing-array error and permits exact whitespace replacements and deletions", () => {
    expect(() => validate(undefined)).toThrow("Missing required parameter: edits");
    expect(() => validate([{ oldText: " ", newText: "" }])).not.toThrow();
  });
});
