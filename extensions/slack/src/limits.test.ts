import { describe, expect, it } from "vitest";
import { assertSlackFileWithinDownloadCap } from "./limits.js";

describe("assertSlackFileWithinDownloadCap", () => {
  const cap20Mb = 20 * 1024 * 1024;

  it("allows files at or below the cap and files with unknown size", () => {
    expect(() => assertSlackFileWithinDownloadCap("F1", undefined, cap20Mb)).not.toThrow();
    expect(() => assertSlackFileWithinDownloadCap("F1", cap20Mb, cap20Mb)).not.toThrow();
  });

  it("throws an actionable error naming the file size, cap, and config key when oversized", () => {
    expect(() => assertSlackFileWithinDownloadCap("F99", 35 * 1024 * 1024, cap20Mb)).toThrow(
      /Slack file F99 is 35\.0 MB, above the 20\.0 MB download cap.*channels\.slack\.mediaMaxMb/,
    );
  });
});
