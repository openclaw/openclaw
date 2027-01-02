import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import { describe, expect, it, vi } from "vitest";
import {
  MATRIX_MISSING_ATTACHMENT_NOTICE,
  MatrixMissingAttachmentError,
  sendMatrixAttachmentSequence,
  type MatrixAttachmentSendInput,
} from "./missing-attachment.js";

function partialResult(id: string) {
  return {
    messageIds: [id],
    receipt: {
      platformMessageIds: [id],
      parts: [{ platformMessageId: id, kind: "text" as const, index: 0 }],
      sentAt: 123,
    },
    content: id,
    visibleReplySent: true as const,
  };
}

describe("sendMatrixAttachmentSequence", () => {
  it("continues past a typed missing attachment and notices after the first working file", async () => {
    const calls: MatrixAttachmentSendInput[] = [];
    const send = vi.fn(async (input: MatrixAttachmentSendInput) => {
      calls.push(input);
      if (input.text === MATRIX_MISSING_ATTACHMENT_NOTICE) {
        return { messageId: "$notice" };
      }
      if (input.index === 0) {
        throw new MediaFetchError("http_error", "missing", { status: 404 });
      }
      return { messageId: `$file${input.index}` };
    });

    const outcome = await sendMatrixAttachmentSequence({
      text: "",
      mediaUrls: ["missing.pdf", "a.pdf", "b.pdf"],
      send,
    });

    expect(outcome.cause).toBeInstanceOf(MatrixMissingAttachmentError);
    expect(
      calls.map((call) => [call.index, call.text === MATRIX_MISSING_ATTACHMENT_NOTICE]),
    ).toEqual([
      [0, false],
      [1, false],
      [0, true],
      [2, false],
    ]);
    expect(outcome.acceptedMessageIds).toEqual(["$file1", "$notice", "$file2"]);
  });

  it("sends no notice when every attachment is missing and there is no text", async () => {
    const failure = new MediaFetchError("http_error", "missing", { status: 404 });
    const send = vi.fn(async () => {
      throw failure;
    });

    const outcome = await sendMatrixAttachmentSequence({
      text: "",
      mediaUrls: ["a.pdf", "b.pdf"],
      send,
    });

    expect(outcome.cause).toBe(failure);
    expect(outcome.accepted).toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not flush a deferred notice after an unknown-id success", async () => {
    const calls: MatrixAttachmentSendInput[] = [];
    const failure = new MediaFetchError("http_error", "missing", { status: 404 });
    const send = vi.fn(async (input: MatrixAttachmentSendInput) => {
      calls.push(input);
      if (input.index === 0) {
        throw failure;
      }
      return {
        messageId: "unknown",
        receipt: { platformMessageIds: [], parts: [], sentAt: 123 },
        content: "file",
      };
    });

    const outcome = await sendMatrixAttachmentSequence({
      text: "",
      mediaUrls: ["missing.pdf", "a.pdf"],
      send,
    });

    expect(outcome.cause).toBe(failure);
    expect(outcome.acceptedMessageIds).toEqual([]);
    expect(calls.map((call) => call.text)).toEqual(["", ""]);
  });

  it("flushes a deferred notice once a later file has a concrete id", async () => {
    const calls: MatrixAttachmentSendInput[] = [];
    const send = vi.fn(async (input: MatrixAttachmentSendInput) => {
      calls.push(input);
      if (input.text === MATRIX_MISSING_ATTACHMENT_NOTICE) {
        return { messageId: "$notice" };
      }
      if (input.index === 0) {
        throw new MediaFetchError("http_error", "missing", { status: 404 });
      }
      if (input.index === 1) {
        return {
          messageId: "unknown",
          receipt: { platformMessageIds: [], parts: [], sentAt: 123 },
          content: "file",
        };
      }
      return { messageId: "$file2" };
    });

    const outcome = await sendMatrixAttachmentSequence({
      text: "",
      mediaUrls: ["missing.pdf", "a.pdf", "b.pdf"],
      send,
    });

    expect(outcome.cause).toBeInstanceOf(MatrixMissingAttachmentError);
    expect(
      calls.map((call) => [call.index, call.text === MATRIX_MISSING_ATTACHMENT_NOTICE]),
    ).toEqual([
      [0, false],
      [1, false],
      [2, false],
      [0, true],
    ]);
    expect(outcome.acceptedMessageIds).toEqual(["$file2", "$notice"]);
  });

  it("notices a single missing attachment when preview text is already visible", async () => {
    const calls: MatrixAttachmentSendInput[] = [];
    const send = vi.fn(async (input: MatrixAttachmentSendInput) => {
      calls.push(input);
      if (input.text === MATRIX_MISSING_ATTACHMENT_NOTICE) {
        return { messageId: "$notice" };
      }
      throw new MediaFetchError("http_error", "missing", { status: 404 });
    });

    const outcome = await sendMatrixAttachmentSequence({
      text: "",
      mediaUrls: ["missing.pdf"],
      textAlreadyVisible: true,
      send,
    });

    expect(outcome.cause).toBeInstanceOf(MatrixMissingAttachmentError);
    expect(calls.map((call) => call.text)).toEqual(["", MATRIX_MISSING_ATTACHMENT_NOTICE]);
  });

  it("stops on a non-404 partial failure and preserves its cause and accepted result", async () => {
    const failure = new Error("send failed");
    const send = vi.fn(async () => {
      throw createChannelPartialDeliveryError(failure, { ...partialResult("$a") });
    });

    const outcome = await sendMatrixAttachmentSequence({
      text: "caption",
      mediaUrls: ["a.pdf", "b.pdf"],
      send,
    });

    expect(outcome.cause).toBe(failure);
    expect(outcome.acceptedMessageIds).toEqual(["$a"]);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([null, undefined])("preserves a %s rejection as the terminal cause", async (failure) => {
    const send = vi.fn(async (input: MatrixAttachmentSendInput) => {
      if (input.index === 0) {
        return { messageId: "$a" };
      }
      throw failure;
    });

    const outcome = await sendMatrixAttachmentSequence({
      text: "caption",
      mediaUrls: ["a.pdf", "b.pdf", "c.pdf"],
      send,
    });

    expect(outcome).toHaveProperty("cause", failure);
    expect(outcome.acceptedMessageIds).toEqual(["$a"]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([null, undefined])(
    "preserves a %s cause wrapped in a partial failure",
    async (failure) => {
      const send = vi.fn(async () => {
        throw createChannelPartialDeliveryError(failure, { ...partialResult("$a") });
      });

      const outcome = await sendMatrixAttachmentSequence({
        text: "caption",
        mediaUrls: ["a.pdf", "b.pdf"],
        send,
      });

      expect(outcome).toHaveProperty("cause", failure);
      expect(outcome.acceptedMessageIds).toEqual(["$a"]);
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it("keeps raw 404 terminal and sends no notice when fallback is off", async () => {
    const failure = new MediaFetchError("http_error", "missing", { status: 404 });
    const send = vi.fn(async (input: MatrixAttachmentSendInput) => {
      if (input.index === 0) {
        return { messageId: "$a" };
      }
      throw failure;
    });

    const outcome = await sendMatrixAttachmentSequence({
      text: "caption",
      mediaUrls: ["a.pdf", "missing.pdf", "b.pdf"],
      missingAttachmentFallback: false,
      send,
    });

    expect(outcome.cause).toBe(failure);
    expect(outcome.acceptedMessageIds).toEqual(["$a"]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
