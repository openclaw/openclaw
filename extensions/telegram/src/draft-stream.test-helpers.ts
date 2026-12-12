// Telegram helper module supports draft stream helpers behavior.
import { vi } from "vitest";
import type { TelegramDraftPreview } from "./draft-stream-message.js";
import type { TelegramDraftStream } from "./draft-stream.js";

type TestDraftStream = {
  [K in keyof TelegramDraftStream]: ReturnType<typeof vi.fn<TelegramDraftStream[K]>>;
} & { setMessageId: (value: number | undefined) => void };

export function createTestDraftStream(params?: { messageId?: number }): TestDraftStream {
  let messageId = params?.messageId;
  let lastDeliveredText = "";
  const update = vi.fn().mockImplementation((text: string) => {
    lastDeliveredText = text.trimEnd();
  });
  return {
    update,
    updateLazy: vi.fn().mockImplementation((resolveText: () => string | undefined) => {
      const text = resolveText();
      if (text !== undefined) {
        update(text);
      }
    }),
    updatePreview: vi.fn().mockImplementation((preview: TelegramDraftPreview) => {
      lastDeliveredText = preview.text.trimEnd();
    }),
    flush: vi.fn().mockResolvedValue(undefined),
    waitForInFlight: vi.fn().mockResolvedValue(undefined),
    messageId: vi.fn().mockImplementation(() => messageId),
    lastDeliveredText: vi.fn().mockImplementation(() => lastDeliveredText),
    isStopped: vi.fn().mockReturnValue(false),
    currentMessageSnapshot: vi
      .fn()
      .mockImplementation(() =>
        messageId != null && lastDeliveredText
          ? { text: lastDeliveredText, sourceText: lastDeliveredText }
          : undefined,
      ),
    clear: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    discard: vi.fn().mockResolvedValue(undefined),
    forceNewMessage: vi.fn(),
    rotateToNewMessageDeferringDelete: vi.fn(),
    retireSupersededPreviews: vi.fn(),
    sendMayHaveLanded: vi.fn().mockReturnValue(false),
    remainingFinalContent: vi.fn().mockReturnValue(undefined),
    hasConsumedReplyTarget: vi.fn().mockReturnValue(false),
    setMessageId: (value: number | undefined) => {
      messageId = value;
    },
  };
}
