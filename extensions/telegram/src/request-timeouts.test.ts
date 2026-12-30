import { describe, expect, it } from "vitest";
import { resolveTelegramRequestTimeoutMs } from "./request-timeouts.js";

const MIB = 1024 * 1024;

describe("resolveTelegramRequestTimeoutMs", () => {
  it("keeps table guards for uploads that fit inside them", () => {
    expect(resolveTelegramRequestTimeoutMs("sendphoto", undefined, MIB)).toBe(30_000);
    expect(resolveTelegramRequestTimeoutMs("senddocument", undefined, 30 * MIB)).toBe(30_000);
  });

  it("adds transfer time for uploads that outgrow their table guard", () => {
    expect(resolveTelegramRequestTimeoutMs("senddocument", undefined, 30 * MIB + 1)).toBe(31_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, 100 * MIB)).toBe(65_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, 900 * MIB)).toBe(465_000);
    expect(resolveTelegramRequestTimeoutMs("sendmediagroup", undefined, 200 * MIB)).toBe(115_000);
  });

  it.each([
    ["senddocument", 40, 32_000, undefined, 35_000],
    ["senddocument", 40, 90_000, undefined, 90_000],
    ["sendphoto", 1, 20_000, undefined, 20_000],
    ["sendmessage", 0, 5_000, undefined, 5_000],
    ["sendvideo", 8 * 1024, 32_000, undefined, 1_800_000],
    ["sendvideo", 40, 90_000, 20, 35_000],
    ["sendvideo", 40, 32_000, 45, 45_000],
    ["getupdates", 40, 32_000, undefined, 45_000],
  ] as const)(
    "%s with %i MiB, API timeout %i ms and explicit timeout %s s allows %i ms",
    (method, size, apiMs, seconds, expected) => {
      const cfg = { timeouts: { "plugin.telegram.api-request": apiMs } };
      expect(resolveTelegramRequestTimeoutMs(method, seconds, size * MIB, cfg)).toBe(expected);
    },
  );

  it("caps upload guards at 30 minutes", () => {
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, 8 * 1024 * MIB)).toBe(1_800_000);
  });

  it("ignores upload size for getUpdates and unusable sizes", () => {
    expect(resolveTelegramRequestTimeoutMs("getupdates", undefined, 100 * MIB)).toBe(45_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, Number.NaN)).toBe(30_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, -1)).toBe(30_000);
  });
});
