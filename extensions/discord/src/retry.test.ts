// Discord tests cover retry plugin behavior.
import { describe, expect, it, vi } from "vitest";
import { createDiscordRetryRunner } from "./retry.js";

const ZERO_DELAY_RETRY = { attempts: 2, minDelayMs: 0, maxDelayMs: 0, jitter: 0 };

describe("createDiscordRetryRunner error classification", () => {
  it.each(
    [
      { name: "ENOTFOUND", fields: { code: "ENOTFOUND" }, retry: "always" },
      { name: "ETIMEDOUT", fields: { code: "ETIMEDOUT" }, retry: "protected" },
      { name: "HTTP502", fields: { statusCode: 502 }, retry: "protected" },
      { name: "HTTP429", fields: { statusCode: 429 }, retry: "always" },
      { name: "HTTP403", fields: { statusCode: 403 }, retry: "never" },
      { name: "plain string", fields: undefined, retry: "never" },
    ].flatMap((failure) =>
      (failure.fields ? ["root", "cause", "error"] : ["root"]).flatMap((placement) =>
        (
          [undefined, "idempotent", "nonce-protected-create", "non-idempotent-create"] as const
        ).flatMap((safety) =>
          [false, true].map((signal) => ({
            name: `${failure.name} ${placement} ${safety ?? "default"} signal=${signal}`,
            failure,
            placement,
            safety,
            signal,
          })),
        ),
      ),
    ),
  )("retries only safe operations: $name", async ({ failure, placement, safety, signal }) => {
    const leaf = failure.fields
      ? Object.assign(new Error("request failed"), failure.fields)
      : "fetch failed";
    const error =
      placement === "cause"
        ? new Error("request wrapper", { cause: leaf })
        : placement === "error"
          ? Object.assign(new Error("request wrapper"), { error: leaf })
          : leaf;
    const fn = vi.fn().mockRejectedValueOnce(error).mockResolvedValue("ok");
    const runner = createDiscordRetryRunner({
      retry: ZERO_DELAY_RETRY,
      signal: signal ? new AbortController().signal : undefined,
    });
    const result = safety === undefined ? runner(fn, "request") : runner(fn, "request", { safety });
    const retry =
      failure.retry === "always" ||
      (failure.retry === "protected" && safety !== "non-idempotent-create");
    if (retry) {
      await expect(result).resolves.toBe("ok");
    } else if (error instanceof Error) {
      await expect(result).rejects.toBe(error);
    } else {
      await expect(result).rejects.toThrow(error);
    }
    expect(fn).toHaveBeenCalledTimes(retry ? 2 : 1);
  });
});

describe("createDiscordRetryRunner", () => {
  it("remembers a disconnect when the gateway recovers before the baseline attempts end", async () => {
    const isGatewayDisconnected = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValue("ok");
    const runner = createDiscordRetryRunner({
      retry: ZERO_DELAY_RETRY,
      isGatewayDisconnected,
    });

    await expect(runner(fn, "send")).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
