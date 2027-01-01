import { afterEach, describe, expect, it, vi } from "vitest";
import { makeStallingStream } from "../providers/provider-stream.test-support.js";
import { readProviderErrorSnippet } from "./transport-utils.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("Anthropic Messages error snippet cancellation", () => {
  it.each(["byte limit", "idle timeout"] as const)(
    "settles the %s outcome without waiting for response cancellation",
    async (boundary) => {
      vi.useFakeTimers();
      const cancellation = Promise.withResolvers<void>();
      const timeoutError = new Error(
        "Anthropic Messages error response stalled: no data received for 10000ms",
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
        await vi.advanceTimersByTimeAsync(boundary === "idle timeout" ? 10_000 : 0);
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
