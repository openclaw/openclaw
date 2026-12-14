import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import { describe, expect, it, vi } from "vitest";
import {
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
    const recorded: string[] = [];
    const send = vi.fn(async (input: MatrixAttachmentSendInput) => {
      calls.push(input);
      if (input.missingAttachmentNotice) {
        throw createChannelPartialDeliveryError(new MatrixMissingAttachmentError(), {
          ...partialResult("$notice"),
        });
      }
      if (input.index === 0) {
        throw new MediaFetchError("http_error", "missing", { status: 404 });
      }
      return { messageId: `$file${input.index}` };
    });

    const { missingAttachmentError } = await sendMatrixAttachmentSequence({
      text: "",
      mediaUrls: ["missing.pdf", "a.pdf", "b.pdf"],
      hasVisibleResult: () => recorded.length > 0,
      send,
      record: (result) => {
        recorded.push(
          "messageId" in result ? result.messageId : (result.messageIds?.[0] ?? "unknown"),
        );
      },
    });

    expect(missingAttachmentError).toBeInstanceOf(MatrixMissingAttachmentError);
    expect(calls.map((call) => [call.index, call.missingAttachmentNotice ?? false])).toEqual([
      [0, false],
      [1, false],
      [0, true],
      [2, false],
    ]);
    expect(recorded).toEqual(["$file1", "$notice", "$file2"]);
  });

  it("sends no notice when every attachment is missing and there is no text", async () => {
    const failure = new MediaFetchError("http_error", "missing", { status: 404 });
    const send = vi.fn(async () => {
      throw failure;
    });

    await expect(
      sendMatrixAttachmentSequence({
        text: "",
        mediaUrls: ["a.pdf", "b.pdf"],
        hasVisibleResult: () => false,
        send,
      }),
    ).rejects.toBe(failure);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("notices a single missing attachment when preview text is already visible", async () => {
    const calls: MatrixAttachmentSendInput[] = [];
    const send = vi.fn(async (input: MatrixAttachmentSendInput) => {
      calls.push(input);
      if (input.missingAttachmentNotice) {
        throw createChannelPartialDeliveryError(new MatrixMissingAttachmentError(), {
          ...partialResult("$notice"),
        });
      }
      throw new MediaFetchError("http_error", "missing", { status: 404 });
    });

    const { missingAttachmentError } = await sendMatrixAttachmentSequence({
      text: "",
      mediaUrls: ["missing.pdf"],
      textAlreadyVisible: true,
      hasVisibleResult: () => false,
      send,
    });

    expect(missingAttachmentError).toBeInstanceOf(MatrixMissingAttachmentError);
    expect(calls.map((call) => call.missingAttachmentNotice ?? false)).toEqual([false, true]);
  });

  it("stops on a non-404 partial failure and preserves its cause and accepted result", async () => {
    const failure = new Error("send failed");
    const recorded: unknown[] = [];
    const send = vi.fn(async () => {
      throw createChannelPartialDeliveryError(failure, { ...partialResult("$a") });
    });

    await expect(
      sendMatrixAttachmentSequence({
        text: "caption",
        mediaUrls: ["a.pdf", "b.pdf"],
        hasVisibleResult: () => recorded.length > 0,
        send,
        record: (result) => recorded.push(result),
      }),
    ).rejects.toBe(failure);
    expect(send).toHaveBeenCalledOnce();
    expect(recorded).toMatchObject([{ messageIds: ["$a"] }]);
  });
});
