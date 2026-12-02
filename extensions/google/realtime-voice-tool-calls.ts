import { isDeepStrictEqual } from "node:util";
import type { FunctionResponse, Session } from "@google/genai";
import { silenceGoogleLiveFunctionResponse } from "./realtime-voice-tool-response.js";

const GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSES = 1_024;
const GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSE_BYTES = 1024 * 1024;
/**
 * How long after a working result a call with the same arguments still counts as its
 * repeat. Live, repeats came 1 s after the first call on average and 6 s at the latest.
 */
const GOOGLE_LIVE_REPEATED_CALL_WINDOW_MS = 10_000;

/**
 * A function call whose final result has not gone out yet: the host still owes it, or its send
 * failed. Keyed by the id the host knows.
 */
export type GoogleLivePendingCall = {
  name: string;
  args: unknown;
  /** The model turn that issued the call. */
  turn: { spoke: boolean };
  /**
   * Provider call ids that receive this call's results. The model can repeat a consult
   * call that is still working (observed live on gemini-3.8-live, during its filler). The
   * host never sees the repeat: started as a second consult, it had the answer spoken twice.
   */
  ids: string[];
  /** Last working result the host submitted, and when. */
  working?: { result: unknown; atMs: number };
  /** The host submitted its final result. Whatever became of the send, the call is over. */
  answered?: boolean;
};

/** A pending call the host is visibly working on. */
export type GoogleLiveWorkingCall = GoogleLivePendingCall & {
  working: NonNullable<GoogleLivePendingCall["working"]>;
};

function isWorkingGoogleLiveCall(call: GoogleLivePendingCall): call is GoogleLiveWorkingCall {
  return call.working !== undefined;
}

/**
 * The pending call a new call repeats: the same tool with the same arguments, while the host
 * is working on it and shortly after it said so. Everything else starts normally, so that a
 * request is never tied to a call nobody answers: another question, a call the host dropped
 * or has not taken up, one it already answered, and the same question asked again later.
 */
export function findRepeatedGoogleLiveCall(
  calls: ReadonlyMap<string, GoogleLivePendingCall>,
  name: string,
  args: unknown,
  nowMs = Date.now(),
): GoogleLiveWorkingCall | undefined {
  let repeated: GoogleLiveWorkingCall | undefined;
  for (const call of calls.values()) {
    if (
      call.name === name &&
      isWorkingGoogleLiveCall(call) &&
      !call.answered &&
      nowMs - call.working.atMs <= GOOGLE_LIVE_REPEATED_CALL_WINDOW_MS &&
      isDeepStrictEqual(call.args, args)
    ) {
      repeated = call;
    }
  }
  return repeated;
}

/**
 * Drops an id the provider cancelled. Returns the host's id for the call once no id is
 * left to answer; while a repeat remains, the call continues and answers that one.
 */
export function releaseGoogleLiveCallId(
  calls: Map<string, GoogleLivePendingCall>,
  providerCallId: string,
): { hostCallId: string; cancelled: boolean } | undefined {
  for (const [hostCallId, call] of calls) {
    const index = call.ids.indexOf(providerCallId);
    if (index === -1) {
      continue;
    }
    call.ids.splice(index, 1);
    if (call.ids.length === 0) {
      calls.delete(hostCallId);
    }
    return { hostCallId, cancelled: call.ids.length === 0 };
  }
  return undefined;
}

type GoogleQueuedToolResponse = {
  payload: FunctionResponse;
  byteLength: number;
  consultAnswer?: object;
};

/** Function responses on their way to Google Live: sent, or kept for a reconnect in progress. */
export class GoogleLiveToolResponseOutbox {
  private queued: GoogleQueuedToolResponse[] = [];
  private queuedBytes = 0;
  /** Final consult answers sent, by identity: one answer can go to several calls. */
  private sentConsultAnswers = new WeakSet<object>();
  private repeatedCallIds = new Set<string>();

  /** Notes the id of a repeated call. The host never saw it, so it hears of no cancellation. */
  markRepeated(callId: string): void {
    this.repeatedCallIds.add(callId);
  }

  /**
   * Sends one function response. A consult answer is marked as sent only after the send
   * returned: a response still queued for a reconnect can be cancelled with its call.
   */
  send(session: Session, payload: FunctionResponse, consultAnswer: object | undefined): void {
    if (consultAnswer && this.sentConsultAnswers.has(consultAnswer)) {
      silenceGoogleLiveFunctionResponse(payload);
    }
    session.sendToolResponse({ functionResponses: [payload] });
    if (consultAnswer) {
      this.sentConsultAnswers.add(consultAnswer);
    }
  }

  queue(payload: FunctionResponse, serialized: string, consultAnswer: object | undefined): void {
    const payloadBytes = Buffer.byteLength(serialized, "utf8");
    if (
      this.queued.length >= GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSES ||
      this.queuedBytes + payloadBytes > GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSE_BYTES
    ) {
      throw new Error("Google Live reconnect tool-response buffer limit exceeded");
    }
    this.queued.push({ payload, byteLength: payloadBytes, consultAnswer });
    this.queuedBytes += payloadBytes;
  }

  /**
   * Removes the queued responses of one provider call id. Returns whether any was queued for
   * a call the host knows. The host's own id is reported even while a repeat still receives
   * the same answer: the host has completed the call by then, so the report changes nothing
   * for it, and it says truthfully that this id's answer never reached the model.
   */
  removeQueued(callId: string): boolean {
    const retained: GoogleQueuedToolResponse[] = [];
    let removed = false;
    for (const response of this.queued) {
      if (response.payload.id === callId) {
        this.queuedBytes -= response.byteLength;
        removed = true;
      } else {
        retained.push(response);
      }
    }
    this.queued = retained;
    return removed && !this.repeatedCallIds.has(callId);
  }

  /** Sends the queued responses in order. A response whose send throws stays queued. */
  flush(session: Session): void {
    while (this.queued.length > 0) {
      const response = this.queued[0];
      if (!response) {
        break;
      }
      this.send(session, response.payload, response.consultAnswer);
      this.queued.shift();
      this.queuedBytes -= response.byteLength;
    }
  }

  /** Forgets the calls of a transport that is gone. */
  clearQueued(): void {
    this.queued = [];
    this.queuedBytes = 0;
    this.repeatedCallIds.clear();
  }
}
