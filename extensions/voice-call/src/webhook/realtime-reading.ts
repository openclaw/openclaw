import { randomUUID } from "node:crypto";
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
  pendingMarkAcks: Map<string, () => void>;
  onActivityChange: () => void;
}) {
  let active:
    | {
        remaining: string;
        opening: boolean;
        phase: "requested" | "generating" | "playing";
        responseId?: string;
        mark?: string;
        hasAudio: boolean;
      }
    | undefined;
  let protectingOpening: boolean | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  const cancel = () => {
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
    params.onActivityChange();
  };
  const armDeadline = () => {
    clearTimeout(deadline);
    deadline = setTimeout(cancel, REALTIME_HOST_SPEECH_TIMEOUT_MS).unref();
  };
  const speak = (session: RealtimeVoiceBridgeSession, text: string, opening: boolean) => {
    const passage = takePassage(text);
    active = {
      remaining: text.slice(passage.length),
      opening,
      phase: "requested",
      hasAudio: false,
    };
    armDeadline();
    try {
      session.triggerGreeting(
        [
          "Read only this passage verbatim in its original language. Do not add an introduction or closing. Stop after this passage. The host will supply the next one after playback.",
          buildRealtimeVoiceSpeakExactMessage({ text: passage, surfaceLabel: "the callee" }),
        ].join("\n\n"),
      );
    } catch (error) {
      cancel();
      throw error;
    }
  };

  return {
    cancel,
    isActive: () => Boolean(active),
    isGreetingPlaying: () => protectingOpening,
    start(text: string, opening = false) {
      cancel();
      const session = params.getSession();
      if (
        text.length <= PASSAGE_CHARACTERS ||
        !session ||
        session.bridge.outputAudioMode === "continuous"
      ) {
        return false;
      }
      if (opening) {
        protectingOpening = false;
      }
      speak(session, text, opening);
      params.onActivityChange();
      return true;
    },
    responseStarted(id?: string) {
      if (active?.phase === "requested") {
        active.phase = "generating";
        active.responseId = id;
      }
    },
    noteAudio() {
      if (active?.phase === "generating") {
        deadline?.refresh();
        active.hasAudio = true;
        if (active.opening) {
          protectingOpening = true;
        }
      }
    },
    responseDone(outcome: RealtimeVoiceResponseOutcome) {
      const current = active;
      if (
        current?.phase !== "generating" ||
        (current.responseId && current.responseId !== outcome.responseId)
      ) {
        return;
      }
      if (outcome.status !== "completed" || !current.hasAudio) {
        cancel();
        return;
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
          if (!current.remaining.trim() || !session) {
            cancel();
            return;
          }
          speak(session, current.remaining, current.opening);
        });
        return mark;
      });
    },
  };
}
