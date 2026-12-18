import { expect, it } from "vitest";
import { splitArgsPreservingQuotes } from "./arg-split.js";
import { parseSystemdEnvAssignments, parseSystemdExecStart } from "./systemd-unit.js";

it("decodes systemd escapes in ExecStart while preserving Environment compatibility", () => {
  expect(
    parseSystemdExecStart(String.raw`Open\x20Claw 'a\sb' "\x23\x09" \n\r\t \xc3\xa9 a\\x20b`),
  ).toEqual(["Open Claw", "a b", "#\t", "\n\r\t", "é", String.raw`a\x20b`]);
  expect(
    parseSystemdEnvAssignments(String.raw`KEEP=a\nb TRAIL=foo\s LIT=a\\x20b`).map((e) => e.value),
  ).toEqual(["anb", "foos", String.raw`a\x20b`]);
  const input = String.raw`\x2\xZZ\x00\q\x20`;
  expect(parseSystemdExecStart(input)).toEqual(["x2xZZx00q "]);
  expect(parseSystemdExecStart(String.raw`\xff`)).toEqual([String.raw`\xff`]);
  expect(splitArgsPreservingQuotes(input)).toEqual([input]);
  expect(splitArgsPreservingQuotes(input, { escapeMode: "backslash-quote-only" })).toEqual([input]);
});
