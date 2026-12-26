import type { TalkConfigResult, TalkVoiceChangeEvent } from "@openclaw/gateway-protocol";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { loadSettings, patchSettings } from "../../../app/settings.ts";
import { t } from "../../../i18n/index.ts";
import { readChatThreadMessageIdentity } from "../../../lib/chat/history-message-identity.ts";
import { formatUiError, formatUiExternalText } from "../../../lib/format-error.ts";
import type { GatewaySpeechPlayback } from "../../../lib/speech-playback.ts";
import { talkProgressRunId } from "../chat-assistant-reply.ts";
import type { ChatRealtimeState, stopChatRealtimeTalk } from "../chat-realtime.ts";
import { displayChatHistory } from "../chat-thread-facts.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { createTranscriptMemo } from "../components/chat-transcript-memo.ts";
import { RealtimeTalkSelectedMicrophoneError } from "./capture.ts";
import type { TalkChimePreferences } from "./chimes.ts";
import { carryTalkPlacements } from "./conversation-state.ts";
import {
  bindEndedTalkPlacement,
  orderRealtimeTalkConversation,
  updateRealtimeTalkConversation,
} from "./conversation.ts";
import { discoverRealtimeTalkCameras } from "./input.ts";
import { RealtimeTalkSession } from "./session.ts";
import type { SplitTalkOptions } from "./split.ts";
import { RealtimeTalkVoiceSelection } from "./voice-selection.ts";

const captionHistory = createTranscriptMemo<readonly unknown[]>();

function talkCaptionAnchor(
  history: unknown[],
  activeRunId: string | null,
): string | null | undefined {
  // Late activity can save last but display above an existing reply.
  const messages = captionHistory(history, [], () => displayChatHistory({ messages: history }));
  let end = messages.length;
  const progress = talkProgressRunId(messages.at(-1));
  if (progress && progress === activeRunId) {
    do {
      end--;
    } while (end > 0 && talkProgressRunId(messages[end - 1]) === progress);
  }
  for (let index = end - 1; index >= 0; index -= 1) {
    const id = persistedMessageEntryId(messages[index]);
    if (id) {
      return id;
    }
    // A pending typed turn is already on screen. Leave later speech at the
    // end instead of placing it after the message above that turn.
    if (readChatThreadMessageIdentity(messages[index])?.role === "user") {
      return undefined;
    }
  }
  return end ? undefined : null;
}

const talkStatusIsError = (state: ChatRealtimeState) =>
  state.realtimeTalk.snapshot.realtimeTalkStatus === "error";
const persistCameraPreference = (state: ChatRealtimeState, enabled: boolean) => {
  state.settings = patchSettings({ talkCameraAutoEnable: enabled });
};
const showCameraError = (state: ChatRealtimeState, error: unknown) => {
  state.realtimeTalk.update({
    realtimeTalkDetail: formatUiError(error),
    realtimeTalkCameraError: true,
  });
};
async function refreshCameraDevices(state: ChatRealtimeState, session: RealtimeTalkSession) {
  const result = await discoverRealtimeTalkCameras(() => false);
  if (state.realtimeTalk.snapshot.realtimeTalkSession === session) {
    state.realtimeTalk.update({ realtimeTalkCameraDevices: result.devices });
  }
}

export async function setRealtimeTalkCameraEnabled(
  state: ChatRealtimeState,
  enabled: boolean,
  options: { disableAutoEnableOnFailure?: boolean } = {},
) {
  const session = state.realtimeTalk.snapshot.realtimeTalkSession;
  if (
    !session ||
    !state.realtimeTalk.snapshot.realtimeTalkVideoCapable ||
    state.realtimeTalk.snapshot.realtimeTalkVideoPending ||
    talkStatusIsError(state)
  ) {
    return;
  }
  state.realtimeTalk.update({
    realtimeTalkVideoPending: true,
    realtimeTalkCameraError: false,
    realtimeTalkDetail: null,
  });
  if (!enabled) {
    persistCameraPreference(state, false);
  }
  try {
    if (enabled) {
      await session.switchCamera(loadSettings().realtimeTalkVideoDeviceId);
    }
    await session.setVideoEnabled(enabled);
  } catch (error) {
    if (state.realtimeTalk.snapshot.realtimeTalkSession !== session || talkStatusIsError(state)) {
      return;
    }
    if (options.disableAutoEnableOnFailure) {
      persistCameraPreference(state, false);
    }
    state.realtimeTalk.update({
      realtimeTalkVideoStream: null,
    });
    showCameraError(state, error);
  } finally {
    if (state.realtimeTalk.snapshot.realtimeTalkSession === session) {
      state.realtimeTalk.update({
        realtimeTalkVideoPending: false,
      });
    }
  }
}

export async function switchRealtimeTalkCamera(state: ChatRealtimeState) {
  const session = state.realtimeTalk.snapshot.realtimeTalkSession;
  const stream = state.realtimeTalk.snapshot.realtimeTalkVideoStream;
  const devices = state.realtimeTalk.snapshot.realtimeTalkCameraDevices;
  if (
    !session ||
    !stream ||
    devices.length < 2 ||
    state.realtimeTalk.snapshot.realtimeTalkVideoPending
  ) {
    return;
  }
  const activeDeviceId =
    stream.getVideoTracks()[0]?.getSettings?.().deviceId?.trim() ||
    loadSettings().realtimeTalkVideoDeviceId?.trim();
  const activeIndex = devices.findIndex((device) => device.deviceId === activeDeviceId);
  const nextDevice = devices[(activeIndex + 1) % devices.length];
  if (!nextDevice) {
    return;
  }

  state.realtimeTalk.update({
    realtimeTalkVideoPending: true,
    realtimeTalkCameraError: false,
    realtimeTalkDetail: null,
  });
  try {
    await session.switchCamera(nextDevice.deviceId);
    if (state.realtimeTalk.snapshot.realtimeTalkSession === session) {
      state.settings = patchSettings({ realtimeTalkVideoDeviceId: nextDevice.deviceId });
    }
  } catch (error) {
    if (state.realtimeTalk.snapshot.realtimeTalkSession === session && !talkStatusIsError(state)) {
      showCameraError(state, error);
    }
  } finally {
    if (state.realtimeTalk.snapshot.realtimeTalkSession === session) {
      state.realtimeTalk.update({
        realtimeTalkVideoPending: false,
      });
    }
  }
}

export function resolveSplitTalkOptions(
  result: TalkConfigResult | undefined,
  sendMessage: SplitTalkOptions["sendMessage"] | undefined,
  playback: GatewaySpeechPlayback,
  maxTextLength: number | undefined,
): SplitTalkOptions | undefined {
  const talk = result?.config?.talk;
  if (talk?.realtime?.mode !== "stt-tts") {
    return undefined;
  }
  if (!sendMessage) {
    throw new Error(t("chat.voice.replyFailed"));
  }
  return {
    silenceTimeoutMs: talk.silenceTimeoutMs ?? 900,
    speechMethod: talk.provider || talk.resolved?.provider ? "talk.speak" : "tts.speak",
    sendMessage,
    playback,
    maxTextLength,
  };
}

type RealtimeTalkStart = {
  client: GatewayBrowserClient;
  sessionKey: string;
  voiceController: RealtimeTalkVoiceSelection | null;
  useSystemDefault: boolean;
  voiceChange?: TalkVoiceChangeEvent;
  replacementTransport: ReturnType<RealtimeTalkSession["getTransport"]>;
  inputDeviceId?: string;
  videoDeviceId?: string;
  split?: SplitTalkOptions;
  playback: GatewaySpeechPlayback;
  autoEnableCamera: boolean;
  talkChimes?: TalkChimePreferences;
  itemPrefix: string;
  orderOffset: number;
  stopRealtimeTalk: typeof stopChatRealtimeTalk;
  startRealtimeTalk: (
    useSystemDefault: boolean,
    voiceChange?: TalkVoiceChangeEvent,
  ) => Promise<RealtimeTalkSession | undefined>;
};

export async function startChatRealtimeSession(
  state: ChatRealtimeState,
  {
    client,
    sessionKey,
    voiceController: initialVoiceController,
    useSystemDefault,
    voiceChange,
    replacementTransport,
    inputDeviceId,
    videoDeviceId,
    split,
    playback,
    autoEnableCamera,
    talkChimes,
    itemPrefix,
    orderOffset,
    startRealtimeTalk,
    stopRealtimeTalk,
  }: RealtimeTalkStart,
): Promise<RealtimeTalkSession | undefined> {
  let voiceController = initialVoiceController;
  if (!voiceChange) {
    const controller: RealtimeTalkVoiceSelection = new RealtimeTalkVoiceSelection({
      client,
      sessionKey,
      isCurrent: () =>
        state.realtimeTalk.snapshot.realtimeTalkVoiceController === controller &&
        state.client === client &&
        state.sessionKey === sessionKey &&
        state.connected,
      currentCall: () => state.realtimeTalk.snapshot.realtimeTalkSession,
      restart: (request) => startRealtimeTalk(useSystemDefault, request),
      cancel: (message) => {
        stopRealtimeTalk(state, { preserveConversation: true });
        state.realtimeTalk.update({
          realtimeTalkStatus: "error",
          realtimeTalkDetail: message,
        });
      },
    });
    voiceController = controller;
    state.realtimeTalk.update({ realtimeTalkVoiceController: controller });
  }
  const pendingCall = Symbol("Talk caption owner");
  let autoEnableCameraAttempted = false;
  let completedConversation: symbol | undefined;
  const forCurrentSession =
    <Args extends unknown[]>(callback: (...args: Args) => void) =>
    (...args: Args) => {
      if (state.realtimeTalk.snapshot.realtimeTalkSession === session) {
        callback(...args);
      }
    };
  const session: RealtimeTalkSession = new RealtimeTalkSession(
    client,
    sessionKey,
    {
      onConsultRun: (run) => {
        // End Talk detaches speech, but accepted work remains stoppable in Chat.
        if (
          state.realtimeTalk.snapshot.realtimeTalkSession === session &&
          state.sessionKey === run.sessionKey
        ) {
          state.realtimeTalk.update({ realtimeTalkConsultRunId: run.runId });
        }
        state.adoptTalkConsultRun?.(run);
      },
      onStatus: (status, detail) => {
        const snapshot = state.realtimeTalk.snapshot;
        if (snapshot.realtimeTalkSession !== session) {
          if (
            status === "error" &&
            detail &&
            completedConversation &&
            snapshot.realtimeTalkConversationState.identity === completedConversation &&
            !snapshot.realtimeTalkSession &&
            state.client === client &&
            state.sessionKey === sessionKey &&
            state.connected
          ) {
            state.realtimeTalk.update({
              realtimeTalkStatus: "error",
              realtimeTalkDetail: formatUiExternalText(detail),
            });
          }
          return;
        }
        state.realtimeTalk.update({
          realtimeTalkStatus: status,
          realtimeTalkDetail:
            status === "error" && detail ? formatUiExternalText(detail) : (detail ?? null),
          realtimeTalkCameraError: false,
          realtimeTalkActive: status !== "idle",
        });
        if (status === "idle" || status === "error") {
          state.realtimeTalk.update({
            realtimeTalkInputNotice: null,
          });
          state.realtimeTalk.snapshot.realtimeTalkInputLevel.set(0);
        }
        if (status === "error") {
          voiceController?.failed(session);
        }
        if (
          status === "listening" &&
          state.realtimeTalk.snapshot.realtimeTalkVideoCapable &&
          autoEnableCamera &&
          !autoEnableCameraAttempted
        ) {
          autoEnableCameraAttempted = true;
          void setRealtimeTalkCameraEnabled(state, true, { disableAutoEnableOnFailure: true });
        }
      },
      onInputNotice: forCurrentSession((detail) => {
        state.realtimeTalk.update({
          realtimeTalkInputNotice: formatUiExternalText(detail),
        });
      }),
      onVideoCapability: forCurrentSession((capable) => {
        state.realtimeTalk.update({
          realtimeTalkVideoCapable: capable,
        });
      }),
      onInputLevel: forCurrentSession((level) => {
        state.realtimeTalk.snapshot.realtimeTalkInputLevel.set(level);
      }),
      onTranscript: (entry) => {
        const { realtimeTalkSession: current, realtimeTalkConversationState: conversation } =
          state.realtimeTalk.snapshot;
        const itemId = entry.itemId === undefined ? undefined : `${itemPrefix}${entry.itemId}`;
        let order = entry.order === undefined ? undefined : orderOffset + entry.order;
        if (current !== session) {
          // Duplex can finalize an interim after stop. Only complete this call's retained
          // caption, in the position assigned when it stopped.
          if (
            !state.connected ||
            !entry.final ||
            itemId === undefined ||
            state.client !== client ||
            state.sessionKey !== sessionKey
          ) {
            return;
          }
          if (entry.transcriptId && entry.text.trim()) {
            const ended = bindEndedTalkPlacement(
              conversation,
              sessionKey,
              pendingCall,
              itemId,
              entry.transcriptId,
            );
            if (ended) {
              state.realtimeTalk.update({ realtimeTalkConversationState: ended });
              return;
            }
          }
          if (current) {
            return;
          }
          const retained = conversation.entries.find(
            (candidate) =>
              candidate.id === `item-${itemId}` && candidate.pendingCall === pendingCall,
          );
          if (!retained) {
            return;
          }
          order = retained.order;
        }
        state.realtimeTalk.update({
          realtimeTalkConversationState: carryTalkPlacements(
            conversation,
            updateRealtimeTalkConversation(conversation, {
              ...entry,
              itemId,
              order,
              pendingCall,
              afterMessageId: talkCaptionAnchor(
                state.chatMessages,
                state.realtimeTalk.snapshot.realtimeTalkConsultRunId,
              ),
            }),
          ),
        });
      },
      onTranscriptOrder: forCurrentSession((orders) => {
        const conversation = state.realtimeTalk.snapshot.realtimeTalkConversationState;
        state.realtimeTalk.update({
          realtimeTalkConversationState: carryTalkPlacements(
            conversation,
            orderRealtimeTalkConversation(
              conversation,
              orders.map(({ itemId, order, ...update }) => ({
                ...update,
                itemId: `${itemPrefix}${itemId}`,
                order: orderOffset + order,
              })),
            ),
          ),
        });
      }),
      onVideoStream: forCurrentSession((stream) => {
        if (stream && state.realtimeTalk.snapshot.realtimeTalkStatus === "error") {
          void session.setVideoEnabled(false).catch(() => undefined);
          return;
        }
        state.realtimeTalk.update({
          realtimeTalkVideoStream: stream,
        });
        if (stream) {
          persistCameraPreference(state, true);
          state.realtimeTalk.update({
            realtimeTalkDetail: null,
            realtimeTalkCameraError: false,
          });
          void refreshCameraDevices(state, session);
        }
      }),
      onVideoError: forCurrentSession((error) => {
        if (!talkStatusIsError(state)) {
          showCameraError(state, error);
        }
      }),
      onTalkEvent: forCurrentSession((event) => {
        if (state.client !== client || state.sessionKey !== sessionKey) {
          return;
        }
        if (event.type === "session.ready") {
          voiceController?.ready(session);
        } else if (event.type === "session.closed") {
          voiceController?.failed(session);
          if (
            event.outcome === "completed" &&
            state.realtimeTalk.snapshot.realtimeTalkSession === session
          ) {
            stopRealtimeTalk(state, { preserveConversation: true });
            completedConversation =
              state.realtimeTalk.snapshot.realtimeTalkConversationState.identity;
            state.realtimeTalk.update({ realtimeTalkDetail: t("chat.voice.remoteEnded") });
          }
        }
      }),
    },
    voiceChange
      ? {
          voice: voiceChange.voice,
          voiceChangeId: voiceChange.changeId,
          transport: replacementTransport,
        }
      : {},
    { inputDeviceId, videoDeviceId, split, playback, talkChimes },
  );
  state.realtimeTalk.update({
    realtimeTalkSession: session,
  });
  try {
    await session.start();
    return state.realtimeTalk.snapshot.realtimeTalkSession === session ? session : undefined;
  } catch (error) {
    if (state.realtimeTalk.snapshot.realtimeTalkSession !== session) {
      return undefined;
    }
    if (voiceChange) {
      throw error;
    }
    const detail = formatUiError(error);
    stopRealtimeTalk(state, { preservePlacements: true });
    state.realtimeTalk.update({
      realtimeTalkStatus: "error",
      realtimeTalkDetail: detail,
    });
    if (error instanceof RealtimeTalkSelectedMicrophoneError) {
      const retry = async () => {
        if (state.realtimeTalk.snapshot.realtimeTalkUseSystemDefault !== retry) {
          return;
        }
        state.realtimeTalk.update({
          realtimeTalkUseSystemDefault: null,
        });
        if (!state.connected || state.client !== client || state.sessionKey !== sessionKey) {
          return;
        }
        await startRealtimeTalk(true);
      };
      state.realtimeTalk.update({
        realtimeTalkUseSystemDefault: retry,
      });
    }
  }
  return undefined;
}
