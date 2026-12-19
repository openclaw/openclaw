// Telegram tests cover request timeouts plugin behavior.
import { afterEach, describe, expect, it, vi } from "vitest";
import { asTelegramClientFetch, createTelegramClientFetch } from "./client-fetch.js";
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
    expect(
      resolveTelegramRequestTimeoutMs("getfile", undefined, undefined, {
        selfHostedBotApi: true,
      }),
    ).toBe(120_000);
    expect(
      resolveTelegramRequestTimeoutMs("getchat", undefined, undefined, {
        selfHostedBotApi: true,
      }),
    ).toBe(15_000);
    expect(
      resolveTelegramRequestTimeoutMs("getfile", 300, undefined, { selfHostedBotApi: true }),
    ).toBe(300_000);
  });
});

describe("createTelegramClientFetch getFile guard", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["https://api.telegram.org/bot123:abc/getFile", ["/srv/telegram-bot-api-data"], 30_000],
    ["http://127.0.0.1:8081/bot123:abc/getFile", ["/srv/telegram-bot-api-data"], 120_000],
    ["https://proxy.example.test/bot123:abc/getFile", [], 30_000],
  ] as const)("arms %s", async (url, trustedLocalFileRoots, deadline) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const held = (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    const fetch = createTelegramClientFetch({
      fetchImpl: asTelegramClientFetch(held),
      trustedLocalFileRoots,
    });
    let rejected = false;
    const pending = fetch(url, {});
    pending.catch(() => {
      rejected = true;
    });
    const settled = expect(pending).rejects.toThrow(
      `Telegram getfile timed out after ${deadline}ms`,
    );
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(rejected).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(rejected).toBe(true);
    await settled;
  });
});
