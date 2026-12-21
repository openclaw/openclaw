import { describe, expect, it } from "vitest";
import { cliChannelPickerTestApi } from "./cli-channel-picker.js";

describe("CLI channel picker producer", () => {
  it("removes the synthetic token and ANSI control sequences from evidence", () => {
    const sanitized = cliChannelPickerTestApi.sanitizePickerTranscript(
      `\u001b[31m${cliChannelPickerTestApi.testBotToken}\u001b[0m`,
    );

    expect(sanitized).toBe("<test-token>");
    expect(sanitized).not.toContain("123456");
  });
});
