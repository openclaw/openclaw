import { describe, expect, it, vi } from "vitest";
import { asTelegramClientFetch, createTelegramClientFetch } from "./client-fetch.js";
import {
  resolveTelegramRequestTimeoutMs,
  TelegramLocalGetFileDeadlineError,
  withTelegramGetFileHeartbeat,
} from "./request-timeouts.js";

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
});

describe("getFile transport deadline", () => {
  it.each([
    { mode: "healthy local", localBotApi: true, replyAt: 129_000, settlesAt: 129_000 },
    { mode: "stalled local", localBotApi: true, replyAt: undefined, settlesAt: 150_000 },
    { mode: "public", localBotApi: false, replyAt: 129_000, settlesAt: 30_000 },
  ])("settles a $mode request at $settlesAt ms", async ({ localBotApi, replyAt, settlesAt }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const result = { ok: true, result: { file_path: "/synthetic/video.mp4" } };
    const fetchImpl: typeof fetch = (_, init) =>
      new Promise((resolve, reject) => {
        const abort = () => {
          clearTimeout(response);
          const reason: unknown = init?.signal?.reason;
          reject(
            reason instanceof Error ? reason : new Error("getFile aborted", { cause: reason }),
          );
        };
        const response =
          replyAt === undefined
            ? undefined
            : setTimeout(() => {
                init?.signal?.removeEventListener("abort", abort);
                resolve(Response.json(result));
              }, replyAt);
        init?.signal?.addEventListener("abort", abort, { once: true });
      });
    try {
      const client = createTelegramClientFetch({
        fetchImpl: asTelegramClientFetch(fetchImpl),
        localBotApi,
      });
      const api = localBotApi ? "http://127.0.0.1:8081" : "https://api.telegram.org";
      const settled = vi.fn();
      const heartbeat = vi.fn();
      const outcome = withTelegramGetFileHeartbeat({ heartbeat, intervalMs: 20_000 }, () =>
        client(`${api}/bot123:fixture/getFile`),
      ).then(
        async (response) => settled(await response.json()),
        (error: unknown) => settled(error),
      );
      await vi.advanceTimersByTimeAsync(settlesAt - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await outcome;
      const expectedBeats = localBotApi ? Math.ceil(settlesAt / 20_000) : 0;
      expect(heartbeat).toHaveBeenCalledTimes(expectedBeats);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(heartbeat).toHaveBeenCalledTimes(expectedBeats);
      if (localBotApi && replyAt === undefined) {
        expect(settled.mock.calls[0]?.[0]).toBeInstanceOf(TelegramLocalGetFileDeadlineError);
      }
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        replyAt === settlesAt ? result : expect.objectContaining({ code: "ETIMEDOUT" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
