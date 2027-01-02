import { describe, expect, it } from "vitest";
import { readControlUiProofOption } from "../../scripts/lib/control-ui-proof-args.mts";

describe("readControlUiProofOption", () => {
  it.each([
    ["first inline", ["node", "script", "--label=first", "--label=second"], "first"],
    ["first split", ["node", "script", "--label", "first", "--label", "second"], "first"],
  ] as const)("%s", (_name, argv, expected) => {
    expect(readControlUiProofOption(argv, "label")).toBe(expected);
  });
});
