// Telegram tests cover request timeouts plugin behavior.
import { describe, expect, it } from "vitest";
import { resolveTelegramRequestTimeoutMs } from "./request-timeouts.js";

const MIB = 1024 * 1024;

describe("resolveTelegramRequestTimeoutMs", () => {
  it("keeps table guards for uploads that fit inside them", () => {
    expect(resolveTelegramRequestTimeoutMs("sendphoto", undefined, MIB)).toBe(30_000);
    // 30 MiB moves in 15s at 2 MiB/s; with the 15s margin that is the table value.
    expect(resolveTelegramRequestTimeoutMs("senddocument", undefined, 30 * MIB)).toBe(30_000);
  });

  it("adds transfer time for uploads that outgrow their table guard", () => {
    expect(resolveTelegramRequestTimeoutMs("senddocument", undefined, 30 * MIB + 1)).toBe(31_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, 100 * MIB)).toBe(65_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, 900 * MIB)).toBe(465_000);
    expect(resolveTelegramRequestTimeoutMs("sendmediagroup", undefined, 200 * MIB)).toBe(115_000);
  });

  it("caps upload guards at 30 minutes", () => {
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, 8 * 1024 * MIB)).toBe(1_800_000);
  });

  it("ignores upload size for getUpdates and unusable sizes", () => {
    expect(resolveTelegramRequestTimeoutMs("getupdates", undefined, 100 * MIB)).toBe(45_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, Number.NaN)).toBe(30_000);
    expect(resolveTelegramRequestTimeoutMs("sendvideo", undefined, -1)).toBe(30_000);
  });

  it("keeps the public getFile guard at 30 seconds", () => {
    expect(resolveTelegramRequestTimeoutMs("getfile")).toBe(30_000);
    expect(resolveTelegramRequestTimeoutMs("getfile", undefined, undefined, {})).toBe(30_000);
    expect(
      resolveTelegramRequestTimeoutMs("getfile", undefined, undefined, {
        selfHostedBotApi: false,
      }),
    ).toBe(30_000);
  });

  it("gives a self-hosted Bot API the download deadline for getFile", () => {
    // A local-mode server copies the file before answering, so 30 s aborted
    // healthy requests and skipped attachments.
    expect(
      resolveTelegramRequestTimeoutMs("getfile", undefined, undefined, {
        selfHostedBotApi: true,
      }),
    ).toBe(120_000);
    // The wider bound stays inside the bounded control-plane table.
    expect(
      resolveTelegramRequestTimeoutMs("getchat", undefined, undefined, {
        selfHostedBotApi: true,
      }),
    ).toBe(15_000);
    // An explicit setting still wins when it is larger.
    expect(
      resolveTelegramRequestTimeoutMs("getfile", 300, undefined, { selfHostedBotApi: true }),
    ).toBe(300_000);
  });
});
