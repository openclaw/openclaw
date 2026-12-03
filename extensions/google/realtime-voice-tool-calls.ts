/**
 * Function calls the host still owes Google Live a result for.
 *
 * The model sometimes repeats a consult call with identical arguments while the first one is
 * still working. Such a repeat rides along with the first call instead of reaching the host as
 * a second consult, and its results stay silent so the answer is spoken once. Only consult
 * calls ever have a working result, so only they can be joined. Once the person has spoken
 * again or interrupted, an identical call may be a new request and starts normally.
 */
import { isDeepStrictEqual } from "node:util";
import { FunctionResponseScheduling, type FunctionResponse } from "@google/genai";

/** A repeat joins only this soon after the working result; later calls start normally. */
const REPEATED_CALL_JOIN_WINDOW_MS = 10_000;

/** A function response as plain data, the way it comes out of JSON normalization. */
type ToolResponse = Pick<FunctionResponse, keyof FunctionResponse>;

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
};

function silentResponse(response: ToolResponse, id: string): ToolResponse {
  return { ...response, id, scheduling: FunctionResponseScheduling.SILENT };
}

/** One copy of the result per waiting provider id: the first as given, the rest silent. */
function addressed(response: ToolResponse, ids: readonly string[]): ToolResponse[] {
  return ids.map((id, index) => (index === 0 ? { ...response, id } : silentResponse(response, id)));
}

export class GoogleLivePendingCalls {
  /** Keyed by the call id the host knows. */
  private readonly calls = new Map<string, GoogleLivePendingCall>();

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
   * result is already out: it then got that working result and must not reach the host.
   */
  receive(callId: string, name: string, args: unknown): boolean {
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
    this.calls.set(callId, { name, args, ids: [callId] });
    return false;
  }

  /** Send the host's result to every provider id of the call; repeats stay silent. */
  submit(hostCallId: string, response: ToolResponse, final: boolean): void {
    const call = this.calls.get(hostCallId);
    if (!call) {
      return;
    }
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
    if (final) {
      this.calls.delete(hostCallId);
    } else {
      call.working = { response, atMs: Date.now() };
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

  /** The person spoke or interrupted: a later identical call may be a new request. */
  closeToRepeats(): void {
    for (const call of this.calls.values()) {
      call.closed = true;
    }
  }

  clear(): void {
    this.calls.clear();
  }
}
