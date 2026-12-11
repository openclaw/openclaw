import { expect, it } from "vitest";
import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import { resolveCompatibleCyberAccessProgram } from "./model-access-program.js";

it.each<{
  programs: CyberAccessProgram[] | undefined;
  selected: CyberAccessProgram | undefined;
  expected: CyberAccessProgram | undefined;
}>([
  { programs: undefined, selected: "daybreak_blue", expected: "daybreak_blue" },
  { programs: [], selected: "daybreak_blue", expected: "standard" },
  { programs: undefined, selected: undefined, expected: undefined },
  { programs: ["standard"], selected: undefined, expected: undefined },
  { programs: ["standard"], selected: "daybreak_blue", expected: "standard" },
  { programs: ["standard", "daybreak_blue"], selected: "daybreak_blue", expected: "daybreak_blue" },
  { programs: ["standard", "daybreak_blue"], selected: "standard", expected: "standard" },
  { programs: ["standard", "daybreak_red"], selected: "daybreak_blue", expected: "daybreak_red" },
  { programs: ["daybreak_red"], selected: "standard", expected: "daybreak_red" },
  { programs: ["daybreak_red"], selected: undefined, expected: "daybreak_red" },
])("reconciles $selected with $programs as $expected", ({ programs, selected, expected }) => {
  expect(resolveCompatibleCyberAccessProgram(programs, selected)).toBe(expected);
});

it("uses a permitted replacement without fabricating one for a gated-only model", () => {
  expect(
    resolveCompatibleCyberAccessProgram(["standard", "daybreak_red"], "daybreak_blue", [
      "standard",
      "daybreak_blue",
    ]),
  ).toBe("standard");
  expect(
    resolveCompatibleCyberAccessProgram(["daybreak_red"], "daybreak_blue", [
      "standard",
      "daybreak_blue",
    ]),
  ).toBe("daybreak_blue");
  expect(
    resolveCompatibleCyberAccessProgram(["standard", "daybreak_red"], "daybreak_red", [
      "standard",
      "daybreak_blue",
    ]),
  ).toBe("daybreak_red");
});
