import { describe, expect, it } from "vitest";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import { parseConfigSetValue } from "./config-cli-path.js";
import { formatUnknownChannelMessage } from "./error-format.js";

function readStrictJsonFailure(value: string): string {
  try {
    parseConfigSetValue(value, true);
  } catch (error) {
    if (error instanceof Error) {
      return error.message;
    }
    throw error;
  }
  throw new Error("Expected strict JSON parsing to fail");
}

describe("parseConfigSetValue strict JSON failures", () => {
  it("offers file-based recovery for invalid JSON", () => {
    const message = readStrictJsonFailure("[telegram:123456]");

    expect(message).toContain("openclaw config patch --file <path> --dry-run");
    expect(message).toContain("JSON5 config patch object");
    expect(message).toContain("For plain strings, omit --strict-json.");
  });
  it("keeps the bounded JSON preview UTF-16 well-formed", () => {
    const value = `${"x".repeat(44)}🚀tail`;

    const message = readStrictJsonFailure(value);

    expect(message).toContain(`${"x".repeat(44)}...`);
    expect(message).not.toContain("\uD83D");
  });
});

describe("formatUnknownChannelMessage", () => {
  it.each([
    "!FakeRoomAbCdEfGhIjKlMnOpQrStUvWxYz12345:matrix.org",
    "matrix:!FakeRoomAbCdEfGhIjKlMnOpQrStUvWxYz12345:matrix.org",
    "room:#FakeAliasAbCdEfGhIjKlMnOpQrStUvWxYz12345:matrix.org",
  ])("explains Matrix targets passed as channels: %s", (input) => {
    const channel = normalizeMessageChannel(input);

    expect(channel).toBe(input.toLowerCase());
    const message = formatUnknownChannelMessage({ channel: channel ?? "" });
    expect(message).toContain("Matrix room ID or alias");
    expect(message).toContain("To send a message");
    expect(message).toContain('channel to "matrix"');
    expect(message).toContain("exact-case value as the target");
    expect(message).toContain("openclaw message send --channel matrix --target <id>");
    expect(message).not.toContain(input.toLowerCase());
  });

  it.each(["@syntheticmixedcaseuser:example.invalid", "-1001234567890", "not-installed"])(
    "keeps non-Matrix unknown channels on the ordinary diagnostic path: %s",
    (channel) => {
      const message = formatUnknownChannelMessage({ channel });
      expect(message).toContain(`Unknown channel "${channel}"`);
      expect(message).not.toContain("openclaw message send");
    },
  );
});
