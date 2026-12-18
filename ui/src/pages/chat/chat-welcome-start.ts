import { formatUiError } from "../../lib/format-error.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { getAcceptedChatHistorySession } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";

type WelcomeState = Parameters<typeof loadChatHistory>[0] &
  Parameters<typeof captureChatConnectionOwner>[0] &
  Parameters<typeof getAcceptedChatHistorySession>[0] & {
    setRecoverableChatError: (message: string, error: unknown) => void;
  };

const targets = new WeakMap<object, () => boolean>();

export function startPresentedWelcome(
  state: WelcomeState,
  attached: () => boolean,
  presented: () => boolean,
): void {
  const client = state.client;
  if (
    !client ||
    !attached() ||
    !presented() ||
    document.visibilityState === "hidden" ||
    state.chatMessages.length ||
    targets.get(state)?.()
  ) {
    return;
  }
  const session = getAcceptedChatHistorySession(state);
  if (!session || session.key !== state.sessionKey) {
    return;
  }
  const ownsConnection = captureChatConnectionOwner(state);
  const isCurrent = () =>
    attached() &&
    ownsConnection() &&
    state.sessionKey === session.key &&
    state.currentSessionId === session.sessionId;
  targets.set(state, isCurrent);
  void client
    .request<{ started: boolean }>(
      "openclaw.setup.welcome.start",
      { sessionKey: session.key },
      { timeoutMs: null },
    )
    .then(async ({ started }) => {
      if (started && isCurrent()) {
        await loadChatHistory(state, { supersedeInFlight: true });
      }
    })
    .catch((error: unknown) => {
      if (isCurrent()) {
        state.setRecoverableChatError(formatUiError(error), error);
      }
    });
}
