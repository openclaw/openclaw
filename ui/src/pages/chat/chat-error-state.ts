import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";

/** Presentation-only marker set by the boundary that refuses an expected action. */
export const EXPECTED_CHAT_REFUSAL = Symbol("expected-chat-refusal");

export type ChatErrorState = ReturnType<typeof createChatErrorState>;

export function createChatErrorState() {
  let lastError: { message: string | null; detail?: unknown } = { message: null };
  let historyCapacityError: typeof lastError | undefined;
  let chatError: { message: string | null; detail?: unknown } = { message: null };
  let render: (() => void) | undefined;
  const publish = () => {
    render?.();
  };
  return {
    readErrors: () => ({
      lastError: lastError.message,
      lastErrorDetail: lastError.detail,
      chatError: chatError.message,
    }),
    subscribeErrors(listener: () => void) {
      render = listener;
      return () => {
        render = undefined;
      };
    },
    get lastError() {
      return lastError.message;
    },
    get lastErrorDetail() {
      return lastError.detail;
    },
    set lastError(message: string | null) {
      lastError = { message };
      publish();
    },
    rememberHistoryCapacityError() {
      historyCapacityError = lastError;
    },
    clearHistoryCapacityError() {
      // Capacity belongs to the error, not an overflow packet or its direction.
      // Even an identical later assignment belongs to its new writer.
      if (lastError === historyCapacityError) {
        lastError = { message: null };
        publish();
      }
      historyCapacityError = undefined;
    },
    get chatError() {
      return chatError.message;
    },
    set chatError(message: string | null) {
      chatError = { message };
      publish();
    },
    setRecoverableChatError(message: string, detail?: unknown): () => void {
      const error = {
        message,
        detail:
          detail instanceof GatewayRequestError && detail.gatewayCode === "FORBIDDEN"
            ? EXPECTED_CHAT_REFUSAL
            : detail,
      };
      lastError = chatError = error;
      publish();
      return () => {
        // Every assignment retires ownership, including another writer's identical message.
        let cleared = false;
        if (lastError === error) {
          lastError = { message: null };
          cleared = true;
        }
        if (chatError === error) {
          chatError = { message: null };
          cleared = true;
        }
        if (cleared) {
          publish();
        }
      };
    },
  };
}
