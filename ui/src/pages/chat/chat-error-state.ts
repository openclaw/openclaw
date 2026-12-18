import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";

export type ChatErrorState = ReturnType<typeof createChatErrorState>;

type ErrorSlot = { message: string | null; detail?: unknown; dashboardDefault?: string };

export function createChatErrorState() {
  let lastError: ErrorSlot = { message: null };
  let chatError: ErrorSlot = { message: null };
  let render: (() => void) | undefined;
  const publish = () => {
    render?.();
  };
  const pausedError = () => (lastError.dashboardDefault ? lastError.message : null);
  const clearError = (matches: (error: ErrorSlot) => boolean) => {
    let cleared = false;
    if (matches(lastError)) {
      lastError = { message: null };
      cleared = true;
    }
    if (matches(chatError)) {
      chatError = { message: null };
      cleared = true;
    }
    if (cleared) {
      publish();
    }
  };
  return {
    readErrors: () => ({
      pausedError: pausedError(),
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
    get chatError() {
      return chatError.message;
    },
    set chatError(message: string | null) {
      chatError = { message };
      publish();
    },
    get pausedError() {
      return pausedError();
    },
    clearDashboardDefaultError(key: string) {
      clearError((error) => error.dashboardDefault === key);
    },
    setRecoverableChatError(
      message: string,
      detail?: unknown,
      dashboardDefault?: string,
    ): () => void {
      const error = {
        message,
        dashboardDefault,
        detail:
          detail instanceof GatewayRequestError && detail.gatewayCode === "FORBIDDEN"
            ? undefined
            : detail,
      };
      lastError = chatError = error;
      publish();
      return () => clearError((value) => value === error);
    },
  };
}
