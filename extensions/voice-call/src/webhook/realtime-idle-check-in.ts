import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";

export const REALTIME_IDLE_CHECK_IN_LINE = "Hello? Are you still there?";

/**
 * Check-ins per call. After the last one, the next silence ends the call at once, so line noise
 * that keeps registering as caller speech cannot hold a call open forever.
 */
const MAX_CHECK_INS = 3;

/**
 * The line is given word for word: a realtime model asked for a kind of line ("check whether
 * they are still there") tends to narrate the request aloud instead of saying one.
 */
function sayExactlyInstructions(line: string): string {
  return [
    "Say exactly the following line and nothing else.",
    "If the conversation is in another language, say the same line in that language instead.",
    "Do not describe what you are doing, do not add anything before or after it, and do not call any tools.",
    `Line: ${line}`,
  ].join(" ");
}

export type IdleCheckIn = ReturnType<typeof createIdleCheckIn>;

/**
 * Speech-idle handling that asks before hanging up: the first silence gets "are you still
 * there?", and the call ends only when that goes unanswered for as long again.
 */
export function createIdleCheckIn(params: {
  callId: string;
  providerCallId: string;
  idleHangupMs: number;
  /**
   * False for an outbound call until the other side speaks: an unanswered call has no one to
   * ask, and ends at the first timeout as it always has.
   */
  someoneIsThere: boolean;
  /** Asks the model to speak next with these instructions; throws when no bridge can. */
  say: (instructions: string) => void;
  /** Restarts the speech-idle timer, so a check-in that never plays still ends the call. */
  restartIdle: () => void;
  hangUp: () => void;
}) {
  const ids = `callId=${params.callId} providerCallId=${params.providerCallId}`;
  let someoneIsThere = params.someoneIsThere;
  let awaitingAnswer = false;
  let checkIns = 0;
  const checkIn = (): boolean => {
    try {
      params.say(sayExactlyInstructions(REALTIME_IDLE_CHECK_IN_LINE));
      return true;
    } catch (error) {
      // Nothing can ask the question, so there is no answer to wait for.
      console.warn(
        `[voice-call] Realtime idle check-in failed callId=${params.callId}: ${formatErrorMessage(error)}`,
      );
      return false;
    }
  };
  return {
    /** The line has been quiet for idleHangupMs. */
    onIdle(this: void) {
      if (someoneIsThere && !awaitingAnswer && checkIns < MAX_CHECK_INS && checkIn()) {
        awaitingAnswer = true;
        checkIns += 1;
        console.log(
          `[voice-call] Realtime speech idle check-in ${ids} timeoutMs=${params.idleHangupMs}`,
        );
        params.restartIdle();
        return;
      }
      console.warn(
        `[voice-call] Realtime speech idle timeout ${ids} timeoutMs=${params.idleHangupMs}`,
      );
      params.hangUp();
    },
    /** Detected caller speech, as opposed to any sound on the line, re-arms the check-in. */
    noteCallerSpeech(this: void) {
      someoneIsThere = true;
      awaitingAnswer = false;
    },
  };
}
