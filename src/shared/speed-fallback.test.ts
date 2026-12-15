import { expect, it, vi } from "vitest";
import {
  isUnsupportedRequestSpeed,
  resolveRequestSpeed,
  runWithSpeedFallback,
} from "./speed-fallback.js";

it("never promotes or loops, even if a native rejection predicate accepts Standard", async () => {
  expect(resolveRequestSpeed("fast", ["ultrafast", "standard"])).toBe("standard");
  const failure = new Error("unsupported service tier");
  const run = vi.fn().mockRejectedValue(failure);
  await expect(
    runWithSpeedFallback({
      provider: "fixture",
      model: "fixture",
      requested: "ultrafast",
      run,
      isRejection: () => true,
    }),
  ).rejects.toBe(failure);
  expect(run.mock.calls.map(([speed]) => speed)).toEqual(["ultrafast", "fast", "standard"]);
});

it("distinguishes unavailable key tiers from bad credentials and aborts", () => {
  expect(
    isUnsupportedRequestSpeed(
      new Error("403 service_tier priority is not allowed for this API key"),
      "fast",
    ),
  ).toBe(true);
  expect(
    isUnsupportedRequestSpeed(
      Object.assign(new Error("service_tier priority is unavailable"), { code: "invalid_api_key" }),
      "fast",
    ),
  ).toBe(false);
  expect(
    isUnsupportedRequestSpeed(
      Object.assign(new Error("service_tier priority is unsupported"), { name: "AbortError" }),
      "fast",
    ),
  ).toBe(false);
});

it("uses structured speed rejection facts but never overrides an unrelated parameter", () => {
  expect(
    isUnsupportedRequestSpeed(
      { status: 400, code: "service_tier_not_allowed", message: "Denied" },
      "fast",
    ),
  ).toBe(true);
  expect(
    isUnsupportedRequestSpeed(
      { status: 400, param: "response_format", message: "priority is unsupported" },
      "fast",
    ),
  ).toBe(false);
  expect(
    isUnsupportedRequestSpeed(
      {
        status: 400,
        errorBody: JSON.stringify({ error: { param: "response_format" } }),
        message: "priority is unsupported",
      },
      "fast",
    ),
  ).toBe(false);
});

it("does not retry cancellation between two tier attempts", async () => {
  const controller = new AbortController();
  const failure = new Error("service_tier priority is not supported");
  const run = vi.fn(async () => {
    controller.abort();
    throw failure;
  });
  await expect(
    runWithSpeedFallback({
      provider: "fixture",
      model: "fixture",
      requested: "fast",
      signal: controller.signal,
      run,
    }),
  ).rejects.toBe(failure);
  expect(run).toHaveBeenCalledTimes(1);
});
