import { describe, expect, it } from "vitest";
import { commandSpanHasSeparator, type CommandSpanSourceRange } from "./command-span-scan.js";

function maskParts(source: string, ...parts: string[]): CommandSpanSourceRange[] {
  return parts.map((part) => {
    const startIndex = source.indexOf(part);
    expect(startIndex).toBeGreaterThanOrEqual(0);
    return { startIndex, endIndex: startIndex + part.length };
  });
}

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
    "echo $'a; b'",
    "echo a\\\nb",
    "cmd 2>&1",
    "cmd &>out",
    "cmd >|out",
  ])("ignores quoted or structural data in %j", (source) => {
    expect(commandSpanHasSeparator(source)).toBe(false);
  });

  it("ignores parser-masked subshell syntax", () => {
    const source = "time (printf ready; )";
    expect(
      commandSpanHasSeparator(source, [
        { startIndex: source.indexOf("("), endIndex: source.lastIndexOf(")") + 1 },
      ]),
    ).toBe(false);
  });

  it("ignores parser-masked array formatting", () => {
    const source = "declare -a values=(\n one\n two\n)";
    expect(
      commandSpanHasSeparator(source, [
        { startIndex: source.indexOf("("), endIndex: source.lastIndexOf(")") + 1 },
      ]),
    ).toBe(false);
  });

  it.each(["${HOME}", "$(printf x)", "$((2+3))"])("keeps %s in the word before a hash", (word) => {
    const source = "[ a = " + word;
    const ranges = maskParts(source, word);
    expect(commandSpanHasSeparator(source + "# || other ]", ranges)).toBe(true);
    expect(commandSpanHasSeparator(source + "# > out ]", ranges, true)).toBe(true);
    expect(commandSpanHasSeparator(source + " # || ignored", ranges)).toBe(false);
  });

  it.each([
    "echo $(a; b)",
    "echo `a; b`",
    "echo ${x:-a;b}",
    "[[ a && b ]]",
    "(( 1 + 1 ))",
    "cat <(printf hello)",
  ])("ignores parser-owned syntax in %j when masked", (source) => {
    const marker =
      source.match(/\$\([^)]*\)|`[^`]*`|\$\{[^}]*\}|\[\[.*?\]\]|\(\(.*?\)\)|<\([^)]*\)/u)?.[0] ??
      source;
    expect(commandSpanHasSeparator(source, maskParts(source, marker))).toBe(false);
  });

  it.each(["echo $(a; b)", "echo `a; b`", "echo ${x:-a;b}", "[[ a && b ]]", "cat <(printf hello)"])(
    "fails closed for unmasked parser-owned syntax %j",
    (source) => {
      expect(commandSpanHasSeparator(source)).toBe(true);
    },
  );

  it.each(["echo 'unterminated", "echo $(unterminated", "echo ${unclosed"])(
    "fails closed for malformed syntax %j",
    (source) => {
      expect(commandSpanHasSeparator(source)).toBe(true);
    },
  );
});
