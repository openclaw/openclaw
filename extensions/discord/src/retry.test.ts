import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
// Discord tests cover retry plugin behavior.
import { describe, expect, it, vi } from "vitest";
import { DiscordError } from "./internal/rest-errors.js";
import { createDiscordRetryRunner } from "./retry.js";

const ZERO_DELAY_RETRY = { attempts: 2, minDelayMs: 0, maxDelayMs: 0, jitter: 0 };

describe("createDiscordRetryRunner error classification", () => {
  it.each(
    [
      { name: "ENOTFOUND", fields: { code: "ENOTFOUND" }, retry: "always" },
      { name: "ETIMEDOUT", fields: { code: "ETIMEDOUT" }, retry: "protected" },
      { name: "HTTP502", fields: { statusCode: 502 }, retry: "protected" },
      { name: "HTTP429", fields: { statusCode: 429 }, retry: "always" },
      {
        name: "HTTP400 DM-open throttle 40003",
        fields: { statusCode: 400, discordCode: 40003 },
        retry: "dm-open",
      },
      {
        name: "HTTP400 permanent 50007",
        fields: { statusCode: 400, discordCode: 50007 },
        retry: "never",
      },
      { name: "HTTP403", fields: { statusCode: 403 }, retry: "never" },
      { name: "plain string", fields: undefined, retry: "never" },
    ].flatMap((failure) =>
      (failure.fields ? ["root", "cause", "error"] : ["root"]).flatMap((placement) =>
        (
          [undefined, "idempotent", "nonce-protected-create", "non-idempotent-create"] as const
        ).flatMap((safety) =>
          [false, true].flatMap((signal) =>
            [false, true].map((dmOpen) => ({
              name: `${failure.name} ${placement} ${safety ?? "default"} signal=${signal} dmOpen=${dmOpen}`,
              failure,
              placement,
              safety,
              signal,
              dmOpen,
            })),
          ),
        ),
      ),
    ),
  )(
    "retries only safe operations: $name",
    async ({ failure, placement, safety, signal, dmOpen }) => {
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
      const result = runner(fn, "request", { safety, allowDmOpenThrottleRetry: dmOpen });
      const retry =
        failure.retry === "always" ||
        (failure.retry === "dm-open" && dmOpen) ||
        (failure.retry === "protected" && safety !== "non-idempotent-create");
      if (retry) {
        await expect(result).resolves.toBe("ok");
      } else if (error instanceof Error) {
        await expect(result).rejects.toBe(error);
      } else {
        await expect(result).rejects.toThrow(error);
      }
      expect(fn).toHaveBeenCalledTimes(retry ? 2 : 1);
    },
  );
});

describe("createDiscordRetryRunner", () => {
  const dmOpenThrottle = (retryAfter?: number, placement: "body" | "header" = "body") =>
    new DiscordError(
      new Response(null, {
        status: 400,
        ...(placement === "header" && retryAfter !== undefined
          ? { headers: { "Retry-After": String(retryAfter) } }
          : {}),
      }),
      {
        message: "You are opening direct messages too fast",
        code: 40003,
        ...(retryAfter === undefined || placement === "header" ? {} : { retry_after: retryAfter }),
      },
    );

  it.each([
    {
      name: "remembers a disconnect when the gateway recovers before the baseline attempts end",
      retry: ZERO_DELAY_RETRY,
      isGatewayDisconnected: vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
      fn: () =>
        vi
          .fn()
          .mockRejectedValueOnce(new TypeError("fetch failed"))
          .mockRejectedValueOnce(new TypeError("fetch failed"))
          .mockResolvedValue("ok"),
      calls: 3,
    },
    {
      name: "waits out the reported DM-open throttle cooldown before retrying",
      retry: ZERO_DELAY_RETRY,
      fn: () => vi.fn().mockRejectedValueOnce(dmOpenThrottle(2)).mockResolvedValue("ok"),
      calls: 2,
      cooldownCalls: 1,
    },
    {
      name: "waits out a header-only DM-open throttle cooldown before retrying",
      retry: ZERO_DELAY_RETRY,
      fn: () => vi.fn().mockRejectedValueOnce(dmOpenThrottle(2, "header")).mockResolvedValue("ok"),
      calls: 2,
      cooldownCalls: 1,
    },
    {
      name: "stops after the bounded attempts when the throttle persists",
      retry: ZERO_DELAY_RETRY,
      fn: () => vi.fn().mockRejectedValue(dmOpenThrottle(2)),
      calls: 2,
      rejects: "opening direct messages too fast",
    },
    {
      name: "honors cancellation while waiting out the throttle cooldown",
      retry: { attempts: 3, minDelayMs: 60_000, maxDelayMs: 60_000, jitter: 0 },
      fn: (controller: AbortController) =>
        vi.fn().mockImplementation(async () => {
          setTimeout(() => controller.abort(new Error("send deadline exceeded")), 5);
          throw dmOpenThrottle(60);
        }),
      calls: 1,
      rejects: "send deadline exceeded",
    },
  ])(
    "$name",
    async ({ retry, isGatewayDisconnected, fn: makeFn, calls, rejects, cooldownCalls }) => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const fn = makeFn(controller);
        const runner = createDiscordRetryRunner({
          retry,
          isGatewayDisconnected,
          signal: rejects === "send deadline exceeded" ? controller.signal : undefined,
        });
        const settled = runner(fn, "dm-channel", { allowDmOpenThrottleRetry: true }).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        for (let elapsed = 0; elapsed < 4_000; elapsed += 1_000) {
          await vi.advanceTimersByTimeAsync(1_000);
          if (elapsed === 0 && cooldownCalls !== undefined) {
            expect(fn).toHaveBeenCalledTimes(cooldownCalls);
          }
        }
        const outcome = await settled;
        if (rejects) {
          expect(outcome.ok).toBe(false);
          expect(!outcome.ok ? formatErrorMessage(outcome.error) : "").toContain(rejects);
        } else {
          expect(outcome).toEqual({ ok: true, value: "ok" });
        }
        expect(fn).toHaveBeenCalledTimes(calls);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
