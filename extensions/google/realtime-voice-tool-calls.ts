import { isDeepStrictEqual } from "node:util";
import {
  FunctionResponseScheduling,
  VoiceActivityType,
  type FunctionResponse,
  type LiveServerMessage,
  type VoiceActivity,
} from "@google/genai";

const REPEATED_CALL_JOIN_WINDOW_MS = 10_000;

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
  turn: { spoke: boolean };
};

function silentResponse(response: ToolResponse, id: string): ToolResponse {
  return { ...response, id, scheduling: FunctionResponseScheduling.SILENT };
}

function addressed(response: ToolResponse, ids: readonly string[]): ToolResponse[] {
  return ids.map((id, index) => (index === 0 ? { ...response, id } : silentResponse(response, id)));
}

function isSameCall(call: { name: string; args: unknown }, name: string, args: unknown): boolean {
  return call.name === name && isDeepStrictEqual(call.args, args);
}

export class GoogleLivePendingCalls {
  private readonly calls = new Map<string, GoogleLivePendingCall>();
  private utteranceOpen = false;
  private readonly ownUtterance = { end: false, transcript: false };

  constructor(private readonly send: (responses: ToolResponse[], hostCallId?: string) => boolean) {}

  get(hostCallId: string): Pick<GoogleLivePendingCall, "name" | "turn"> | undefined {
    const call = this.calls.get(hostCallId);
    return call?.answerQueued ? undefined : call;
  }

  receive(
    callId: string,
    name: string,
    args: unknown,
    turn: GoogleLivePendingCall["turn"],
  ): boolean {
    const open = [...this.calls.values()].filter((other) => isSameCall(other, name, args));
    const call = open.length === 1 ? open[0] : undefined;
    if (
      call?.working &&
      !call.closed &&
      Date.now() - call.working.atMs <= REPEATED_CALL_JOIN_WINDOW_MS
    ) {
      try {
        if (this.send([silentResponse(call.working.response, callId)])) {
          call.ids.push(callId);
          return true;
        }
      } catch {}
    }
    this.calls.set(callId, { name, args, ids: [callId], turn });
    if (this.utteranceOpen) {
      this.ownUtterance.end = true;
      this.ownUtterance.transcript = true;
    }
    return false;
  }

  submit(hostCallId: string, response: ToolResponse, final: boolean): void {
    const call = this.calls.get(hostCallId);
    if (!call) {
      return;
    }
    if (!final) {
      this.send(addressed(response, call.ids), hostCallId);
      if (response.response?.status === "working") {
        call.working ??= { response, atMs: Date.now() };
      }
      return;
    }
    call.closed = true;
    if (this.send(addressed(response, call.ids), hostCallId)) {
      this.calls.delete(hostCallId);
    } else {
      call.answerQueued = true;
    }
  }

  sendQueued(hostCallId: string, response: ToolResponse): void {
    const call = this.calls.get(hostCallId);
    if (!response.willContinue) {
      this.calls.delete(hostCallId);
    }
    if (call) {
      this.send(addressed(response, call.ids));
    }
  }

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

  observe(message: LiveServerMessage): void {
    const content = message.serverContent;
    if (content?.interrupted) {
      this.closeToRepeats();
    }
    if (message.voiceActivity) {
      this.observeVoiceActivity(voiceActivityType(message.voiceActivity));
    }
    if (content?.inputTranscription?.text) {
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
    this.ownUtterance.end = false;
    this.ownUtterance.transcript = false;
  }

  clear(): void {
    this.calls.clear();
    this.utteranceOpen = false;
    this.ownUtterance.end = false;
    this.ownUtterance.transcript = false;
  }
}
