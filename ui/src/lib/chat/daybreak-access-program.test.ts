import { expect, it } from "vitest";
import type { CyberAccessProgram } from "../../api/types.ts";
import { resolveDaybreakModelSwitch } from "./daybreak-access-program.ts";

const mainline = ["standard", "daybreak_blue"] as const;
const cyber = ["daybreak_red"] as const;

it.each<{
  current?: CyberAccessProgram;
  stored?: CyberAccessProgram;
  next: readonly CyberAccessProgram[];
  expected?: CyberAccessProgram;
}>([
  // Inherited from the previous model's configured default: store it so Daybreak stays on.
  { current: "daybreak_blue", next: mainline, expected: "daybreak_blue" },
  { current: "daybreak_blue", stored: "daybreak_blue", next: mainline },
  { current: "daybreak_blue", stored: "daybreak_blue", next: cyber, expected: "daybreak_red" },
  { current: "daybreak_red", stored: "daybreak_red", next: mainline, expected: "daybreak_blue" },
  { current: "daybreak_red", stored: "daybreak_red", next: cyber },
  { current: "standard", stored: "standard", next: cyber, expected: "daybreak_red" },
  { next: cyber, expected: "daybreak_red" },
  { current: "standard", next: mainline },
  { next: mainline },
  {
    current: "daybreak_red",
    next: ["standard", "daybreak_blue", "daybreak_red"],
    expected: "daybreak_red",
  },
  { current: "daybreak_blue", stored: "daybreak_blue", next: ["standard"], expected: "standard" },
  { current: "standard", next: [] },
  { current: "daybreak_blue", stored: "daybreak_blue", next: [] },
])("resolves a Daybreak model switch from $current ($stored) to $next", (switch_) => {
  expect(resolveDaybreakModelSwitch(switch_.next, switch_.current, switch_.stored)).toBe(
    switch_.expected,
  );
});
