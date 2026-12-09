import type { TalkConfigResult, TalkVoiceChangeEvent } from "@openclaw/gateway-protocol";
import type { ChatWorkContext } from "../../../../packages/gateway-protocol/src/chat-work-context.js";
import { createChangeListeners } from "../../../../src/shared/listeners.js";
import type { RealtimeVoiceCloseOptions } from "../../../../src/talk/provider-types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { loadSettings, type UiSettings } from "../../app/settings.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { GatewaySpeechPlayback } from "../../lib/speech-playback.ts";
import { adoptStartedChatRun } from "./run-lifecycle.ts";
import { prepareTalkChimes } from "./talk/chimes-gesture.ts";
import {
  createRealtimeTalkConversationState,
  continueRealtimeTalkConversation,
  type RealtimeTalkConversationState,
} from "./talk/conversation-state.ts";
import type { RealtimeTalkCameraDevice } from "./talk/input.ts";
import { RealtimeTalkLevelSignal } from "./talk/level.ts";
import type { RealtimeTalkSession, RealtimeTalkStatus } from "./talk/session.ts";
import type { SplitTalkOptions } from "./talk/split.ts";
import type { RealtimeTalkVoiceSelection } from "./talk/voice-selection.ts";

export type ChatRealtimeState = {
  client: GatewayBrowserClient | null;
  connected: boolean;
  settings: UiSettings;
  sessionKey: string;
  chatMessages: unknown[];
  chatAttachments?: ChatAttachment[];
  getWorkContext?: () => ChatWorkContext | undefined;
  composerDraftChanged?: () => void;
  lastError?: string | null;
  chatError?: string | null;
  realtimeTalk: ChatRealtimeOwner;
  /** Makes an accepted Talk consult run the chat's active run so Stop response can cancel it. */
  adoptTalkConsultRun?: (run: { runId: string; sessionKey: string }) => void;
  resetRealtimeTalkConversation: () => void;
  toggleRealtimeTalk: (playback?: GatewaySpeechPlayback) => Promise<void>;
  toggleRealtimeTalkCamera: () => Promise<void>;
  switchRealtimeTalkCamera: () => Promise<void>;
};

export type ChatRealtimeView = {
  realtimeTalkActive: boolean;
  realtimeTalkStatus: RealtimeTalkStatus;
  realtimeTalkDetail: string | null;
  realtimeTalkInputNotice: string | null;
  realtimeTalkInputLevel: RealtimeTalkLevelSignal;
  realtimeTalkVideoStream: MediaStream | null;
  realtimeTalkCameraDevices: RealtimeTalkCameraDevice[];
  realtimeTalkVideoCapable: boolean;
  realtimeTalkVideoPending: boolean;
  realtimeTalkCameraError: boolean;
};

type ChatRealtimeSnapshot = {
  realtimeTalkUseSystemDefault: (() => Promise<void>) | null;
  realtimeTalkSession: RealtimeTalkSession | null;
  realtimeTalkVoiceController: RealtimeTalkVoiceSelection | null;
  realtimeTalkPlayback: GatewaySpeechPlayback | null;
  realtimeTalkConversationState: RealtimeTalkConversationState;
} & ChatRealtimeView;

/** Synchronous call/device authority; projections observe complete state transitions. */
class ChatRealtimeOwner {
  private value: ChatRealtimeSnapshot = {
    realtimeTalkActive: false,
    realtimeTalkStatus: "idle",
    realtimeTalkDetail: null,
    realtimeTalkInputNotice: null,
    realtimeTalkUseSystemDefault: null,
    realtimeTalkInputLevel: new RealtimeTalkLevelSignal(),
    realtimeTalkVideoStream: null,
    realtimeTalkCameraDevices: [],
    realtimeTalkVideoCapable: false,
    realtimeTalkVideoPending: false,
    realtimeTalkCameraError: false,
    realtimeTalkSession: null,
    realtimeTalkVoiceController: null,
    realtimeTalkPlayback: null,
    realtimeTalkConversationState: createRealtimeTalkConversationState(),
  };
  private readonly listeners = createChangeListeners();

  get snapshot(): Readonly<ChatRealtimeSnapshot> {
    return this.value;
  }

  update(patch: Partial<ChatRealtimeSnapshot>) {
    this.value = { ...this.value, ...patch };
    this.listeners.publish();
  }

  subscribe(listener: () => void) {
    const notify = () => listener();
    return this.listeners.subscribe(notify);
  }
}

export function createInitialChatRealtimeState(): Pick<ChatRealtimeState, "realtimeTalk"> {
  return { realtimeTalk: new ChatRealtimeOwner() };
}

/** Talk consult runs start outside the composer; adopt one so Stop response can cancel it. */
export function adoptTalkConsultRun(
  host: Parameters<typeof adoptStartedChatRun>[0] & { sessionKey: string },
  run: { runId: string; sessionKey: string },
): void {
  if (host.sessionKey === run.sessionKey && !host.chatRunId) {
    adoptStartedChatRun(host, run.runId, Date.now());
  }
}

export function stopChatRealtimeTalk(
  state: ChatRealtimeState,
  options: RealtimeVoiceCloseOptions & {
    preserveConversation?: boolean;
    userStopped?: boolean;
  } = {},
) {
  const session = state.realtimeTalk.snapshot.realtimeTalkSession;
  const playback = state.realtimeTalk.snapshot.realtimeTalkPlayback;
  state.realtimeTalk.snapshot.realtimeTalkVoiceController?.dispose();
  // Retire callback ownership before stop() can synchronously report idle.
  // Otherwise a closing session can still mutate the newly selected route.
  state.realtimeTalk.snapshot.realtimeTalkInputLevel.set(0);
  state.realtimeTalk.update({
    realtimeTalkVoiceController: null,
    realtimeTalkPlayback: null,
    realtimeTalkSession: null,
    realtimeTalkUseSystemDefault: null,
    realtimeTalkActive: false,
    realtimeTalkStatus: "idle",
    realtimeTalkDetail: null,
    realtimeTalkInputNotice: null,
    realtimeTalkVideoStream: null,
    realtimeTalkCameraDevices: [],
    realtimeTalkVideoCapable: false,
    realtimeTalkVideoPending: false,
    realtimeTalkCameraError: false,
    realtimeTalkConversationState: options.preserveConversation
      ? continueRealtimeTalkConversation(state.realtimeTalk.snapshot.realtimeTalkConversationState)
      : createRealtimeTalkConversationState(),
  });
  playback?.stop();
  void session?.stop(
    { disposition: options.disposition ?? "detach" },
    options.userStopped === true,
  );
}

export function dismissRealtimeTalkError(state: ChatRealtimeState) {
  if (state.realtimeTalk.snapshot.realtimeTalkStatus !== "error") {
    return;
  }
  stopChatRealtimeTalk(state);
}

export function attachChatRealtimePageActions(
  state: ChatRealtimeState & Parameters<typeof adoptTalkConsultRun>[0],
  ...options: [
    canStart: () => boolean,
    sendMessage: SplitTalkOptions["sendMessage"],
    maxSpeechTextLength: () => number | Promise<number>,
  ]
) {
  attachChatRealtimeActions(state, ...options);
  state.adoptTalkConsultRun = (run) => adoptTalkConsultRun(state, run);
}

function attachChatRealtimeActions(
  state: ChatRealtimeState,
  canStart: () => boolean = () => true,
  sendMessage?: SplitTalkOptions["sendMessage"],
  maxSpeechTextLength?: () => number | Promise<number>,
) {
  let conversationGeneration = 0;
  let actionsRuntime: typeof import("./talk/chat-actions-runtime.ts") | undefined;
  state.resetRealtimeTalkConversation = () => {
    state.realtimeTalk.update({
      realtimeTalkConversationState: createRealtimeTalkConversationState(),
    });
  };
  const startRealtimeTalk = async (
    useSystemDefault = false,
    voiceChange?: TalkVoiceChangeEvent,
    preparedPlayback?: GatewaySpeechPlayback,
  ): Promise<RealtimeTalkSession | undefined> => {
    state.realtimeTalk.update({
      realtimeTalkUseSystemDefault: null,
    });
    if (!canStart()) {
      return undefined;
    }
    if (!state.client || !state.connected) {
      state.lastError = t("chat.sendErrors.disconnected");
      state.chatError = state.lastError;
      return undefined;
    }
    // Re-read persisted settings so device choices made elsewhere apply to the
    // next talk session without a reload.
    const talkSettings = loadSettings();
    const inputDeviceId = useSystemDefault
      ? undefined
      : talkSettings.realtimeTalkInputDeviceId?.trim() || undefined;
    const { client, sessionKey } = state;
    const voiceController = voiceChange
      ? state.realtimeTalk.snapshot.realtimeTalkVoiceController
      : null;
    const playback = preparedPlayback ?? new GatewaySpeechPlayback();
    const onSuperseded = () => {
      if (state.realtimeTalk.snapshot.realtimeTalkPlayback === playback) {
        stopChatRealtimeTalk(state);
      }
    };
    const replacementTransport = voiceChange
      ? state.realtimeTalk.snapshot.realtimeTalkSession?.getTransport()
      : undefined;
    if (voiceChange && !replacementTransport) {
      throw new Error(t("chat.voice.selectionFailed"));
    }
    let closed: Promise<void> | undefined;
    if (voiceChange) {
      const previous = state.realtimeTalk.snapshot.realtimeTalkSession;
      state.realtimeTalk.update({
        realtimeTalkSession: null,
      });
      closed = previous?.stop();
      state.realtimeTalk.update({
        realtimeTalkVideoStream: null,
        realtimeTalkCameraDevices: [],
        realtimeTalkConversationState: continueRealtimeTalkConversation(
          state.realtimeTalk.snapshot.realtimeTalkConversationState,
        ),
      });
      conversationGeneration += 1;
    } else {
      conversationGeneration = 0;
      state.realtimeTalk.snapshot.realtimeTalkVoiceController?.dispose();
      state.realtimeTalk.update({
        realtimeTalkVoiceController: null,
      });
    }
    const itemPrefix = voiceChange ? `voice-${conversationGeneration}:` : "";
    const orderOffset = voiceChange
      ? state.realtimeTalk.snapshot.realtimeTalkConversationState.entries.length
      : 0;
    const videoDeviceId = talkSettings.realtimeTalkVideoDeviceId?.trim() || undefined;
    const autoEnableCamera = talkSettings.talkCameraAutoEnable === true;
    const cues = {
      wake: talkSettings.talkChimeStart === true,
      bye: talkSettings.talkChimeEnd === true,
      follow: talkSettings.talkChimeReply === true,
    };
    const talkChimes = cues.wake || cues.bye || cues.follow ? cues : undefined;
    if (talkChimes && !voiceChange) {
      prepareTalkChimes();
    }
    state.realtimeTalk.update({
      // The prepared playback owns this attempt before the lazy voice controller exists.
      realtimeTalkPlayback: playback,
      realtimeTalkActive: true,
      realtimeTalkStatus: "connecting",
      realtimeTalkDetail: null,
      realtimeTalkInputNotice: null,
      realtimeTalkVideoCapable: false,
      realtimeTalkVideoPending: false,
      realtimeTalkCameraError: false,
    });
    state.realtimeTalk.snapshot.realtimeTalkInputLevel.set(0);
    if (!voiceChange) {
      state.resetRealtimeTalkConversation();
    }
    let split: SplitTalkOptions | undefined;
    let runtime: typeof import("./talk/chat-actions-runtime.ts");
    try {
      // Preserve Safari's gesture-bound audio preparation before loading optional code.
      playback.prepare(client, onSuperseded);
      const [result, maxTextLength, loaded] = await Promise.all([
        voiceChange ? undefined : client.request<TalkConfigResult>("talk.config", {}),
        voiceChange ? undefined : maxSpeechTextLength?.(),
        retryControlUiImport(() => import("./talk/chat-actions-runtime.ts")).then(
          ({
            startChatRealtimeSession,
            setRealtimeTalkCameraEnabled,
            switchRealtimeTalkCamera,
          }) => ({
            startChatRealtimeSession,
            setRealtimeTalkCameraEnabled,
            switchRealtimeTalkCamera,
          }),
        ),
        closed,
      ]);
      if (
        state.realtimeTalk.snapshot.realtimeTalkPlayback !== playback ||
        state.client !== client ||
        !state.connected ||
        state.sessionKey !== sessionKey ||
        !canStart()
      ) {
        playback.stop();
        if (!voiceChange && state.realtimeTalk.snapshot.realtimeTalkPlayback === playback) {
          stopChatRealtimeTalk(state);
        }
        return undefined;
      }
      runtime = loaded;
      actionsRuntime = loaded;
      const talk = result?.config?.talk;
      if (talk?.realtime?.mode === "stt-tts") {
        if (!sendMessage) {
          throw new Error(t("chat.voice.replyFailed"));
        }
        split = {
          silenceTimeoutMs: talk.silenceTimeoutMs ?? 900,
          speechMethod: talk.provider || talk.resolved?.provider ? "talk.speak" : "tts.speak",
          sendMessage,
          playback,
          maxTextLength,
        };
      }
    } catch (error) {
      playback.stop();
      if (voiceChange) {
        throw error;
      }
      if (state.realtimeTalk.snapshot.realtimeTalkPlayback === playback) {
        stopChatRealtimeTalk(state);
        state.realtimeTalk.update({
          realtimeTalkStatus: "error",
          realtimeTalkDetail: formatUiError(error),
        });
      }
      return undefined;
    }
    return runtime.startChatRealtimeSession(state, {
      client,
      sessionKey,
      voiceController,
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
      stopRealtimeTalk: stopChatRealtimeTalk,
    });
  };
  state.toggleRealtimeTalk = async (playback) => {
    if (
      state.realtimeTalk.snapshot.realtimeTalkSession ||
      state.realtimeTalk.snapshot.realtimeTalkActive
    ) {
      stopChatRealtimeTalk(state, { userStopped: true });
      return;
    }
    await startRealtimeTalk(false, undefined, playback);
  };
  // A call cannot exist before startup loads the runtime. Keep camera dispatch
  // synchronous afterward so disabling it retires the saved intent immediately.
  state.toggleRealtimeTalkCamera = async () =>
    actionsRuntime?.setRealtimeTalkCameraEnabled(
      state,
      state.realtimeTalk.snapshot.realtimeTalkVideoStream === null,
    );
  state.switchRealtimeTalkCamera = async () => actionsRuntime?.switchRealtimeTalkCamera(state);
}
