/**
 * Function calls the host still owes Google Live a result for.
 *
 * The model sometimes repeats a consult call with identical arguments while the first one is
 * still working. Such a repeat rides along with the first call instead of reaching the host as
 * a second consult, and its results stay silent so the answer is spoken once. Only consult
 * calls ever have a working result, so only they can be joined. Once the person has spoken
 * again or interrupted, an identical call may be a new request and starts normally.
 *
 * More often the repeat arrives just after the answer went out: the model reacts to the working
 * result once its filler sentence is done, and by then a quick consult has finished. Such a
 * repeat gets the same answer again, silently, instead of a second consult. The same limit
 * applies: after the person was heard or a user turn was sent, a call starts normally.
 *
 * The call that answers an utterance can overtake the end of that utterance: the provider then
 * reports the end of the person's speech and its transcript right after the call. Those two
 * signals belong to the request the call is for. They are not the person speaking again.
 */
import { isDeepStrictEqual } from "node:util";
import {
  FunctionResponseScheduling,
  VoiceActivityType,
  type FunctionResponse,
  type LiveServerMessage,
  type VoiceActivity,
} from "@google/genai";

/** A repeat joins only this soon after the working result; later calls start normally. */
const REPEATED_CALL_JOIN_WINDOW_MS = 10_000;

/**
 * A repeat gets the answer again only this soon after it went out. In the recorded sessions of
 * #206188 such repeats came 0.3 to 0.8 s after the answer; the rest is margin. The window only
 * bounds how long an answer can be given again: what tells a repeat from a new request is that
 * the person was not heard in between.
 */
const ANSWERED_CALL_REPEAT_WINDOW_MS = 3_000;

/** A function response as plain data, the way it comes out of JSON normalization. */
type ToolResponse = Pick<FunctionResponse, keyof FunctionResponse>;

/**
 * Whether the person starts or stops speaking. The SDK renames the wire field `type` to
 * `voiceActivityType` only for Vertex AI; a Gemini API message arrives the way it was sent.
 */
function voiceActivityType(activity: VoiceActivity): string | undefined {
  const sent: VoiceActivity & { type?: string } = activity;
  return sent.voiceActivityType ?? sent.type;
}

type GoogleLivePendingCall = {
  name: string;
  args: unknown;
  /** Provider call ids still waiting for the answer. The first one speaks, the rest stay silent. */
  ids: string[];
  /** Latest working result, replayed to a repeat that joins afterwards. */
  working?: { response: ToolResponse; atMs: number };
  /** No repeat joins anymore: the answer is on its way, or the person has spoken since. */
  closed?: true;
  /** The answer waits for a reconnect. The host is done with the call, the provider is not. */
  answerQueued?: true;
  /** Connection the call came in on. */
  connection: object | null;
};

/** A consult answer that went out and that the person has not spoken after. */
type GoogleLiveAnsweredCall = {
  name: string;
  args: unknown;
  response: ToolResponse;
  sentAtMs: number;
  /** A repeat on another connection may mean the answer got lost: it starts normally. */
  connection: object;
  /** Provider ids the answer went to. The provider discards it by cancelling one of them. */
  ids: readonly string[];
};

function silentResponse(response: ToolResponse, id: string): ToolResponse {
  return { ...response, id, scheduling: FunctionResponseScheduling.SILENT };
}

/** One copy of the result per waiting provider id: the first as given, the rest silent. */
function addressed(response: ToolResponse, ids: readonly string[]): ToolResponse[] {
  return ids.map((id, index) => (index === 0 ? { ...response, id } : silentResponse(response, id)));
}

/** Whether the remembered answer is the one to this call on this connection. */
function answersCall(
  answer: GoogleLiveAnsweredCall,
  name: string,
  args: unknown,
  connection: object | null,
): boolean {
  return (
    answer.connection === connection && answer.name === name && isDeepStrictEqual(answer.args, args)
  );
}

/**
 * Whether a final result is an answer a repeat may be given again. Two kinds are not: a failure,
 * which the Live API reads from an `error` key, and a consult the host cancelled, for example
 * along with the Talk turn, which it ends with `status: "cancelled"`.
 */
function isAnswer(response: ToolResponse): boolean {
  const result = response.response;
  return !result || (!Object.hasOwn(result, "error") && result.status !== "cancelled");
}

export class GoogleLivePendingCalls {
  /** Keyed by the call id the host knows. */
  private readonly calls = new Map<string, GoogleLivePendingCall>();
  private answered: GoogleLiveAnsweredCall[] = [];
  /** The provider reported that the person began to speak and not yet that they stopped. */
  private utteranceOpen = false;
  /**
   * Signals still due for the utterance a call came in during. Every call and answer that is
   * open to repeats by then came after the start of that utterance, so they stay open.
   */
  private readonly ownUtterance = { end: false, transcript: false };

  /**
   * `send` returns false when the response could only be queued for a reconnect. A response
   * queued with `answerOf` is the answer of that host call and goes out through
   * `sendQueuedAnswer`, so it is addressed to the provider ids that are waiting by then.
   */
  constructor(private readonly send: (response: ToolResponse, answerOf?: string) => boolean) {}

  /** Name of a call the host may still submit a result for. */
  name(hostCallId: string): string | undefined {
    const call = this.calls.get(hostCallId);
    return call?.answerQueued ? undefined : call?.name;
  }

  /**
   * Track a call from the provider. Returns true when it repeats a pending call whose working
   * result is already out, or a call whose answer just went out: it then got that result and
   * must not reach the host.
   */
  receive(callId: string, name: string, args: unknown, connection: object | null): boolean {
    const nowMs = Date.now();
    const joinable = [...this.calls.values()].filter(
      (candidate) =>
        candidate.name === name &&
        candidate.working !== undefined &&
        !candidate.closed &&
        nowMs - candidate.working.atMs <= REPEATED_CALL_JOIN_WINDOW_MS &&
        isDeepStrictEqual(candidate.args, args),
    );
    // With several identical consults at work, nothing says which one the repeat belongs to.
    const call = joinable.length === 1 ? joinable[0] : undefined;
    if (call?.working) {
      try {
        this.send(silentResponse(call.working.response, callId));
        call.ids.push(callId);
        return true;
      } catch {
        // Without its working result the repeat cannot ride along; the host handles it.
      }
    }
    if (this.repeatAnswer(callId, name, args, connection, nowMs)) {
      return true;
    }
    this.calls.set(callId, { name, args, ids: [callId], connection });
    if (this.utteranceOpen) {
      // The call overtook the end of the utterance it answers.
      this.ownUtterance.end = true;
      this.ownUtterance.transcript = true;
    }
    return false;
  }

  /** Give a call that repeats a just answered one that answer again, without speaking it. */
  private repeatAnswer(
    callId: string,
    name: string,
    args: unknown,
    connection: object | null,
    nowMs: number,
  ): boolean {
    this.answered = this.answered.filter(
      (candidate) => nowMs - candidate.sentAtMs <= ANSWERED_CALL_REPEAT_WINDOW_MS,
    );
    const answer = this.answered.find((candidate) =>
      answersCall(candidate, name, args, connection),
    );
    if (!answer) {
      return false;
    }
    try {
      this.send(silentResponse(answer.response, callId));
      // The provider can discard this copy of the answer too, by cancelling it.
      answer.ids = [...answer.ids, callId];
      return true;
    } catch {
      // The model would wait for this call forever; the host handles it instead, and what it
      // answers then replaces the remembered answer.
      this.answered = this.answered.filter((candidate) => candidate !== answer);
      return false;
    }
  }

  /** Send the host's result to every provider id of the call; repeats stay silent. */
  submit(hostCallId: string, response: ToolResponse, final: boolean): void {
    const call = this.calls.get(hostCallId);
    if (!call) {
      return;
    }
    // Only a consult reports working first. Once the person has spoken, a repeat is a new request.
    const repeatable = call.working !== undefined && !call.closed;
    if (final) {
      call.closed = true;
    }
    for (const [index, copy] of addressed(response, call.ids).entries()) {
      if (index > 0) {
        this.sendSilent(copy);
      } else if (!this.send(copy, final ? hostCallId : undefined) && final) {
        // Who speaks the answer is decided when it goes out: until then the provider can still
        // cancel any of the ids. The call stays so that such a cancellation finds it.
        call.answerQueued = true;
        return;
      }
    }
    if (!final) {
      call.working = { response, atMs: Date.now() };
      return;
    }
    this.calls.delete(hostCallId);
    const { name, args, connection, ids } = call;
    // The newest result for a call replaces what was remembered for it. A failure or a
    // cancellation is not remembered: the model may ask again on purpose, and that call starts
    // normally.
    this.answered = this.answered.filter((answer) => !answersCall(answer, name, args, connection));
    if (repeatable && connection && isAnswer(response)) {
      this.answered.push({ name, args, response, sentAtMs: Date.now(), connection, ids });
    }
  }

  /**
   * The reconnect is done and a queued answer goes out, addressed to the provider ids that
   * still wait for it: exactly one of them speaks it. Only for a session that is set up again,
   * so that `send` sends.
   */
  sendQueuedAnswer(hostCallId: string, response: ToolResponse): void {
    const call = this.calls.get(hostCallId);
    this.calls.delete(hostCallId);
    for (const [index, copy] of addressed(response, call?.ids ?? []).entries()) {
      if (index > 0) {
        this.sendSilent(copy);
      } else {
        this.send(copy);
      }
    }
  }

  private sendSilent(copy: ToolResponse): void {
    try {
      this.send(copy);
    } catch {
      // The first call carries the result; an unreachable repeat is not a failure.
    }
  }

  /**
   * The provider cancelled one call id. Returns the host call to report as cancelled: only
   * once no provider id is left to answer it, so never for a repeat alone.
   */
  cancel(providerCallId: string): string | undefined {
    this.answered = this.answered.filter((answer) => !answer.ids.includes(providerCallId));
    for (const [hostCallId, call] of this.calls) {
      if (!call.ids.includes(providerCallId)) {
        continue;
      }
      call.ids = call.ids.filter((id) => id !== providerCallId);
      if (call.ids.length > 0) {
        return undefined;
      }
      this.calls.delete(hostCallId);
      return hostCallId;
    }
    return undefined;
  }

  /**
   * Close to repeats when the provider reports that the person speaks or interrupted. The
   * transcript of what the person said may only arrive after the model's next call; the start
   * of the utterance and the interruption come before it. The end and the transcript of an
   * utterance that a call came in during do not close: the person has not spoken since.
   */
  observe(message: LiveServerMessage): void {
    const content = message.serverContent;
    if (content?.interrupted) {
      this.closeToRepeats();
    }
    if (message.voiceActivity) {
      this.observeVoiceActivity(voiceActivityType(message.voiceActivity));
    }
    if (content?.inputTranscription) {
      if (this.ownUtterance.transcript) {
        this.ownUtterance.transcript = false;
      } else {
        this.closeToRepeats();
      }
    }
  }

  private observeVoiceActivity(type: string | undefined): void {
    if (type === VoiceActivityType.ACTIVITY_END && this.ownUtterance.end) {
      this.utteranceOpen = false;
      this.ownUtterance.end = false;
      return;
    }
    this.closeToRepeats();
    this.utteranceOpen = type === VoiceActivityType.ACTIVITY_START;
  }

  /** The person was heard or a user turn went out: a later identical call may be a new request. */
  closeToRepeats(): void {
    for (const call of this.calls.values()) {
      call.closed = true;
    }
    this.answered = [];
    this.ownUtterance.end = false;
    this.ownUtterance.transcript = false;
  }

  clear(): void {
    this.calls.clear();
    this.answered = [];
    this.utteranceOpen = false;
    this.ownUtterance.end = false;
    this.ownUtterance.transcript = false;
  }
}
