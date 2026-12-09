import { describe, expect, it } from "vitest";
import {
  coerceErrorMessage,
  formatErrorMessage,
  formatErrorMessageWithCauses,
  toErrorObject,
  toStringifiedError,
} from "../../scripts/lib/error-format.mts";

describe("formatErrorMessageWithCauses", () => {
  it("renders the nested transport cause attached by a read owner", () => {
    const transport = new Error("getaddrinfo ENOTFOUND registry.npmjs.org");
    const readback = new TypeError("fetch failed", { cause: transport });
    const failure = new Error(
      "https://registry.npmjs.org/openclaw: readback failed. Retry readback, not publication.",
      { cause: readback },
    );

    expect(formatErrorMessageWithCauses(failure)).toBe(
      "https://registry.npmjs.org/openclaw: readback failed. Retry readback, not publication.\n" +
        "Caused by: fetch failed\n" +
        "Caused by: getaddrinfo ENOTFOUND registry.npmjs.org",
    );
  });

  it("renders the first eight causes even when distinct errors share a message", () => {
    const messages = ["request", "retry", "retry", "four", "five", "six", "seven", "eight", "nine"];
    const failure = messages.reduceRight<unknown>(
      (cause, message) => new Error(message, { cause }),
      "transport",
    );

    expect(formatErrorMessageWithCauses(failure)).toBe(messages.slice(0, 8).join("\nCaused by: "));
  });

  it("stops when a nonadjacent error identity repeats", () => {
    const first = new Error("retry");
    const second = new Error("retry", { cause: first });
    first.cause = second;
    const outer = new Error("outer", { cause: first });

    expect(formatErrorMessageWithCauses(outer)).toBe("outer\nCaused by: retry\nCaused by: retry");
  });

  it("bounds cyclic cause chains", () => {
    const failure = new Error("outer");
    failure.cause = failure;

    expect(formatErrorMessageWithCauses(failure)).toBe("outer");
  });
});

describe("script error coercion", () => {
  it("keeps an existing Error and distinguishes its raw and display messages", () => {
    const failure = new TypeError("", { cause: 0 });

    expect(coerceErrorMessage(failure)).toBe("");
    expect(formatErrorMessage(failure)).toBe("TypeError");
    expect(formatErrorMessageWithCauses(failure)).toBe("TypeError\nCaused by: 0");
    expect(toStringifiedError(failure)).toBe(failure);
    expect(toErrorObject(failure, "fallback")).toBe(failure);
  });

  it("preserves a structured failure's fields and cause for its caller", () => {
    const detail = { code: "EPIPE", status: 7 };
    const wrapped = toErrorObject(detail, "pipe closed");

    expect(wrapped).toBeInstanceOf(Error);
    expect(wrapped).toMatchObject({ message: "pipe closed", code: "EPIPE", status: 7 });
    expect(wrapped.cause).toBe(detail);
    expect(toStringifiedError(detail).message).toBe("[object Object]");
  });
});
