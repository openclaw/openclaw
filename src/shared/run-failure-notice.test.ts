import { describe, expect, it } from "vitest";
import { readRunFailureCause, readRunFailureNotice } from "./run-failure-notice.js";

describe("desktop failure detail", () => {
  const readDesktop = (message: unknown) => readRunFailureNotice(message, { audience: "desktop" });
  const message = {
    openclawRunError: {
      runId: "failed-run",
      summary: "Your request couldn't be completed.",
      desktopSummary: "OpenClaw storage is busy. Check its status before retrying.",
    },
  };

  it("keeps the shared summary unless the desktop viewer opts in", () => {
    expect(readRunFailureNotice(message)?.summary).toBe(message.openclawRunError.summary);
    expect(readDesktop(message)?.summary).toBe(message.openclawRunError.desktopSummary);
  });

  it("decodes only the shared provider excerpt for plain-text readers", () => {
    const read = (summary: string, desktopSummary?: string) => {
      const receipt = { openclawRunError: { runId: "failed-run", summary, desktopSummary } };
      expect(readRunFailureNotice(receipt)?.summary).toBe(summary);
      return readDesktop(receipt)?.summary;
    };
    const markdown = String.raw`LLM request rejected: Invalid \[model\] at C\:\\models\\v1\.2\.`;
    const literal = String.raw`LLM request rejected: Invalid [model] at C:\models\v1.2.`;
    expect(read(markdown)).toBe(literal);
    expect(read(literal)).toBe(literal);
    const override = String.raw`Check \\fileserver\share and regex \.`;
    expect(read(markdown, override)).toBe(override);
    expect(read(override)).toBe(override);
  });

  it.each([undefined, "", "  ", 42, {}])("ignores invalid desktop detail %j", (desktopSummary) => {
    expect(
      readDesktop({ openclawRunError: { ...message.openclawRunError, desktopSummary } })?.summary,
    ).toBe(message.openclawRunError.summary);
  });

  it("does not turn an ordinary message into a failure notice", () => {
    expect(readDesktop({ content: "hello", desktopSummary: "internal detail" })).toBeUndefined();
  });
});

// Persisted notices and live terminal errors share this bounded projection.
it("retains a known usage reset but not invalid or unrelated timestamps", () => {
  const rateLimitResetAt = Date.now() + 180_000;
  expect(
    readRunFailureCause({ provider: "fixture", failoverReason: "rate_limit", rateLimitResetAt }),
  ).toMatchObject({ rateLimitResetAt });
  for (const reset of [Infinity, Number.NaN, 9e15, "tomorrow"]) {
    expect(
      readRunFailureCause({
        provider: "fixture",
        failoverReason: "rate_limit",
        rateLimitResetAt: reset,
      }),
    ).not.toHaveProperty("rateLimitResetAt");
  }
  expect(
    readRunFailureCause({ provider: "fixture", failoverReason: "auth", rateLimitResetAt }),
  ).not.toHaveProperty("rateLimitResetAt");
});
