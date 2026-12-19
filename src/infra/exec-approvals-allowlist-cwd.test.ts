import { expect, it } from "vitest";
import { trustedCwdSegmentCount } from "./exec-approvals-allowlist.js";
import type { ExecCommandSegment } from "./exec-command-analysis-types.js";

function segment(argv: string[]): ExecCommandSegment {
  return { raw: argv.join(" "), argv, resolution: null };
}

function trustedCount(argv: string[]): number {
  return trustedCwdSegmentCount([segment(argv), segment(["./tool"])]);
}

it.each([
  ["cd", "OTHER"],
  ["command", "cd", "OTHER"],
  ["builtin", "cd", "OTHER"],
  ["command", "builtin", "cd", "OTHER"],
  ["builtin", "command", "cd", "OTHER"],
  ["command", "-p", "builtin", "cd", "OTHER"],
  ["command", "builtin", "pushd", "OTHER"],
  ["builtin", "command", "popd"],
])("treats stacked wrapper %j as a directory change", (...argv) => {
  expect(trustedCount(argv)).toBe(1);
});

it.each([
  ["command", "builtin", "echo", "hi"],
  ["builtin", "echo", "hi"],
  ["command", "-p", "echo", "hi"],
  ["echo", "hi"],
])("keeps non-directory wrapper chain %j trusted", (...argv) => {
  expect(trustedCount(argv)).toBe(2);
});
