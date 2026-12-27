import { describe, expect, it } from "vitest";
import { commandSpanHasSeparator } from "./command-span-scan.js";

describe("commandSpanHasSeparator", () => {
  it.each(["a; b", "a\nb", "a && b", "a || b", "a | b", "a & b", "a;", "echo 'a; b' && true"])(
    "detects a separator in %j",
    (source) => {
      expect(commandSpanHasSeparator(source)).toBe(true);
    },
  );

  it.each([
    "echo 'a; b'",
    'echo "a && b"',
    "echo hi # comment && ignored",
    "[[ a && b ]]",
    "(( 1 + 1 ))",
    "echo $'a; b'",
    "echo $(a; b)",
    "echo `a; b`",
    "echo $(printf alpha # (\n)",
    "sort <(printf beta # (\n)",
    "cat <(printf hello)",
    "echo a\\\nb",
    "cmd 2>&1",
    "cmd &>out",
    "cmd >|out",
    "echo ${x:-a;b}",
  ])("ignores quoted or structural data in %j", (source) => {
    expect(commandSpanHasSeparator(source)).toBe(false);
  });

  it.each(["echo 'unterminated", "echo $(unterminated", "[[ unclosed"])(
    "fails closed for malformed syntax %j",
    (source) => {
      expect(commandSpanHasSeparator(source)).toBe(true);
    },
  );
});
