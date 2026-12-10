import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import {
  assertSlackFileWithinDownloadCap,
  resolveSlackMediaMaxMbConfigKey,
  SlackFileDownloadCapError,
} from "./limits.js";

describe("assertSlackFileWithinDownloadCap", () => {
  const cap20Mb = 20 * 1024 * 1024;

  it("allows files at or below the cap and files with unknown size", () => {
    expect(() => assertSlackFileWithinDownloadCap("F1", undefined, cap20Mb)).not.toThrow();
    expect(() => assertSlackFileWithinDownloadCap("F1", cap20Mb, cap20Mb)).not.toThrow();
  });

  it("throws an actionable error naming the file size, cap, and config key when oversized", () => {
    expect(() => assertSlackFileWithinDownloadCap("F99", 35 * 1024 * 1024, cap20Mb)).toThrow(
      SlackFileDownloadCapError,
    );
    expect(() => assertSlackFileWithinDownloadCap("F99", 35 * 1024 * 1024, cap20Mb)).toThrow(
      /Slack file F99 is 35\.0 MB, above the 20\.0 MB download cap.*channels\.slack\.mediaMaxMb/,
    );
  });

  it("names the per-account mediaMaxMb config key when the account overrides the root cap", () => {
    const cfg: OpenClawConfig = {
      channels: {
        slack: {
          mediaMaxMb: 40,
          accounts: {
            work: { mediaMaxMb: 20 },
          },
        },
      },
    };
    const key = resolveSlackMediaMaxMbConfigKey(cfg, "work");
    expect(key).toBe("channels.slack.accounts.work.mediaMaxMb");
    expect(() => assertSlackFileWithinDownloadCap("F99", 30 * 1024 * 1024, cap20Mb, key)).toThrow(
      /raise channels\.slack\.accounts\.work\.mediaMaxMb to allow it/,
    );
    expect(resolveSlackMediaMaxMbConfigKey(cfg, "other")).toBe("channels.slack.mediaMaxMb");
  });

  it("prefers an exact account key over an earlier case-variant key", () => {
    const cfg: OpenClawConfig = {
      channels: {
        slack: {
          mediaMaxMb: 50,
          accounts: {
            Work: { mediaMaxMb: 40 },
            work: { mediaMaxMb: 20 },
          },
        },
      },
    };
    expect(resolveSlackMediaMaxMbConfigKey(cfg, "work")).toBe(
      "channels.slack.accounts.work.mediaMaxMb",
    );

    const exactInheritsRoot: OpenClawConfig = {
      channels: {
        slack: {
          mediaMaxMb: 50,
          accounts: {
            Work: { mediaMaxMb: 40 },
            work: {},
          },
        },
      },
    };
    expect(resolveSlackMediaMaxMbConfigKey(exactInheritsRoot, "work")).toBe(
      "channels.slack.mediaMaxMb",
    );

    const caseFallback: OpenClawConfig = {
      channels: {
        slack: {
          mediaMaxMb: 50,
          accounts: {
            Work: { mediaMaxMb: 40 },
          },
        },
      },
    };
    expect(resolveSlackMediaMaxMbConfigKey(caseFallback, "work")).toBe(
      "channels.slack.accounts.Work.mediaMaxMb",
    );
  });
});
