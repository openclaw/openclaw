// Tests inline reply directive parsing and whitespace-preserving behavior.
import { describe, expect, it } from "vitest";
import { extractInlineSimpleCommand, stripInlineStatus } from "./reply-inline.js";

const payloadLines = ["    if ready:", "\tprint('a  b')  ", "  return 'café 🦊'\t"];
const statusLineCases = ["\n", "\r\n"].flatMap((lineEnding) =>
  ["", "  ", "\t"].flatMap((prefix) =>
    ["/status", "/STATUS:"].flatMap((command) =>
      [0, 1, 2, 3].map((boundary) => ({
        lineEnding,
        prefix,
        command,
        boundary,
        name: JSON.stringify([lineEnding, prefix, command, boundary]),
      })),
    ),
  ),
);

describe("stripInlineStatus", () => {
  it.each(statusLineCases)(
    "preserves payload bytes for $name",
    ({ lineEnding, prefix, command, boundary }) => {
      const lines = payloadLines.map((line) => line + lineEnding);
      const payload = lines.join("");
      const body =
        lines.slice(0, boundary).join("") +
        prefix +
        command +
        lineEnding +
        lines.slice(boundary).join("");

      const result = stripInlineStatus(body);

      expect(result).toEqual({ cleaned: payload, didStrip: true });
      expect(stripInlineStatus(result.cleaned)).toEqual({ cleaned: payload, didStrip: false });
    },
  );

  it.each(["\n", "\r\n"])("preserves directive-free payload bytes for %j", (lineEnding) => {
    const payload = payloadLines.join(lineEnding) + lineEnding;

    expect(stripInlineStatus(payload)).toEqual({ cleaned: payload, didStrip: false });
  });

  it.each([
    ["start  here /status and\tthere /STATUS\r\n    code", "start  here and\tthere\r\n    code"],
  ])("removes only status spans and their separators: %j", (body, cleaned) => {
    expect(stripInlineStatus(body)).toEqual({ cleaned, didStrip: true });
  });
});

describe("extractInlineSimpleCommand", () => {
  it("preserves newlines after extracting command", () => {
    const result = extractInlineSimpleCommand("/help first line\nsecond line");
    expect(result?.command).toBe("/help");
    expect(result?.cleaned).toBe("first line\nsecond line");
  });

  it.each([["/ID", "/whoami"]])(
    "preserves code bytes when extracting %s",
    (command, expectedCommand) => {
      const code = "    if ready:\r\n\t\trun('a  b')  \r\n";
      expect(extractInlineSimpleCommand(`${command}\r\n${code}`)).toEqual({
        command: expectedCommand,
        cleaned: code,
      });
    },
  );

  it("returns null for empty body", () => {
    expect(extractInlineSimpleCommand("")).toBeNull();
    expect(extractInlineSimpleCommand(undefined)).toBeNull();
  });
});
