/**
 * Function calls the host still owes Google Live a result for.
 *
 * The model sometimes repeats a consult call with identical arguments while the first one is
 * still working. Such a repeat rides along with the first call instead of reaching the host as
 * a second consult, and its results stay silent so the answer is spoken once. Only consult
 * calls ever have a working result, so only they can be joined. Once the person has spoken
 * again, an identical call may be a new request and starts normally.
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
  /** Provider call ids this call answers. The first one speaks, the others are repeats. */
  ids: string[];
  /** Latest working result, replayed to a repeat that joins afterwards. */
  working?: { response: ToolResponse; atMs: number };
  /** No repeat joins anymore: the answer is on its way, or the person has spoken since. */
  closed?: true;
};

function silentResponse(response: ToolResponse, id: string): ToolResponse {
  return { ...response, id, scheduling: FunctionResponseScheduling.SILENT };
}

export class GoogleLivePendingCalls {
  /** Keyed by the call id the host knows. */
  private readonly calls = new Map<string, GoogleLivePendingCall>();
  /** Repeat ids the host never saw, so a late cancellation is not reported for them. */
  private readonly repeatIds = new Set<string>();

  /** `send` returns false when the response could only be queued for a reconnect. */
  constructor(private readonly send: (response: ToolResponse) => boolean) {}

  name(hostCallId: string): string | undefined {
    return this.calls.get(hostCallId)?.name;
  }

  /**
   * Track a call from the provider. Returns true when it repeats a pending call whose working
   * result is already out: it then got that working result and must not reach the host.
   */
  receive(callId: string, name: string, args: unknown): boolean {
    const nowMs = Date.now();
    const call = [...this.calls.values()].findLast(
      (candidate) =>
        candidate.name === name &&
        candidate.working !== undefined &&
        !candidate.closed &&
        nowMs - candidate.working.atMs <= REPEATED_CALL_JOIN_WINDOW_MS &&
        isDeepStrictEqual(candidate.args, args),
    );
    if (call?.working) {
      try {
        this.send(silentResponse(call.working.response, callId));
        call.ids.push(callId);
        this.repeatIds.add(callId);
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
    let live = true;
    for (const [index, id] of call.ids.entries()) {
      if (index === 0) {
        live = this.send({ ...response, id });
        continue;
      }
      try {
        // A queued answer can lose its speaking copy to a cancellation on reconnect, so there
        // every copy stays speakable.
        this.send(final && !live ? { ...response, id } : silentResponse(response, id));
      } catch {
        // The first call carries the result; an unreachable repeat is not a failure.
      }
    }
    if (final) {
      this.calls.delete(hostCallId);
    } else {
      call.working = { response, atMs: Date.now() };
    }
  }

  /**
   * The provider cancelled one call id. Returns the host call to report as cancelled: only
   * once no provider id is left to answer it, and never a repeat the host did not see.
   * `hadQueuedResponse` keeps reporting ids whose result was still queued for a reconnect.
   */
  cancel(providerCallId: string, hadQueuedResponse: boolean): string | undefined {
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
    return hadQueuedResponse && !this.repeatIds.has(providerCallId) ? providerCallId : undefined;
  }

  /** The person spoke: a later identical call may be a new request. */
  closeToRepeats(): void {
    for (const call of this.calls.values()) {
      call.closed = true;
    }
  }

  clear(): void {
    this.calls.clear();
    this.repeatIds.clear();
  }
}
