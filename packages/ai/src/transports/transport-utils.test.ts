import { afterEach, describe, expect, it, vi } from "vitest";
import { makeStallingStream } from "../providers/provider-stream.test-support.js";
import { readProviderErrorSnippet } from "./transport-utils.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("Anthropic Messages error snippet cancellation", () => {
  it.each([
    { boundary: "byte limit", configured: undefined, expected: 0 },
    { boundary: "idle timeout", configured: undefined, expected: 10_000 },
    { boundary: "idle timeout", configured: -1, expected: 10_000 },
    { boundary: "idle timeout", configured: 17, expected: 17 },
    { boundary: "idle timeout", configured: 20_000, expected: 20_000 },
  ])(
    "settles $boundary at $expected ms without waiting for response cancellation",
    async ({ boundary, configured, expected }) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ "ai.provider-error-body-idle": configured }),
      );
      vi.useFakeTimers();
      const cancellation = Promise.withResolvers<void>();
      const timeoutError = new Error(
        `Anthropic Messages error response stalled: no data received for ${expected}ms`,
      );
      let cancelStarted = false;
      let cancelReason: unknown;
      const body = makeStallingStream(
        boundary === "byte limit" ? [new TextEncoder().encode("a".repeat(8194))] : [],
        (reason) => {
          cancelStarted = true;
          cancelReason = reason;
          return cancellation.promise;
        },
      );
      const response = new Response(body);
      let outcome: { value?: string; error?: unknown } | undefined;
      const pending = readProviderErrorSnippet(response, "Anthropic Messages").then(
        (value) => {
          outcome = { value };
        },
        (error: unknown) => {
          outcome = { error };
        },
      );

      try {
        if (expected > 0) {
          await vi.advanceTimersByTimeAsync(expected - 1);
          expect(outcome).toBeUndefined();
        }
        await vi.advanceTimersByTimeAsync(expected > 0 ? 1 : 0);
        expect(outcome).toEqual(
          boundary === "byte limit" ? { value: `${"a".repeat(8192)}…` } : { error: timeoutError },
        );
        expect(cancelStarted).toBe(true);
        expect(response.body?.locked).toBe(false);
        if (boundary === "idle timeout") {
          expect(cancelReason).toBe(outcome?.error);
        }
      } finally {
        cancellation.resolve();
        await vi.runAllTimersAsync();
        await pending;
      }
    },
  );
});

describe("readProviderErrorSnippet UTF-8 truncation", () => {
  it.each([
    ["drops incomplete 3-byte UTF-8 at 8 KiB", `${"a".repeat(8191)}€tail`, `${"a".repeat(8191)}…`],
    ["drops incomplete 4-byte UTF-8 at 8 KiB", `${"a".repeat(8190)}😀tail`, `${"a".repeat(8190)}…`],
    ["keeps complete UTF-8 ending at 8 KiB", `${"a".repeat(8189)}€tail`, `${"a".repeat(8189)}€…`],
    [
      "returns undefined when only split UTF-8 follows spaces",
      `${" ".repeat(8191)}€tail`,
      undefined,
    ],
    ["preserves U+FFFD for non-truncated invalid UTF-8", new Uint8Array([0x61, 0xe2]), "a\uFFFD"],
  ])("%s", async (_name, body, expected) => {
    await expect(readProviderErrorSnippet(new Response(body), "Anthropic Messages")).resolves.toBe(
      expected,
    );
  });
});
