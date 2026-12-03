import { t } from "../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import type { ChatNativeRecoveryResume } from "./chat-native-recovery.types.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";

registerChatSessionEnglish();

export async function resumeNativeRecovery({
  state,
  client,
  selectedKey,
  isCurrentAgent,
  target,
}: ChatNativeRecoveryResume) {
  const { sessionKey, agentId, sessionId, runId } = target;
  const isCurrent = () =>
    isCurrentAgent() &&
    state.client === client &&
    state.sessionKey === selectedKey &&
    selectedChatSessionRow(state)?.sessionId === sessionId;
  if (!isCurrent() || selectedChatSessionRow(state)?.nativeRecoveryHeldRunId !== runId) {
    return;
  }
  try {
    const response = await client.request<{ queueReleased: boolean }>(
      "sessions.nativeRecovery.resume",
      target,
      // The durable FIFO may need to finish earlier turns before admitting the original inputs.
      { timeoutMs: null },
    );
    if (isCurrent() && !response.queueReleased) {
      state.lastError = t("chat.nativeRecovery.queued");
    }
  } catch {
    if (isCurrent()) {
      state.lastError = t("chat.nativeRecovery.unconfirmed");
    }
  } finally {
    if (isCurrent()) {
      const reconcile = state.sessions.captureReconcile();
      const refreshed = await state.sessions
        .describe({ key: sessionKey, agentId }, { client, refresh: true })
        .catch(() => undefined);
      const current = refreshed?.session;
      if (current && isCurrent() && current.sessionId === sessionId) {
        reconcile({
          ...current,
          nativeRecoveryHeldRunId: current.nativeRecoveryHeldRunId ?? null,
        });
      }
    }
  }
}
