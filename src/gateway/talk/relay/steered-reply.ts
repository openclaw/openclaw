import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  buildAgentRunTerminalOutcome,
  classifyAgentRunTerminalOutcome,
} from "../../../agents/agent-run-terminal-outcome.js";
import { isSilentReplyText } from "../../../auto-reply/tokens.js";
import { onAgentEventForRun, type AgentEventPayload } from "../../../infra/agent-events.js";
import {
  onSessionTranscriptUpdate,
  type SessionTranscriptUpdate,
} from "../../../sessions/transcript-events.js";
import { runOutsideAsyncWorkScope } from "../../../shared/async-work-scope.js";
import { extractAssistantPhaseText } from "../../../shared/chat-message-content.js";
import { RUN_FAILURE_FALLBACK_SUMMARY } from "../../../shared/run-failure-notice.js";
import { buildRealtimeVoiceAgentCancelProviderResult } from "../../../talk/agent-run-control-shared.js";
import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import type { RealtimeVoiceToolResultOptions } from "../../../talk/provider-types.js";
import { waitForAgentJob } from "../../agent-turn/agent-job.js";
import {
  buildAlreadyDeliveredToolResult,
  buildLaterReplySpeechPrompt,
  FORCED_CONSULT_RESULT_MAX_CHARS,
} from "./forced-consults.js";
import { suppressedToolResultOptions } from "./provider-results.js";
import {
  RELAY_SESSION_TTL_MS,
  relaySessions,
  type RelaySession,
  type SteeredReplies,
} from "./state.js";

const MAX_WAITING_LATER_ENTRIES = 4;
const MAX_ATTEMPTS = 5;
const FAILURE_TEXT = `${RUN_FAILURE_FALLBACK_SUMMARY} Please try again.`;
const TIMEOUT_TEXT = "Your request timed out. Try again with a smaller request.";
const MORE_IN_CHAT_TEXT = "There are more messages in the chat.";

type SubmitToolResult = (params: {
  callId: string;
  result: unknown;
  options?: RealtimeVoiceToolResultOptions;
}) => void | Promise<void>;

/** Speaks what a running agent turn answers to consults that were steered into it. */
export class SteeredReplyFollower implements SteeredReplies {
  private readonly epoch: number;
  private readonly callIds: string[] = [];
  private unanswered: string[] = [];
  private joinedMidReply: string[] = [];
  private readonly closingSpokenByCaller: boolean;
  private readonly unsubscribes: Array<() => void>;
  private itemId: string | undefined;
  private seenText: string | undefined;
  private segmentStart = 0;
  private completedText: string | undefined;
  private startedBeforeSteer = false;
  private lastReply: string | undefined;
  private waitingTexts: string[] | undefined;
  private readonly waitingAnswers = new Set<{ recipient?: string; callIds: string[] }>();
  private readonly unheardAnswers = new Map<string, string>();
  private discarded = false;
  private waitingLaterEntries = 0;
  private preambleOpen = false;
  private ended = false;

  constructor(
    private readonly session: RelaySession,
    private readonly runId: string,
    private readonly submit: SubmitToolResult,
  ) {
    this.epoch = session.toolResultEpoch;
    this.closingSpokenByCaller = resolveClientVoiceRunBinding(runId)?.voiceSessionId === session.id;
    this.unsubscribes = [
      onAgentEventForRun(runId, (event) => this.observe(event)),
      onSessionTranscriptUpdate((update) => this.observeSentReply(update)),
    ];
    void runOutsideAsyncWorkScope(() =>
      waitForAgentJob({ runId, timeoutMs: RELAY_SESSION_TTL_MS }),
    ).then((job) => this.finish(job));
  }

  get isCurrent(): boolean {
    return (
      relaySessions.get(this.session.id) === this.session &&
      this.session.toolResultEpoch === this.epoch
    );
  }

  add(callId: string): void {
    this.speakCompleted();
    this.callIds.push(callId);
    const isMidReply = this.preambleOpen || this.openText().trim() !== "";
    (isMidReply ? this.joinedMidReply : this.unanswered).push(callId);
  }

  holds(callId: string): boolean {
    return this.callIds.includes(callId);
  }

  stop(): void {
    this.unsubscribe();
    if (this.session.steeredReplies.get(this.runId) === this) {
      this.session.steeredReplies.delete(this.runId);
    }
  }

  private unsubscribe(): void {
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
  }

  /** The agent may answer with the `message` tool, which reaches the chat without assistant text. */
  private observeSentReply({ runId, message }: SessionTranscriptUpdate): void {
    if (runId !== this.runId || !this.isCurrent) {
      return;
    }
    const mirror = asOptionalRecord(asOptionalRecord(message)?.openclawDeliveryMirror);
    const isClosing = mirror?.final !== false;
    if (mirror?.kind !== "message-tool-source-reply" || (isClosing && this.closingSpokenByCaller)) {
      return;
    }
    this.flush();
    this.speak(extractAssistantPhaseText(message) ?? "");
  }

  private observe({ stream, data }: AgentEventPayload): void {
    if (!this.isCurrent) {
      this.stop();
      return;
    }
    if (stream === "assistant") {
      this.observeText(data);
    } else if (stream === "item" && data.kind === "preamble") {
      if (data.phase === "end" && typeof data.progressText === "string") {
        const joined = this.preambleOpen ? this.joinedMidReply.splice(0) : [];
        this.flush();
        this.speak(data.progressText);
        this.unanswered.push(...joined);
      } else {
        this.preambleOpen = true;
      }
    } else if ((stream === "tool" || stream === "item") && data.phase === "start") {
      this.flush();
    }
  }

  private observeText(data: AgentEventPayload["data"]): void {
    if (typeof data.completedText === "string") {
      this.speakCompleted();
      const isNew = this.seenText !== undefined && !this.startedBeforeSteer;
      this.startedBeforeSteer = false;
      this.segmentStart = this.seenText?.length ?? 0;
      if (isNew) {
        this.completedText = data.completedText;
      } else {
        this.admitJoined();
      }
      return;
    }
    const delta = typeof data.delta === "string" ? data.delta : "";
    const itemId = typeof data.itemId === "string" ? data.itemId : undefined;
    if (this.seenText !== undefined && this.itemId !== itemId) {
      this.flush();
      this.seenText = "";
      this.segmentStart = 0;
    }
    const text = typeof data.text === "string" ? data.text : (this.seenText ?? "") + delta;
    if (this.seenText === undefined) {
      const earlier = delta ? text.slice(0, -delta.length) : "";
      this.segmentStart = earlier.length;
      this.startedBeforeSteer =
        earlier.trim() !== "" && !earlier.endsWith("\n\n") && !delta.startsWith("\n\n");
    } else if (!text.startsWith(this.seenText.slice(0, this.segmentStart))) {
      this.segmentStart = 0;
    }
    this.itemId = itemId;
    this.seenText = text;
    if (text.slice(this.segmentStart).trim()) {
      this.speakCompleted();
    }
  }

  private openText(): string {
    return this.seenText?.slice(this.segmentStart) ?? "";
  }

  private flush(): void {
    this.speakCompleted();
    const text = this.startedBeforeSteer ? "" : this.openText();
    this.startedBeforeSteer = false;
    this.preambleOpen = false;
    this.segmentStart = this.seenText?.length ?? 0;
    this.speak(text);
    this.admitJoined();
  }

  private speakCompleted(): void {
    const text = this.completedText;
    if (text !== undefined) {
      this.completedText = undefined;
      this.speak(text);
      this.admitJoined();
    }
  }

  private admitJoined(): void {
    this.unanswered.push(...this.joinedMidReply.splice(0));
  }

  private restoreWithdrawn(): void {
    const withdrawn = [...this.waitingAnswers].filter(
      ({ recipient }) => !recipient || this.stillOpen([recipient]).length === 0,
    );
    this.unanswered.unshift(
      ...withdrawn.flatMap(({ callIds }) => this.stillOpen(callIds.splice(0))),
    );
  }

  private speak(rawText: string): void {
    this.restoreWithdrawn();
    const text = rawText.trim();
    const isRepeat = text === this.lastReply && this.unanswered.length === 0;
    if (!text || isRepeat || isSilentReplyText(text)) {
      return;
    }
    this.lastReply = text;
    const callIds = this.unanswered;
    this.unanswered = [];
    const isLater = callIds.length === 0;
    if (isLater && !this.ended && this.waitingLaterEntries >= MAX_WAITING_LATER_ENTRIES) {
      return;
    }
    const joined = [...(this.waitingTexts ?? []), text].join("\n\n");
    if (this.waitingTexts && isLater && joined.length <= FORCED_CONSULT_RESULT_MAX_CHARS) {
      this.waitingTexts.push(text);
      return;
    }
    if (isLater) {
      this.waitingLaterEntries += 1;
    }
    const isOverflow =
      isLater && !this.ended && this.waitingLaterEntries === MAX_WAITING_LATER_ENTRIES;
    const texts = [isOverflow ? MORE_IN_CHAT_TEXT : text];
    this.waitingTexts = texts;
    const answer = { recipient: this.stillOpen(callIds).at(-1), callIds };
    this.waitingAnswers.add(answer);
    this.session.speech.enqueue({
      owner: this,
      run: () => {
        if (this.waitingTexts === texts) {
          this.waitingTexts = undefined;
        }
        if (isLater) {
          this.waitingLaterEntries -= 1;
        }
        this.restoreWithdrawn();
        this.waitingAnswers.delete(answer);
        return this.deliver(isLater ? texts : texts.slice(1), texts, answer.callIds);
      },
    });
  }

  private deliver(
    laterTexts: string[],
    texts: string[],
    callIds: string[],
  ): Array<void | Promise<void>> {
    const open = this.stillOpen(callIds);
    if (open.length > 0) {
      return open.map((callId, index) =>
        index === open.length - 1
          ? this.answer(callId, texts.join("\n\n"))
          : this.settle(callId, buildAlreadyDeliveredToolResult(), true),
      );
    }
    const text = laterTexts.join("\n\n");
    return text
      ? [this.say(() => this.session.bridge.sendUserMessage(buildLaterReplySpeechPrompt(text)))]
      : [];
  }

  private answer(callId: string, text: string): Promise<void> {
    this.unheardAnswers.set(callId, text);
    return this.say(
      () => this.settle(callId, { result: text }),
      () => this.stillOpen([callId]).length > 0,
    );
  }

  /** Repeats a refused submission a few times while everything later waits behind it. */
  private async say(
    submit: () => void | Promise<void>,
    isWanted = () => true,
    attempt = 1,
  ): Promise<void> {
    try {
      await this.session.speech.speak(submit);
    } catch (error) {
      if (attempt < MAX_ATTEMPTS && this.isCurrent && !this.discarded) {
        this.session.speech.retry({
          owner: this,
          run: () => (isWanted() ? [this.say(submit, isWanted, attempt + 1)] : []),
        });
      }
      if (attempt === 1) {
        throw error;
      }
    }
  }

  private discardWaiting(): void {
    this.discarded = true;
    this.session.speech.drop(this);
  }

  private finish(job: Awaited<ReturnType<typeof waitForAgentJob>>): void {
    this.unsubscribe();
    this.ended = true;
    if (!this.isCurrent) {
      this.stop();
      return;
    }
    const outcome = job
      ? classifyAgentRunTerminalOutcome(buildAgentRunTerminalOutcome(job))
      : "failure";
    let result: unknown = {
      error: outcome === "timeout" ? TIMEOUT_TEXT : FAILURE_TEXT,
    };
    let silent = this.closingSpokenByCaller;
    if (outcome === "cancellation") {
      this.discardWaiting();
      result = buildRealtimeVoiceAgentCancelProviderResult();
      silent = true;
    } else if (outcome === "success") {
      if (!this.closingSpokenByCaller) {
        this.flush();
      }
      result = silent
        ? buildAlreadyDeliveredToolResult()
        : { result: "OpenClaw finished with no text." };
    } else if (silent || this.stillOpen(this.callIds).length > 0) {
      this.discardWaiting();
    }
    this.session.speech.enqueue({
      owner: this,
      run: () => {
        this.stop();
        const open = this.stillOpen(this.callIds);
        return open.map((callId, index) => {
          const answer = outcome === "success" ? this.unheardAnswers.get(callId) : undefined;
          if (answer !== undefined) {
            return this.answer(callId, answer);
          }
          return silent || index < open.length - 1
            ? this.settle(callId, result, true)
            : this.say(
                () => this.settle(callId, result),
                () => this.stillOpen([callId]).length > 0,
              );
        });
      },
    });
  }

  private stillOpen(callIds: string[]): string[] {
    const { toolCalls, pendingFinalToolResults } = this.session;
    return callIds.filter(
      (callId) =>
        !toolCalls.isAgentCompleted(callId) &&
        !toolCalls.hasCancelled(callId) &&
        !pendingFinalToolResults.has(callId),
    );
  }

  private async settle(callId: string, result: unknown, silent = false): Promise<void> {
    const isForced = this.session.harness.forcedConsults
      .handles()
      .some((handle) => handle.id === callId);
    const options = isForced
      ? { suppressResponse: true }
      : suppressedToolResultOptions(this.session);
    await this.submit({ callId, result, ...(silent && options ? { options } : {}) });
  }
}

/** Current followers; ones retired by a cancelled turn or continuity reset are removed. */
export function currentSteeredReplies(session: RelaySession): SteeredReplies[] {
  const followers = [...session.steeredReplies.values()];
  return followers.filter((follower) => {
    if (!follower.isCurrent) {
      follower.stop();
    }
    return follower.isCurrent;
  });
}
