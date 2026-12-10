import { describe, expect, it, vi } from "vitest";
import { createIdleCheckIn, REALTIME_IDLE_CHECK_IN_LINE } from "./realtime-idle-check-in.js";

function setup(options: { noBridge?: boolean; unansweredOutbound?: boolean } = {}) {
  const said: string[] = [];
  const hangUp = vi.fn();
  const restartIdle = vi.fn();
  const checkIn = createIdleCheckIn({
    callId: "call-1",
    providerCallId: "CA-1",
    idleHangupMs: 1_000,
    someoneIsThere: !options.unansweredOutbound,
    say: (instructions) => {
      if (options.noBridge) {
        throw new Error("No active realtime bridge for call");
      }
      said.push(instructions);
    },
    restartIdle,
    hangUp,
  });
  /** The lines the model was asked to say, word for word. */
  const lines = () => said.map((instructions) => instructions.split("Line: ")[1]);
  return { checkIn, lines, hangUp, restartIdle };
}

describe("createIdleCheckIn", () => {
  it("asks whether the caller is still there, and hangs up only when that goes unanswered", () => {
    const { checkIn, lines, hangUp, restartIdle } = setup();
    checkIn.onIdle();
    expect(lines()).toEqual([REALTIME_IDLE_CHECK_IN_LINE]);
    // The timer runs again, so a check-in that never plays still ends the call.
    expect(restartIdle).toHaveBeenCalledOnce();
    expect(hangUp).not.toHaveBeenCalled();
    checkIn.onIdle();
    expect(lines()).toHaveLength(1);
    expect(hangUp).toHaveBeenCalledOnce();
  });

  it("asks again once the caller has spoken, up to three times per call", () => {
    const { checkIn, lines, hangUp } = setup();
    for (let round = 0; round < 3; round += 1) {
      checkIn.onIdle();
      checkIn.noteCallerSpeech();
    }
    expect(lines()).toHaveLength(3);
    expect(hangUp).not.toHaveBeenCalled();
    // Noise that keeps registering as speech cannot hold the call open forever.
    checkIn.onIdle();
    expect(lines()).toHaveLength(3);
    expect(hangUp).toHaveBeenCalledOnce();
  });

  it("hangs up at once when nothing can ask the question", () => {
    const { checkIn, hangUp, restartIdle } = setup({ noBridge: true });
    checkIn.onIdle();
    expect(hangUp).toHaveBeenCalledOnce();
    expect(restartIdle).not.toHaveBeenCalled();
  });

  it("does not ask on an outbound call nobody has answered", () => {
    const unanswered = setup({ unansweredOutbound: true });
    unanswered.checkIn.onIdle();
    expect(unanswered.lines()).toEqual([]);
    expect(unanswered.hangUp).toHaveBeenCalledOnce();
    // Once the other side has spoken, there is someone to ask.
    const answered = setup({ unansweredOutbound: true });
    answered.checkIn.noteCallerSpeech();
    answered.checkIn.onIdle();
    expect(answered.lines()).toEqual([REALTIME_IDLE_CHECK_IN_LINE]);
    expect(answered.hangUp).not.toHaveBeenCalled();
  });
});
