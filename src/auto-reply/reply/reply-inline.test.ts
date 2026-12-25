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

  it("leaves a /commands search whole and still finds an embedded /commands", () => {
    expect(extractInlineSimpleCommand("/commands model")).toBeNull();
    expect(extractInlineSimpleCommand("/commands")?.command).toBe("/commands");
    expect(extractInlineSimpleCommand("show me /commands please")?.command).toBe("/commands");
  });

  it("returns null for empty body", () => {
    expect(extractInlineSimpleCommand("")).toBeNull();
    expect(extractInlineSimpleCommand(undefined)).toBeNull();
  });
});
