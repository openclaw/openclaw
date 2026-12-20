import { expect, it } from "vitest";
import { formatAccessProgramFallbackNotice } from "./access-program-notice.js";

it.each([
  ["daybreak_blue", "standard", "blue", "standard"],
  ["daybreak_red", "daybreak_blue", "red", "blue"],
  ["daybreak_red", "standard", "red", "standard"],
] as const)("names the actual Access change from %s to %s", (previous, program, from, to) => {
  expect(formatAccessProgramFallbackNotice({ previous, program })).toBe(
    `Access level \`${from}\` not available on this model, falling back to \`${to}\`.`,
  );
});
