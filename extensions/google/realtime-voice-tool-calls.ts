import { isDeepStrictEqual } from "node:util";
import {
  FunctionResponseScheduling,
  VoiceActivityType,
  type FunctionResponse,
  type LiveServerMessage,
  type VoiceActivity,
} from "@google/genai";

const REPEATED_CALL_JOIN_WINDOW_MS = 10_000;

const ANSWERED_CALL_REPEAT_WINDOW_MS = 3_000;

type ToolResponse = Pick<FunctionResponse, keyof FunctionResponse>;

// The Gemini API sends `type`; the SDK renames it to `voiceActivityType` only for Vertex AI.
function voiceActivityType(activity: VoiceActivity): string | undefined {
  const sent: VoiceActivity & { type?: string } = activity;
  return sent.voiceActivityType ?? sent.type;
}

type GoogleLivePendingCall = {
  name: string;
  args: unknown;
  ids: string[];
  working?: { response: ToolResponse; atMs: number };
  closed?: true;
  answerQueued?: true;
  connection: object | null;
  turn: { spoke: boolean };
};

type GoogleLiveAnsweredCall = {
  name: string;
  args: unknown;
  response: ToolResponse;
  sentAtMs: number;
  connection: object;
  ids: readonly string[];
};

function silentResponse(response: ToolResponse, id: string): ToolResponse {
  return { ...response, id, scheduling: FunctionResponseScheduling.SILENT };
}

function addressed(response: ToolResponse, ids: readonly string[]): ToolResponse[] {
  return ids.map((id, index) => (index === 0 ? { ...response, id } : silentResponse(response, id)));
}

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

function isAnswer(response: ToolResponse): boolean {
  const result = response.response;
  return !result || (!Object.hasOwn(result, "error") && result.status !== "cancelled");
}

export class GoogleLivePendingCalls {
  private readonly calls = new Map<string, GoogleLivePendingCall>();
  private answered: GoogleLiveAnsweredCall[] = [];
  private utteranceOpen = false;
  private readonly ownUtterance = { end: false, transcript: false };

  constructor(private readonly send: (response: ToolResponse, answerOf?: string) => boolean) {}

  get(hostCallId: string): Pick<GoogleLivePendingCall, "name" | "turn"> | undefined {
    const call = this.calls.get(hostCallId);
    return call?.answerQueued ? undefined : call;
  }

  receive(
    callId: string,
    name: string,
    args: unknown,
    connection: object | null,
    turn: GoogleLivePendingCall["turn"],
  ): boolean {
    const nowMs = Date.now();
    const joinable = [...this.calls.values()].filter(
      (candidate) =>
        candidate.name === name &&
        candidate.working !== undefined &&
        !candidate.closed &&
        nowMs - candidate.working.atMs <= REPEATED_CALL_JOIN_WINDOW_MS &&
        isDeepStrictEqual(candidate.args, args),
    );
    const call = joinable.length === 1 ? joinable[0] : undefined;
    if (call?.working) {
      try {
        this.send(silentResponse(call.working.response, callId));
        call.ids.push(callId);
        return true;
      } catch {}
    }
    if (joinable.length < 2 && this.repeatAnswer(callId, name, args, connection, nowMs)) {
      return true;
    }
    this.calls.set(callId, { name, args, ids: [callId], connection, turn });
    if (this.utteranceOpen) {
      this.ownUtterance.end = true;
      this.ownUtterance.transcript = true;
    }
    return false;
  }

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
      answer.ids = [...answer.ids, callId];
      return true;
    } catch {
      this.answered = this.answered.filter((candidate) => candidate !== answer);
      return false;
    }
  }

  submit(hostCallId: string, response: ToolResponse, final: boolean): void {
    const call = this.calls.get(hostCallId);
    if (!call) {
      return;
    }
    const repeatable = call.working !== undefined && !call.closed;
    if (final) {
      call.closed = true;
    }
    for (const [index, copy] of addressed(response, call.ids).entries()) {
      if (index > 0) {
        this.sendSilent(copy);
      } else if (!this.send(copy, final ? hostCallId : undefined) && final) {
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
    this.answered = this.answered.filter((answer) => !answersCall(answer, name, args, connection));
    if (repeatable && connection && isAnswer(response)) {
      this.answered.push({ name, args, response, sentAtMs: Date.now(), connection, ids });
    }
  }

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
    } catch {}
  }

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
