import type { TalkConfigResult, TalkVoiceChangeEvent } from "@openclaw/gateway-protocol";
import { createChangeListeners } from "../../../../src/shared/listeners.js";
import type { RealtimeVoiceCloseOptions } from "../../../../src/talk/provider-types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { loadSettings, type UiSettings } from "../../app/settings.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { GatewaySpeechPlayback } from "../../lib/speech-playback.ts";
import { RealtimeTalkConversation } from "./components/chat-realtime-row.ts";
import { adoptStartedChatRun } from "./run-lifecycle.ts";
import { prepareTalkChimes } from "./talk/chimes-gesture.ts";
import {
  carryTalkPlacements,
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
  lastError?: string | null;
  chatError?: string | null;
  realtimeTalk: ChatRealtimeOwner;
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
  realtimeTalkCameraError: boolean | "discovery";
};

type ChatRealtimeSnapshot = {
  realtimeTalkConsultRunId: string | null;
  realtimeTalkUseSystemDefault: (() => Promise<void>) | null;
  realtimeTalkSession: RealtimeTalkSession | null;
  realtimeTalkVoiceController: RealtimeTalkVoiceSelection | null;
  realtimeTalkPlayback: GatewaySpeechPlayback | null;
  realtimeTalkConversationState: RealtimeTalkConversationState;
} & ChatRealtimeView;

function idleTalkState() {
  return {
    realtimeTalkActive: false,
    realtimeTalkConsultRunId: null,
    realtimeTalkStatus: "idle" as const,
    realtimeTalkDetail: null,
    realtimeTalkInputNotice: null,
    realtimeTalkUseSystemDefault: null,
    realtimeTalkVideoStream: null,
    realtimeTalkCameraDevices: [],
    realtimeTalkVideoCapable: false,
    realtimeTalkVideoPending: false,
    realtimeTalkCameraError: false,
    realtimeTalkSession: null,
    realtimeTalkVoiceController: null,
    realtimeTalkPlayback: null,
  };
}

class ChatRealtimeOwner {
  private value: ChatRealtimeSnapshot = {
    ...idleTalkState(),
    realtimeTalkInputLevel: new RealtimeTalkLevelSignal(),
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
    preservePlacements?: boolean;
    userStopped?: boolean;
  } = {},
) {
  const session = state.realtimeTalk.snapshot.realtimeTalkSession;
  const playback = state.realtimeTalk.snapshot.realtimeTalkPlayback;
  state.realtimeTalk.snapshot.realtimeTalkVoiceController?.dispose();
  state.realtimeTalk.snapshot.realtimeTalkInputLevel.set(0);
  const retire = (conversation: RealtimeTalkConversationState) => {
    state.realtimeTalk.update({ ...idleTalkState(), realtimeTalkConversationState: conversation });
  };
  // Navigation detaches callbacks immediately. End Talk and handoffs need
  // the final transcript IDs WebRTC assigns synchronously during stop.
  const captureIds = options.preserveConversation || options.userStopped;
  if (!captureIds) {
    // Discard a failed startup's captions without losing writes from prior calls.
    const empty = createRealtimeTalkConversationState();
    retire(
      options.preservePlacements
        ? carryTalkPlacements(state.realtimeTalk.snapshot.realtimeTalkConversationState, empty)
        : empty,
    );
  }
  const closed = session?.stop(
    { disposition: options.disposition ?? "detach" },
    options.userStopped === true,
  );
  if (captureIds) {
    const conversation = state.realtimeTalk.snapshot.realtimeTalkConversationState;
    retire(
      options.preserveConversation
        ? continueRealtimeTalkConversation(conversation)
        : createRealtimeTalkConversationState(conversation.entries, state.sessionKey),
    );
  }
  playback?.stop();
  const retired = state.realtimeTalk.snapshot.realtimeTalkConversationState.identity;
  const sessionKey = state.sessionKey;
  const client = state.client;
  void closed?.catch((error: unknown) => {
    // Stop retires the old callbacks before the provider confirms shutdown. Only the still-current
    // End Talk action can present its error; a replacement call or navigation owns its own status.
    if (
      options.userStopped &&
      state.realtimeTalk.snapshot.realtimeTalkConversationState.identity === retired &&
      state.connected &&
      state.client === client &&
      state.sessionKey === sessionKey
    ) {
      state.realtimeTalk.update({
        realtimeTalkStatus: "error",
        realtimeTalkDetail: formatUiError(error),
      });
    }
  });
}

export function dismissRealtimeTalkError(state: ChatRealtimeState) {
  if (state.realtimeTalk.snapshot.realtimeTalkStatus !== "error") {
    return;
  }
  stopChatRealtimeTalk(state, {
    preserveConversation: !state.realtimeTalk.snapshot.realtimeTalkSession,
  });
}

export function attachChatRealtimePageActions(
  state: ChatRealtimeState & Parameters<typeof adoptTalkConsultRun>[0],
  canStart: () => boolean,
  sendMessage: SplitTalkOptions["sendMessage"],
  maxSpeechTextLength: () => number | Promise<number>,
) {
  state.adoptTalkConsultRun = (run) => adoptTalkConsultRun(state, run);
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
        stopChatRealtimeTalk(state, { preservePlacements: true });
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
      closed = previous?.stop();
      state.realtimeTalk.update({
        realtimeTalkSession: null,
        realtimeTalkConsultRunId: null,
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
      state.realtimeTalk.update({
        realtimeTalkConversationState: createRealtimeTalkConversationState(
          state.realtimeTalk.snapshot.realtimeTalkConversationState.entries,
          sessionKey,
        ),
      });
    }
    let split: SplitTalkOptions | undefined;
    try {
      playback.prepare(client, onSuperseded);
      const [result, maxTextLength, loaded] = await Promise.all([
        voiceChange ? undefined : client.request<TalkConfigResult>("talk.config", {}),
        voiceChange ? undefined : maxSpeechTextLength(),
        retryControlUiImport(() => import("./talk/chat-actions-runtime.ts")),
        closed,
      ]);
      split = loaded.resolveSplitTalkOptions(result, sendMessage, playback, maxTextLength);
      // Split Talk sends completed dictation through Chat and never renders live captions.
      if (!split) {
        await RealtimeTalkConversation.preload();
      }
      if (
        state.realtimeTalk.snapshot.realtimeTalkPlayback !== playback ||
        state.client !== client ||
        !state.connected ||
        state.sessionKey !== sessionKey ||
        !canStart()
      ) {
        playback.stop();
        if (!voiceChange) {
          onSuperseded();
        }
        return undefined;
      }
      actionsRuntime = loaded;
    } catch (error) {
      playback.stop();
      if (voiceChange) {
        throw error;
      }
      if (state.realtimeTalk.snapshot.realtimeTalkPlayback === playback) {
        stopChatRealtimeTalk(state, { preservePlacements: true });
        state.realtimeTalk.update({
          realtimeTalkStatus: "error",
          realtimeTalkDetail: formatUiError(error),
        });
      }
      return undefined;
    }
    return actionsRuntime.startChatRealtimeSession(state, {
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
  state.toggleRealtimeTalkCamera = async () =>
    actionsRuntime?.setRealtimeTalkCameraEnabled(
      state,
      state.realtimeTalk.snapshot.realtimeTalkVideoStream === null,
    );
  state.switchRealtimeTalkCamera = async () => actionsRuntime?.switchRealtimeTalkCamera(state);
}
