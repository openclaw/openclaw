import { GrammyError } from "grammy";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import { describe, expect, it } from "vitest";
import {
  isMediaSizeLimitError,
  isPermanentTelegramMediaHydrationError,
  TelegramBotApiFileTooLargeError,
} from "./bot-handlers.media.js";

describe("isMediaSizeLimitError", () => {
  it.each([
    {
      name: "content-length limit",
      error: new MediaFetchError("max_bytes", "content length 11 exceeds maxBytes 10"),
      expected: true,
    },
    {
      name: "Telegram Bot API file limit",
      error: new TelegramBotApiFileTooLargeError(new Error("Bad Request: file is too big")),
      expected: true,
    },
    {
      name: "legacy untyped size error",
      error: new Error("media exceeds 20 MB limit"),
      expected: true,
    },
    {
      name: "fetch failure with misleading size text",
      error: new MediaFetchError("fetch_failed", "media exceeds 20 MB limit"),
      expected: false,
    },
    {
      name: "HTTP failure with misleading size text",
      error: new MediaFetchError("http_error", "media exceeds 20 MB limit", { status: 500 }),
      expected: false,
    },
  ])("classifies $name by its authoritative error code", ({ error, expected }) => {
    expect(isMediaSizeLimitError(error)).toBe(expected);
  });
});

describe("isPermanentTelegramMediaHydrationError", () => {
  it.each([
    {
      name: "Telegram Bot API oversize error",
      error: new TelegramBotApiFileTooLargeError(new Error("Bad Request: file is too big")),
      expected: true,
    },
    {
      name: "max_bytes fetch error",
      error: new MediaFetchError("max_bytes", "content length exceeds maxBytes"),
      expected: true,
    },
    {
      name: "HTTP 400 wrong file_id",
      error: new MediaFetchError("http_error", "getFile failed", {
        status: 400,
        cause: new GrammyError("getFile failed", { ok: false, error_code: 400, description: "Bad Request: wrong file_id" }, "getFile", {}),
      }),
      expected: true,
    },
    {
      name: "HTTP 404 not found",
      error: new MediaFetchError("http_error", "not found", { status: 404 }),
      expected: true,
    },
    {
      name: "HTTP 400 file temporarily unavailable",
      error: new MediaFetchError("http_error", "getFile failed", {
        status: 400,
        cause: new GrammyError(
          "getFile failed",
          { ok: false, error_code: 400, description: "Bad Request: file is temporarily unavailable" },
          "getFile",
          {},
        ),
      }),
      expected: false,
    },
    {
      name: "HTTP 408 request timeout",
      error: new MediaFetchError("http_error", "timeout", { status: 408 }),
      expected: false,
    },
    {
      name: "HTTP 429 rate limit",
      error: new MediaFetchError("http_error", "too many requests", { status: 429 }),
      expected: false,
    },
    {
      name: "HTTP 502 bad gateway",
      error: new MediaFetchError("http_error", "bad gateway", { status: 502 }),
      expected: false,
    },
    {
      name: "network fetch_failed",
      error: new MediaFetchError("fetch_failed", "ETIMEDOUT"),
      expected: false,
    },
    {
      name: "media budget expiry",
      error: new Error("Telegram media budget for this message ran out"),
      expected: false,
    },
  ])("classifies $name", ({ error, expected }) => {
    expect(isPermanentTelegramMediaHydrationError(error)).toBe(expected);
  });
});
