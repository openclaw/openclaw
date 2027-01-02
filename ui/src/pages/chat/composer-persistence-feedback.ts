import { t } from "../../i18n/index.ts";

export function chatComposerDraftStorageError(): string {
  return t("chat.queue.draftStorageFailed");
}

// Storage policy refusing an oversized draft is not a database failure; say which one happened.
export function chatComposerDraftSizeError(): string {
  return t("chat.queue.draftSizeExceeded");
}

export type ChatComposerDraftStorageFailure = "save" | "restore" | "payload-too-large";

export function chatComposerDraftErrorMessage(reason?: ChatComposerDraftStorageFailure): string {
  if (reason === "restore") {
    return t("chat.outboxRecoveryStorageFailed");
  }
  return reason === "payload-too-large"
    ? chatComposerDraftSizeError()
    : chatComposerDraftStorageError();
}

export function reportChatComposerDraftStorageError(
  host: {
    lastError?: string | null;
    chatError?: string | null;
  },
  operation: ChatComposerDraftStorageFailure = "save",
): void {
  const message = chatComposerDraftErrorMessage(operation);
  host.lastError = message;
  host.chatError = message;
}
