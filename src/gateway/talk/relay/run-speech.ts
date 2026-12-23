import { sanitizeUserFacingText } from "../../../agents/embedded-agent-helpers/sanitize-user-facing-text.js";
import { onAgentEventForRun } from "../../../infra/agent-events.js";
import { BoundedSerialQueue } from "../../../shared/bounded-serial-queue.js";
import { createDeferredCore, type Deferred } from "../../../shared/deferred.js";
import { readSpeakableRealtimeVoiceToolResult } from "../../../talk/consult-question.js";
import { resolveOwnedActiveTalkRunTarget } from "../run-ownership.js";
import {
  broadcastToOwner,
  relaySessions,
  type RelayAgentRun,
  type RelayAgentRunRegistration,
  type RelaySession,
} from "./state.js";

type SpeechResponse = {
  done: Deferred;
  timer?: ReturnType<typeof setTimeout>;
  muted: boolean;
  mark?: string;
};

type SpokenRun = {
  registration: RelayAgentRunRegistration;
  signal: AbortSignal;
  callId?: string;
  unsubscribe: () => void;
  completed: boolean;
};

export function buildRelayConsultSpeechPrompt(text: string): string {
  return [
    "OpenClaw finished checking. Speak this result naturally and concisely.",
    "Do not mention tool calls, JSON, or internal routing.",
    "",
    text,
  ].join("\n");
}

export function getRelayRunSpeech(session: RelaySession): RelayRunSpeech {
  return (session.runSpeech ??= new RelayRunSpeech(session));
}

export class RelayRunSpeech {
  private readonly queue = new BoundedSerialQueue({
    maxPendingCount: 32,
    maxPendingWeight: 128 * 1024,
  });
  private readonly runs = new Map<string, SpokenRun>();
  private response?: SpeechResponse;
  private markSequence = 0;
  private cancellation = new AbortController();
  private interrupting = false;
  private readonly interruptedProviderCalls = new Set<string>();
  private readonly retiredProviderCalls = new Set<string>();

  constructor(private readonly session: RelaySession) {}

  get active(): boolean {
    return (
      this.interrupting ||
      !this.queue.isIdle ||
      [...this.runs.values()].some((run) => run.callId !== undefined && !run.completed)
    );
  }

  get muted(): boolean {
    return this.response?.muted === true;
  }

  activate(): void {
    const session = this.session;
    const target = resolveOwnedActiveTalkRunTarget({
      clientConnId: session.connId,
      sessionTarget: session.sessionTarget,
      scope: { kind: "voice-session", voiceSessionId: session.id },
    });
    if (!target?.signal || this.runs.has(target.runId)) {
      return;
    }
    const slot = [...session.activeAgentToolCalls].find(
      ([, registration]) => registration.run.runId === target.runId && registration.isCurrent(),
    );
    const registration = slot?.[1] ?? session.activeAgentRuns.get(target.runId)?.standalone;
    if (!registration?.isCurrent() || (!slot && !registration.appendContinuation)) {
      return;
    }
    const callId = slot?.[0];
    const run: SpokenRun = {
      registration,
      signal: target.signal,
      callId,
      completed: false,
      unsubscribe: () => {},
    };
    let cursor: { itemId?: string; text: string; start: number } | undefined;
    const speakSegment = (text: string) => {
      const speakable = readSpeakableRealtimeVoiceToolResult(
        { result: sanitizeUserFacingText(text, { streaming: true }) },
        { maxChars: 1_800 },
      );
      if (speakable && registration.appendContinuation) {
        if (!registration.appendContinuation(speakable)) {
          this.fail();
        }
      } else if (speakable) {
        this.speak(
          "OpenClaw has an update. Speak it naturally and concisely, then wait for further results.\n\n" +
            speakable,
          () => !run.signal.aborted && !registration.run.detached,
        );
      }
    };
    const flush = () => {
      if (cursor) {
        const text = cursor.text.slice(cursor.start);
        cursor.start = cursor.text.length;
        if (text.trim()) {
          speakSegment(text);
        }
      }
    };
    run.unsubscribe = onAgentEventForRun(target.runId, (event) => {
      if (
        run.completed ||
        !registration.isCurrent() ||
        !target.isCurrent() ||
        relaySessions.get(session.id) !== session
      ) {
        return;
      }
      const data = event.data;
      if (event.stream === "assistant") {
        if (typeof data.completedText === "string" && data.completedText.trim()) {
          speakSegment(data.completedText);
          cursor = undefined;
          return;
        }
        const delta = typeof data.delta === "string" ? data.delta : undefined;
        if (typeof data.text !== "string" && delta === undefined) {
          return;
        }
        const itemId = typeof data.itemId === "string" ? data.itemId : undefined;
        if (cursor && cursor.itemId !== itemId) {
          flush();
          cursor = undefined;
        }
        const text = typeof data.text === "string" ? data.text : (cursor?.text ?? "") + delta;
        const start = cursor
          ? text.startsWith(cursor.text.slice(0, cursor.start))
            ? cursor.start
            : 0
          : delta && data.replace !== true && text.endsWith(delta)
            ? text.length - delta.length
            : 0;
        cursor = { itemId, text, start };
      } else if (event.stream === "item" && data.kind === "preamble" && data.phase === "end") {
        const sameItem = typeof data.itemId === "string" && cursor?.itemId === data.itemId;
        const alreadySpoken =
          sameItem && cursor && cursor.text.length > 0 && cursor.start === cursor.text.length;
        if (!sameItem) {
          flush();
        }
        cursor = undefined;
        if (!alreadySpoken && typeof data.progressText === "string") {
          speakSegment(data.progressText);
        }
      } else if (
        (event.stream === "tool" || (event.stream === "item" && data.kind === "tool")) &&
        data.phase === "start"
      ) {
        flush();
      }
    });
    this.runs.set(target.runId, run);
    if (registration.appendContinuation) {
      return;
    }
    if (this.response) {
      this.response.timer ??= setTimeout(() => this.fail(), 120_000).unref();
    } else {
      this.response = this.reserveResponse(false);
      if (session.outputOwnership.phase === "unowned") {
        this.responseDone(false);
      }
    }
  }

  owns(runId: string): boolean {
    const run = this.runs.get(runId);
    return Boolean(run && !run.signal.aborted && !run.registration.run.detached);
  }

  releaseRun(run: RelayAgentRun): void {
    const speech = this.runs.get(run.runId);
    if (speech) {
      speech.unsubscribe();
      speech.unsubscribe = () => {};
      if (speech.callId === undefined) {
        this.runs.delete(run.runId);
      }
    }
  }

  finishCall(callId: string): void {
    for (const run of this.runs.values()) {
      if (run.callId === callId) {
        run.completed = true;
        run.unsubscribe();
      }
    }
  }

  speak(text: string, isCurrent: () => boolean = () => true): void {
    const submitted = this.submit(() => this.session.bridge.sendUserMessage(text), {
      weight: Buffer.byteLength(text),
      isCurrent,
    });
    void submitted?.catch(() => this.fail());
  }

  submit(
    send: () => void | Promise<void>,
    options: {
      muted?: boolean;
      noResponse?: boolean;
      weight?: number;
      isCurrent?: () => boolean;
    } = {},
  ): void | Promise<void> {
    if (options.isCurrent?.() === false) {
      return;
    }
    if (!this.active) {
      if (!options.noResponse) {
        this.completeResponse();
        this.response = this.reserveResponse(options.muted === true);
      }
      return send();
    }
    const epoch = this.session.toolResultEpoch;
    const signal = this.cancellation.signal;
    const sent = createDeferredCore();
    const admission = this.queue.enqueue(
      async () => {
        try {
          await this.response?.done.promise;
          if (
            relaySessions.get(this.session.id) !== this.session ||
            this.session.closing ||
            signal.aborted ||
            this.session.toolResultEpoch !== epoch ||
            options.isCurrent?.() === false
          ) {
            return;
          }
          const response = options.noResponse
            ? undefined
            : this.reserveResponse(options.muted === true);
          this.response = response;
          await send();
          sent.resolve();
          await response?.done.promise;
        } catch (error) {
          sent.reject(error);
          throw error;
        } finally {
          sent.resolve();
        }
      },
      { weight: options.weight },
    );
    if (!admission.accepted) {
      this.fail();
      throw new Error("Realtime Talk speech queue is full");
    }
    void admission.completion.catch(() => this.fail());
    return sent.promise;
  }

  responseDone(cancelled: boolean): void {
    this.interrupting = false;
    const response = this.response;
    if (!response) {
      return;
    }
    if (cancelled || !this.active || response.muted) {
      this.completeResponse();
      return;
    }
    if (!response.mark) {
      response.mark = "relay-speech:" + this.session.id + ":" + ++this.markSequence;
      broadcastToOwner(this.session, { type: "mark", markName: response.mark });
    }
  }

  acknowledge(mark: string): boolean {
    if (this.response?.mark !== mark) {
      return false;
    }
    this.completeResponse();
    return true;
  }

  interrupt(): void {
    this.interrupting = true;
    this.response ??= this.reserveResponse(false);
    this.preserveProviderCalls();
  }

  preserveProviderCalls(): void {
    for (const callId of this.session.providerToolCallIds.values()) {
      if (!this.session.toolCalls.isProviderCompleted(callId)) {
        this.interruptedProviderCalls.add(callId);
      }
    }
  }

  preserveProviderCancellation(callId: string): boolean {
    if (!this.interruptedProviderCalls.delete(callId)) {
      return false;
    }
    this.retiredProviderCalls.add(callId);
    return true;
  }

  isRetiredProviderCall(callId: string): boolean {
    return this.retiredProviderCalls.has(callId);
  }

  takeRetiredProviderCall(callId: string): boolean {
    return this.retiredProviderCalls.delete(callId);
  }

  cancel(): void {
    this.interrupting = false;
    this.cancellation.abort();
    this.cancellation = new AbortController();
    this.interruptedProviderCalls.clear();
    this.retiredProviderCalls.clear();
    for (const run of this.runs.values()) {
      run.completed = true;
      run.unsubscribe();
    }
    this.completeResponse();
  }

  close(): void {
    this.queue.seal();
    this.cancel();
    this.runs.clear();
  }

  private reserveResponse(muted: boolean): SpeechResponse {
    return {
      done: createDeferredCore(),
      muted,
      ...(this.active ? { timer: setTimeout(() => this.fail(), 120_000).unref() } : {}),
    };
  }

  private completeResponse(): void {
    const response = this.response;
    this.response = undefined;
    if (response) {
      clearTimeout(response.timer);
      response.done.resolve();
    }
  }

  private fail(): void {
    this.close();
    this.session.failSession("Talk could not finish playing the reply. Please reconnect.");
  }
}
