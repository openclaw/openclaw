import { randomUUID } from "node:crypto";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  buildRealtimeVoiceSpeakExactMessage,
  type RealtimeVoiceBridgeSession,
  type RealtimeVoiceResponseOutcome,
} from "openclaw/plugin-sdk/realtime-voice";
import type { RealtimeAudioPacer } from "./realtime-audio-pacer.js";
import { REALTIME_HOST_SPEECH_TIMEOUT_MS } from "./realtime-call-session-control.js";

export type RealtimeReading = ReturnType<typeof createRealtimeReading>;

const PASSAGE_CHARACTERS = 480;

function takePassage(text: string) {
  if (text.length <= PASSAGE_CHARACTERS) {
    return text;
  }
  const window = text.slice(0, PASSAGE_CHARACTERS);
  const sentence = [...window.matchAll(/[.!?]["'”’]?\s+|[。！？]/gu)].at(-1);
  if (sentence) {
    return window.slice(0, sentence.index + sentence[0].length);
  }
  const space = window.search(/\s\S*$/u);
  if (space > 0) {
    return window.slice(0, space + 1);
  }
  return /[\uD800-\uDBFF]$/u.test(window) ? window.slice(0, -1) : window;
}

export function createRealtimeReading(params: {
  getSession: () => RealtimeVoiceBridgeSession | undefined;
  audioPacer: RealtimeAudioPacer;
  canInterrupt: () => boolean;
  hasPendingCallerSpeech: () => boolean;
  pendingMarkAcks: Map<string, () => void>;
  onActivityChange: () => void;
}) {
  let active:
    | {
        remaining: string;
        opening: boolean;
        phase: "queued" | "requested" | "generating" | "playing";
        responseId?: string;
        mark?: string;
        hasAudio: boolean;
      }
    | undefined;
  let afterOpening: { text: string; kind: "prompt" | "statement" }[] = [];
  let playback: AbortController;
  let completion: ReturnType<typeof createDeferred<void>> | undefined;
  let protectingOpening: boolean | undefined;
  let pendingReply = false;
  let waitingForSpeechStop = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  const cancel = (discardQueued = false) => {
    if (!active) {
      return;
    }
    clearTimeout(deadline);
    if (active.mark) {
      params.pendingMarkAcks.delete(active.mark);
    }
    if (active.opening) {
      protectingOpening = false;
    }
    active = undefined;
    const queued = afterOpening;
    afterOpening = [];
    if (discardQueued) {
      pendingReply = false;
    }
    playback.abort();
    waitingForSpeechStop = false;
    pendingReply = false;
    completion?.resolve();
    completion = undefined;
    params.onActivityChange();
    const session = params.getSession();
    if (discardQueued || !session || !queued.length || !session.bridge.isConnected()) {
      return;
    }
    const [next, ...rest] = queued;
    if (next && !start(next.text, next.kind, rest)) {
      session.triggerGreeting(next.text);
    }
  };
  const onDeadline = () => {
    if (active?.phase === "playing" && params.audioPacer.hasPlaybackAudio(1_000)) {
      deadline = setTimeout(onDeadline, 250).unref();
      return;
    }
    if (active?.opening && active.hasAudio && params.audioPacer.hasPlaybackAudio(0)) {
      active.remaining = "";
      deadline = setTimeout(onDeadline, 250).unref();
      return;
    }
    const current = active;
    if (current?.phase === "generating" || current?.phase === "requested") {
      params.getSession()?.handleBargeIn({ force: true });
    }
    if (active === current) {
      cancel();
    }
  };
  const armDeadline = () => {
    clearTimeout(deadline);
    deadline = setTimeout(onDeadline, REALTIME_HOST_SPEECH_TIMEOUT_MS).unref();
  };
  const speak = (
    session: RealtimeVoiceBridgeSession,
    text: string,
    opening: boolean,
    raw = false,
  ) => {
    const passage = raw ? text : takePassage(text);
    active = {
      remaining: text.slice(passage.length),
      opening,
      phase: "queued",
      hasAudio: false,
    };
    const current = active;
    armDeadline();
    try {
      session.triggerGreeting(
        raw
          ? text
          : [
              "Read only this passage verbatim in its original language. Do not add an introduction or closing. Stop after this passage. The host will supply the next one after playback.",
              buildRealtimeVoiceSpeakExactMessage({ text: passage, surfaceLabel: "the callee" }),
            ].join("\n\n"),
        {
          signal: playback.signal,
          interruptible: !opening && params.canInterrupt(),
          shouldReplyAfterPlayback: () => pendingReply,
          hasPendingCallerSpeech: () => waitingForSpeechStop,
          onDispatch: (phase) => {
            if (active === current) {
              current.phase = phase;
              current.responseId = undefined;
              current.hasAudio = false;
              deadline?.refresh();
            }
          },
        },
      );
    } catch (error) {
      cancel();
      throw error;
    }
  };

  const start = (
    text: string,
    kind: "opening" | "prompt" | "statement",
    following: typeof afterOpening = [],
  ) => {
    if (active && (active.opening || afterOpening.length > 0) && kind !== "opening") {
      afterOpening.push({ text, kind });
      return true;
    }
    cancel();
    const session = params.getSession();
    const raw = kind === "prompt" || text.length <= PASSAGE_CHARACTERS;
    if ((raw && !following.length) || !session || session.bridge.outputAudioMode === "continuous") {
      return false;
    }
    const opening = kind === "opening";
    if (opening) {
      protectingOpening = false;
    }
    afterOpening = following;
    playback = new AbortController();
    completion = createDeferred();
    speak(session, text, opening, raw);
    params.onActivityChange();
    return true;
  };

  return {
    start,
    cancel,
    isActive: () => Boolean(active),
    completion: () => completion?.promise,
    isGreetingPlaying: () => protectingOpening,
    isOpening: () => active?.opening === true,
    noteCallerTurn(needsReply: boolean) {
      if (active && active.phase !== "queued" && !active.opening && !params.canInterrupt()) {
        pendingReply = needsReply;
      }
    },
    responseStarted(id?: string) {
      if (active?.phase === "requested") {
        active.phase = "generating";
        active.responseId = id;
      }
    },
    noteAudio(responseId?: string) {
      if (
        active?.phase === "generating" &&
        (!responseId || !active.responseId || responseId === active.responseId)
      ) {
        deadline?.refresh();
        active.hasAudio = true;
        if (active.opening) {
          protectingOpening = true;
        }
      }
    },
    responseDone(outcome: Pick<RealtimeVoiceResponseOutcome, "status" | "responseId">) {
      const current = active;
      if (current?.phase === "requested" && !outcome.responseId && outcome.status !== "completed") {
        cancel();
        return;
      }
      if (
        current?.phase !== "generating" ||
        (current.responseId && current.responseId !== outcome.responseId)
      ) {
        return;
      }
      if (!current.hasAudio || (!current.opening && outcome.status !== "completed")) {
        cancel();
        return;
      }
      if (outcome.status !== "completed") {
        current.remaining = "";
      }
      clearTimeout(deadline);
      current.phase = "playing";
      params.audioPacer.sendMark(() => {
        if (active !== current) {
          return undefined;
        }
        const mark = `openclaw-reading-${randomUUID()}`;
        current.mark = mark;
        armDeadline();
        params.pendingMarkAcks.set(mark, () => {
          if (active !== current) {
            return;
          }
          clearTimeout(deadline);
          const session = params.getSession();
          if (session && current.remaining.trim()) {
            speak(session, current.remaining, current.opening);
            return;
          }
          waitingForSpeechStop =
            !current.opening &&
            !params.canInterrupt() &&
            !pendingReply &&
            params.hasPendingCallerSpeech();
          cancel();
        });
        return mark;
      });
    },
  };
}
