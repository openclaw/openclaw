import type { TalkConfigResult, TalkVoiceChangeEvent } from "@openclaw/gateway-protocol";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { loadSettings, patchSettings } from "../../../app/settings.ts";
import { ignoreOptionalImportFailure } from "../../../app/stale-chunk-reload.ts";
import { t } from "../../../i18n/index.ts";
import { formatUiError, formatUiExternalText } from "../../../lib/format-error.ts";
import type { GatewaySpeechPlayback } from "../../../lib/speech-playback.ts";
import { talkProgressRunId } from "../chat-assistant-reply.ts";
import type { ChatRealtimeState, stopChatRealtimeTalk } from "../chat-realtime.ts";
import { displayChatHistory } from "../chat-thread-facts.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { createTranscriptMemo } from "../components/chat-transcript-memo.ts";
import { RealtimeTalkSelectedMicrophoneError } from "./capture.ts";
import type { TalkChimePreferences } from "./chimes.ts";
import { carryTalkPlacements, continueRealtimeTalkConversation } from "./conversation-state.ts";
import {
  bindEndedTalkPlacement,
  bindRealtimeTalkDelivery,
  orderRealtimeTalkConversation,
  updateRealtimeTalkConversation,
} from "./conversation.ts";
import { realtimeTalkDeviceIssueMessage } from "./input.ts";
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
function isCurrentPreview(
  state: ChatRealtimeState,
  session: RealtimeTalkSession,
  stream: MediaStream,
) {
  const current = state.realtimeTalk.snapshot;
  return (
    current.realtimeTalkSession === session &&
    current.realtimeTalkVideoStream === stream &&
    !talkStatusIsError(state)
  );
}

async function refreshCameraDevices(
  state: ChatRealtimeState,
  session: RealtimeTalkSession,
  stream: MediaStream,
) {
  let result;
  try {
    const { discoverRealtimeTalkCameras } = await import("./device-discovery.ts");
    result = await discoverRealtimeTalkCameras(() => false);
  } catch (error) {
    ignoreOptionalImportFailure(error);
  }
  if (!isCurrentPreview(state, session, stream)) {
    return undefined;
  }
  if (!result || result.issue) {
    // Keep the last usable list. Switch camera can retry discovery without restarting capture.
    const detail = result?.issue
      ? realtimeTalkDeviceIssueMessage(result.issue, "videoinput")
      : t("lazyView.staleSubtitle");
    state.realtimeTalk.update({
      realtimeTalkCameraError: "discovery",
      realtimeTalkDetail: `${t("chat.composer.switchCamera")} — ${detail}`,
    });
    return undefined;
  }
  state.realtimeTalk.update({ realtimeTalkCameraDevices: result.devices });
  return result.devices;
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
  const {
    realtimeTalkSession: session,
    realtimeTalkVideoStream: stream,
    realtimeTalkCameraDevices: devices,
    realtimeTalkCameraError,
    realtimeTalkVideoPending,
  } = state.realtimeTalk.snapshot;
  if (
    !session ||
    !stream ||
    realtimeTalkVideoPending ||
    talkStatusIsError(state) ||
    (devices.length < 2 && realtimeTalkCameraError !== "discovery")
  ) {
    return;
  }
  state.realtimeTalk.update({ realtimeTalkVideoPending: true });
  try {
    // Switching releases the live track first, so recheck cached cameras after discovery fails.
    const available =
      realtimeTalkCameraError === "discovery"
        ? await refreshCameraDevices(state, session, stream)
        : devices;
    if (!available || !isCurrentPreview(state, session, stream)) {
      return;
    }
    if (available.length < 2) {
      // A disconnected camera may return during this call. Keep the discovery action available.
      state.realtimeTalk.update({ realtimeTalkDetail: t("chat.composer.noCameras") });
      return;
    }
    const activeDeviceId =
      stream.getVideoTracks()[0]?.getSettings?.().deviceId?.trim() ||
      loadSettings().realtimeTalkVideoDeviceId?.trim();
    const activeIndex = available.findIndex((device) => device.deviceId === activeDeviceId);
    const nextDevice = available[(activeIndex + 1) % available.length];
    if (!nextDevice) {
      return;
    }
    state.realtimeTalk.update({ realtimeTalkCameraError: false, realtimeTalkDetail: null });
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

// Only an active call can change voices. Keep its handoff in the Talk
// runtime and close the old transport synchronously after Chat admits the restart.
function prepareVoiceReplacement(
  state: ChatRealtimeState,
  voiceChange: TalkVoiceChangeEvent,
  generation: number,
) {
  const { realtimeTalkSession: previous, realtimeTalkVoiceController: voiceController } =
    state.realtimeTalk.snapshot;
  const replacementTransport = previous?.getTransport();
  if (!previous || !replacementTransport) {
    throw new Error(t("chat.voice.selectionFailed"));
  }
  const closed = previous.stop();
  const conversation = continueRealtimeTalkConversation(
    state.realtimeTalk.snapshot.realtimeTalkConversationState,
  );
  state.realtimeTalk.update({
    realtimeTalkSession: null,
    realtimeTalkConsultRunId: null,
    realtimeTalkVideoStream: null,
    realtimeTalkCameraDevices: [],
    realtimeTalkConversationState: conversation,
  });
  return {
    voiceChange,
    voiceController,
    replacementTransport,
    closed,
    itemPrefix: `voice-${generation}:`,
    orderOffset: conversation.entries.length,
  };
}

export type TalkVoiceReplacement = ReturnType<typeof prepareVoiceReplacement>;

type RealtimeTalkStart = {
  client: GatewayBrowserClient;
  sessionKey: string;
  useSystemDefault: boolean;
  replacement?: TalkVoiceReplacement;
  talkSettings: ReturnType<typeof loadSettings>;
  split?: SplitTalkOptions;
  playback: GatewaySpeechPlayback;
  talkChimes?: TalkChimePreferences;
  stopRealtimeTalk: typeof stopChatRealtimeTalk;
  startRealtimeTalk: (
    useSystemDefault: boolean,
    prepareReplacement?: () => TalkVoiceReplacement,
  ) => Promise<RealtimeTalkSession | undefined>;
};

export async function startChatRealtimeSession(
  state: ChatRealtimeState,
  {
    client,
    sessionKey,
    useSystemDefault,
    replacement,
    talkSettings,
    split,
    playback,
    talkChimes,
    startRealtimeTalk,
    stopRealtimeTalk,
  }: RealtimeTalkStart,
): Promise<RealtimeTalkSession | undefined> {
  const { voiceChange, replacementTransport, itemPrefix = "", orderOffset = 0 } = replacement ?? {};
  const inputDeviceId = useSystemDefault
    ? undefined
    : talkSettings.realtimeTalkInputDeviceId?.trim() || undefined;
  const videoDeviceId = talkSettings.realtimeTalkVideoDeviceId?.trim() || undefined;
  const autoEnableCamera = talkSettings.talkCameraAutoEnable === true;
  let voiceController = replacement?.voiceController;
  if (!voiceChange) {
    let generation = 0;
    const controller: RealtimeTalkVoiceSelection = new RealtimeTalkVoiceSelection({
      client,
      sessionKey,
      isCurrent: () =>
        state.realtimeTalk.snapshot.realtimeTalkVoiceController === controller &&
        state.client === client &&
        state.sessionKey === sessionKey &&
        state.connected,
      currentCall: () => state.realtimeTalk.snapshot.realtimeTalkSession,
      restart: (request) =>
        startRealtimeTalk(useSystemDefault, () =>
          prepareVoiceReplacement(state, request, ++generation),
        ),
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
        const keepDiscoveryError =
          snapshot.realtimeTalkCameraError === "discovery" &&
          snapshot.realtimeTalkVideoStream &&
          (status === "listening" || status === "thinking");
        state.realtimeTalk.update({
          realtimeTalkStatus: status,
          realtimeTalkDetail: keepDiscoveryError
            ? snapshot.realtimeTalkDetail
            : status === "error" && detail
              ? formatUiExternalText(detail)
              : (detail ?? null),
          realtimeTalkCameraError: keepDiscoveryError ? "discovery" : false,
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
      onTranscriptDelivery: forCurrentSession((itemId, delivery) => {
        const conversation = state.realtimeTalk.snapshot.realtimeTalkConversationState;
        state.realtimeTalk.update({
          realtimeTalkConversationState: carryTalkPlacements(
            conversation,
            bindRealtimeTalkDelivery(conversation, itemId, delivery),
          ),
        });
      }),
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
        if (stream || state.realtimeTalk.snapshot.realtimeTalkCameraError === "discovery") {
          state.realtimeTalk.update({ realtimeTalkDetail: null, realtimeTalkCameraError: false });
        }
        if (stream) {
          persistCameraPreference(state, true);
          void refreshCameraDevices(state, session, stream);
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
        if (event.type === "tool.call") {
          // Gateway-owned consults need placement before the first status, not local adoption.
          state.realtimeTalk.update({ realtimeTalkConsultRunId: event.runId });
        } else if (event.type === "tool.result") {
          if (state.realtimeTalk.snapshot.realtimeTalkConsultRunId === event.runId) {
            state.realtimeTalk.update({ realtimeTalkConsultRunId: null });
          }
        } else if (event.type === "session.ready") {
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
