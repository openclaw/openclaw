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

type PendingDictation = { sessionKey: string; agentId?: string; host: ChatHost; text: string };
const pending = new WeakMap<object, Map<string, PendingDictation>>();

export function trackDictationTurn(
  host: ChatHost,
  runId: string,
  sessionKey: string,
  agentId: string | undefined,
  text: string,
) {
  const turn = { host, sessionKey, agentId, text };
  const turns = pending.get(host) ?? new Map<string, PendingDictation>();
  pending.set(host, turns);
  turns.set(runId, turn);
  return (acceptedRunId?: string) => {
    if (turns.get(runId) !== turn) {
      return;
    }
    turns.delete(runId);
    if (acceptedRunId) {
      turns.set(acceptedRunId, turn);
    }
  };
}

export function settleDictationTurn(owner: object, runId: string, failed: boolean) {
  const turns = pending.get(owner);
  const turn = turns?.get(runId);
  if (!turn) {
    return;
  }
  turns?.delete(runId);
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
