import { describe, expect, it, vi } from "vitest";
import type { InputRichBlock } from "./rich-block-model.js";
import {
  isTelegramEmptyContentError,
  splitTelegramPlainTextDeliveryChunks,
  withTelegramPlainFallback,
} from "./rich-plain-fallback.js";

const fallbackCases = [
  ["Bad Request: RICH_MESSAGE_URL_INVALID", "rich-entity-invalid", undefined],
  ["Bad Request: RICH_MESSAGE_BLOCKS_TOO_MANY", "rich-structure-invalid", undefined],
  ["Bad Request: RICH_MESSAGE_CONTENT_REQUIRED", "rich-content-required", "empty-content"],
  ["Bad Request: rich message must be non-empty", "rich-content-required", "empty-content"],
  ["Bad Request: can't parse entities: unsupported tag", "html-parse", "html-parse"],
  ["Bad Request: message text is empty", undefined, "empty-content"],
  ["read ECONNRESET", undefined, undefined],
] as const;

function attempt(
  kind: "rich" | "html",
  message: string | Error,
  plainText: string,
  options?: { limit?: number; richBlocks?: InputRichBlock[] },
) {
  const error = typeof message === "string" ? new Error(message) : message;
  const warn = vi.fn();
  const sendFormatted = vi.fn(async () => {
    throw error;
  });
  const sendPlain = vi.fn(async () => "plain");
  const run = withTelegramPlainFallback({
    kind,
    context: "test send",
    plainText,
    ...options,
    warn,
    sendFormatted,
    sendPlain,
  });
  return { error, warn, sendFormatted, sendPlain, run };
}

describe("withTelegramPlainFallback", () => {
  it.each(
    (["rich", "html"] as const).flatMap((kind) =>
      fallbackCases.map(
        ([message, richTrigger, htmlTrigger]) =>
          [kind, message, kind === "rich" ? richTrigger : htmlTrigger] as const,
      ),
    ),
  )("classifies %s %s consistently", async (kind, message, trigger) => {
    const { error, warn, sendFormatted, sendPlain, run } = attempt(kind, message, "fallback body", {
      limit: 8,
    });
    expect(sendFormatted).toHaveBeenCalledTimes(1);

    if (!trigger) {
      await expect(run).rejects.toBe(error);
      expect(sendPlain).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      return;
    }

    await expect(run).resolves.toBe("plain");
    expect(sendPlain).toHaveBeenCalledWith(
      { plainText: "fallback body", chunks: ["fallback", " body"] },
      "test send-plain",
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      `telegram test send degrade=plain-fallback:${trigger}: ${message}`,
    );
  });

  const fetchError = {
    method: "sendRichMessage",
    error_code: 400,
    description: "Bad Request: failed to get HTTP URL content",
  };
  it.each([
    ["html", fetchError],
    ["rich", { ...fetchError, method: "editMessageText" }],
    ["rich", { ...fetchError, description: "Bad Request: CHAT_WRITE_FORBIDDEN" }],
    ["rich", { ...fetchError, error_code: 429 }],
    ["rich", { ...fetchError, error_code: 502 }],
    ["rich", { code: "ETIMEDOUT" }],
  ] as const)("does not resend %s on a lookalike URL error %j", async (kind, fields) => {
    const error = Object.assign(new Error(fetchError.description), fields);
    const media = "https://example.com/photo.jpg";
    const { run, sendPlain, warn } = attempt(kind, error, media, {
      richBlocks: [{ type: "photo", photo: { type: "photo", media } }],
    });
    await expect(run).rejects.toBe(error);
    expect(sendPlain).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("rethrows when the only fallback would reveal a bot token", async () => {
    const media = `https://api.telegram.org/file/bot123456:${"x".repeat(32)}/photo.jpg`;
    const error = Object.assign(new Error(fetchError.description), fetchError);
    const { run, sendPlain, warn } = attempt("rich", error, media, {
      richBlocks: [{ type: "photo", photo: { type: "photo", media } }],
    });
    await expect(run).rejects.toBe(error);
    expect(sendPlain).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "rich" as const, message: "Bad Request: RICH_MESSAGE_URL_INVALID" },
    { kind: "rich" as const, message: "Bad Request: rich message must be non-empty" },
    { kind: "html" as const, message: "Bad Request: message text is empty" },
  ])("rethrows $kind failures when plain text is empty", async ({ kind, message }) => {
    const { error, warn, sendPlain, run } = attempt(kind, message, " \n");
    await expect(run).rejects.toBe(error);
    expect(sendPlain).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("isTelegramEmptyContentError", () => {
  it.each([
    "Bad Request: message text is empty",
    "Bad Request: text must be non-empty",
    "Bad Request: RICH_MESSAGE_CONTENT_REQUIRED",
    "Bad Request: rich message must be non-empty",
  ])("recognizes %s", (message) => {
    expect(isTelegramEmptyContentError(new Error(message))).toBe(true);
  });

  it("does not hide unrelated bad requests", () => {
    expect(isTelegramEmptyContentError(new Error("Bad Request: content rejected"))).toBe(false);
  });
});

describe("splitTelegramPlainTextDeliveryChunks", () => {
  it("retains first-piece indentation and removes blank delivery pieces", () => {
    expect(splitTelegramPlainTextDeliveryChunks("  ab    cd  ", 4)).toEqual(["  ab", "cd"]);
  });

  it("returns no delivery pieces for whitespace-only text", () => {
    expect(splitTelegramPlainTextDeliveryChunks(" \n\t".repeat(10), 4)).toEqual([]);
  });
});
