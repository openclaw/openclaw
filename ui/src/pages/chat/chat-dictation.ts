import { dictationAudioConsent } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { setChatError } from "./chat-history-state.ts";
import type { ChatHost } from "./chat-send-contract.ts";

export type DictationAudio = { wavBase64: string; consent: AbortSignal };

export async function supportsDictationAudio(host: ChatHost, sessionKey: string, agentId?: string) {
  const consent = dictationAudioConsent();
  if (!consent || !host.client) {
    return false;
  }
  try {
    const result = await host.client.request<{ supported: boolean }>("chat.dictationSupport", {
      sessionKey,
      ...(agentId ? { agentId } : {}),
    });
    return result?.supported === true && dictationAudioConsent() === consent;
  } catch {
    return false;
  }
}

const pending = new WeakMap<
  object,
  { runId: string; sessionKey: string; agentId?: string; host: ChatHost; text: string }
>();

export function trackDictationTurn(
  host: ChatHost,
  runId: string,
  sessionKey: string,
  agentId: string | undefined,
  text: string,
) {
  const turn = { host, runId, sessionKey, agentId, text };
  pending.set(host, turn);
  return (acceptedRunId?: string) => {
    if (pending.get(host) !== turn) {
      return;
    }
    if (acceptedRunId) {
      turn.runId = acceptedRunId;
    } else {
      pending.delete(host);
    }
  };
}

export function settleDictationTurn(owner: object, runId: string, failed: boolean) {
  const turn = pending.get(owner);
  if (!turn || turn.runId !== runId) {
    return;
  }
  pending.delete(owner);
  const { host, sessionKey, agentId, text } = turn;
  if (!failed || !visibleSessionMatches(host, sessionKey, agentId)) {
    return;
  }
  if (
    host.canRestoreComposer?.() &&
    !host.chatMessage &&
    !host.chatAttachments.length &&
    !host.chatReplyTarget &&
    !host.chatGoalDraftMode
  ) {
    host.chatMessage = text;
    host.composerDraftChanged?.();
  }
  setChatError(host, t("chat.sendErrors.dictationResend"));
}
