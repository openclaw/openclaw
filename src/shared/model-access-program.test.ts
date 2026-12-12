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
  { programs: [], selected: "daybreak_red", expected: "standard" },
  { programs: undefined, selected: undefined, expected: undefined },
  { programs: ["standard"], selected: undefined, expected: undefined },
  { programs: ["standard"], selected: "daybreak_blue", expected: "standard" },
  { programs: ["standard"], selected: "daybreak_red", expected: "standard" },
  { programs: ["standard", "daybreak_blue"], selected: "daybreak_blue", expected: "daybreak_blue" },
  { programs: ["standard", "daybreak_blue"], selected: "standard", expected: "standard" },
  { programs: ["standard", "daybreak_blue"], selected: "daybreak_red", expected: "daybreak_blue" },
  { programs: ["standard", "daybreak_red"], selected: "daybreak_blue", expected: "standard" },
  { programs: ["daybreak_red"], selected: "daybreak_blue", expected: "daybreak_blue" },
  { programs: ["daybreak_red"], selected: "standard", expected: "standard" },
  { programs: ["daybreak_red"], selected: undefined, expected: undefined },
  { programs: ["daybreak_blue"], selected: "standard", expected: "standard" },
  { programs: ["daybreak_blue"], selected: undefined, expected: undefined },
])("reconciles $selected with $programs as $expected", ({ programs, selected, expected }) => {
  expect(resolveCompatibleCyberAccessProgram(programs, selected)).toBe(expected);
});

it("only downgrades to permitted lower programs and never escalates", () => {
  expect(
    resolveCompatibleCyberAccessProgram(["standard", "daybreak_blue"], "daybreak_red", [
      "standard",
    ]),
  ).toBe("standard");
  expect(
    resolveCompatibleCyberAccessProgram(["standard", "daybreak_red"], "daybreak_blue", [
      "standard",
      "daybreak_blue",
      "daybreak_red",
    ]),
  ).toBe("standard");
  expect(
    resolveCompatibleCyberAccessProgram(["daybreak_red"], "daybreak_blue", [
      "standard",
      "daybreak_blue",
      "daybreak_red",
    ]),
  ).toBe("daybreak_blue");
  expect(
    resolveCompatibleCyberAccessProgram(["daybreak_red"], "standard", [
      "standard",
      "daybreak_blue",
      "daybreak_red",
    ]),
  ).toBe("standard");
  expect(
    resolveCompatibleCyberAccessProgram(["standard", "daybreak_red"], "daybreak_red", [
      "standard",
      "daybreak_blue",
    ]),
  ).toBe("daybreak_red");
});
