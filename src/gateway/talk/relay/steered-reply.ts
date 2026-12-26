import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  buildAgentRunTerminalOutcome,
  classifyAgentRunTerminalOutcome,
} from "../../../agents/agent-run-terminal-outcome.js";
import { isSilentReplyText } from "../../../auto-reply/tokens.js";
import { onAgentEventForRun, type AgentEventPayload } from "../../../infra/agent-events.js";
import { onSteeredUserInput } from "../../../sessions/steered-input-events.js";
import {
  onSessionTranscriptUpdate,
  type SessionTranscriptUpdate,
} from "../../../sessions/transcript-events.js";
import { AsyncWorkScope, runOutsideAsyncWorkScope } from "../../../shared/async-work-scope.js";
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
const FAILURE_TEXT = `${RUN_FAILURE_FALLBACK_SUMMARY} Please try again.`;
const TIMEOUT_TEXT = "Your request timed out. Try again with a smaller request.";
const UNHEARD_TEXT = "The reply could not be spoken. It is in the chat.";
const NO_TEXT = "OpenClaw finished with no text.";
const MORE_IN_CHAT_TEXT = "There are more messages in the chat.";

/** Records a failure the caller hears with another call; some providers speak even silent results. */
function buildUnspokenFailure(text: string): Record<string, string> {
  return { status: "failed", message: `${text} The caller is told once. Do not repeat it.` };
}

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
  private startedBeforeSteer = false;
  private lastReply: string | undefined;
  private waitingTexts: string[] | undefined;
  private readonly waitingAnswers = new Set<{ recipient?: string; callIds: string[] }>();
  private readonly unheardCallIds = new Set<string>();
  /** Older consults whose newer one got the answer; the provider may refuse to close them. */
  private readonly answeredCallIds = new Set<string>();
  private readonly work = new AsyncWorkScope();
  private waitingLaterEntries = 0;
  private preambleOpen = false;
  /** Whether later texts answer a message that wasn't spoken here: the open one, and those after it. */
  private openInChat = false;
  private nextInChat = false;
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
      onSteeredUserInput((steeredRunId) => {
        if (steeredRunId === runId) {
          this.routeLaterTexts(true);
        }
      }),
    ];
    void runOutsideAsyncWorkScope(() =>
      this.work.track(() => waitForAgentJob({ runId, timeoutMs: RELAY_SESSION_TTL_MS })),
    ).then((job) => this.finish(job));
  }

  private get isCurrent(): boolean {
    return (
      relaySessions.get(this.session.id) === this.session &&
      this.session.toolResultEpoch === this.epoch
    );
  }

  add(callId: string): void {
    this.routeLaterTexts(false);
    this.callIds.push(callId);
    (this.isMidReply() ? this.joinedMidReply : this.unanswered).push(callId);
  }

  /** Runs for every accepted user message; `add` takes it back when the message is a consult of this call. */
  private routeLaterTexts(inChat: boolean): void {
    this.nextInChat = inChat;
    this.openInChat = this.isMidReply() ? this.openInChat : inChat;
  }

  private isMidReply(): boolean {
    return this.preambleOpen || this.openText().trim() !== "";
  }

  holds(callId: string): boolean {
    return this.callIds.includes(callId);
  }

  stop(): void {
    this.unsubscribe();
    this.work.beginClose();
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
    if (runId !== this.runId) {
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
    if (stream === "assistant") {
      this.observeText(data);
    } else if (stream === "item" && data.kind === "preamble") {
      if (data.phase === "end" && typeof data.progressText === "string") {
        const joined = this.preambleOpen ? this.joinedMidReply.splice(0) : [];
        const inChat = this.preambleOpen ? this.openInChat : this.nextInChat;
        this.flush();
        this.openInChat = inChat;
        this.speak(data.progressText);
        this.openInChat = this.nextInChat;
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
      this.observeCompleted(
        data.completedText,
        typeof data.streamedThrough === "number" ? data.streamedThrough : undefined,
        data.repeatsEarlierReply === true,
      );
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
    if (data.delta === undefined) {
      this.segmentStart = this.startOfWholeReply(text);
    } else if (this.seenText === undefined) {
      const earlier = delta ? text.slice(0, -delta.length) : "";
      this.segmentStart = earlier.length;
      this.startedBeforeSteer =
        data.startsReply !== true &&
        earlier.trim() !== "" &&
        !earlier.endsWith("\n\n") &&
        !delta.startsWith("\n\n");
    } else if (!text.startsWith(this.seenText.slice(0, this.segmentStart))) {
      this.segmentStart = 0;
    }
    this.itemId = itemId;
    this.seenText = text;
  }

  /** The CLI ends with the whole reply, which repeats what was streamed or was never streamed. */
  private startOfWholeReply(text: string): number {
    const seen = (this.seenText ?? "").trimEnd();
    if (this.openText().trim()) {
      return text.startsWith(seen) ? this.segmentStart : 0;
    }
    const reply = text.trim();
    const isRepeated = reply === this.lastReply || `\n\n${seen}`.endsWith(`\n\n${reply}`);
    return isRepeated ? text.length : 0;
  }

  /** Speaks a finished reply at once, as the agent may say nothing more until background work ends. */
  private observeCompleted(
    text: string,
    streamedThrough: number | undefined,
    repeatsEarlierReply: boolean,
  ): void {
    if (streamedThrough === undefined) {
      // This reply was never streamed, so any open text belongs to another one.
      this.speak(text, repeatsEarlierReply);
      return;
    }
    if (this.seenText === undefined || streamedThrough <= this.segmentStart) {
      // Text that began right where the reported reply ended is a reply of its own.
      this.startedBeforeSteer &&= streamedThrough !== this.segmentStart;
      return;
    }
    // The CLI may report a reply only after it has streamed the next one, which stays open.
    this.segmentStart = streamedThrough;
    if (!this.startedBeforeSteer) {
      this.speak(text);
    }
    this.startedBeforeSteer = false;
    this.admitJoined();
  }

  private openText(): string {
    return this.seenText?.slice(this.segmentStart) ?? "";
  }

  private flush(): void {
    const text = this.startedBeforeSteer ? "" : this.openText();
    this.startedBeforeSteer = false;
    this.preambleOpen = false;
    this.segmentStart = this.seenText?.length ?? 0;
    this.speak(text);
    this.admitJoined();
  }

  private admitJoined(): void {
    this.unanswered.push(...this.joinedMidReply.splice(0));
    this.openInChat = this.nextInChat;
  }

  private restoreWithdrawn(): void {
    const withdrawn = [...this.waitingAnswers].filter(
      ({ recipient }) => !recipient || this.stillOpen([recipient]).length === 0,
    );
    this.unanswered.unshift(
      ...withdrawn.flatMap(({ callIds }) => this.stillOpen(callIds.splice(0))),
    );
  }

  private speak(rawText: string, repeatsEarlierReply = false): void {
    this.restoreWithdrawn();
    const text = rawText.trim();
    const isLater = this.unanswered.length === 0;
    if (isLater && repeatsEarlierReply) {
      this.lastReply = text;
    }
    const isUnwanted = isLater && (text === this.lastReply || this.openInChat);
    if (!text || isUnwanted || isSilentReplyText(text)) {
      return;
    }
    this.lastReply = text;
    const callIds = this.unanswered;
    this.unanswered = [];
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
    const newest = open.at(-1);
    if (newest !== undefined) {
      return [this.answer(newest, texts.join("\n\n"), open.slice(0, -1))];
    }
    const text = laterTexts.join("\n\n");
    return text && this.canSpeakMessages ? [this.speakAsMessage(text)] : [];
  }

  /** A refused answer isn't repeated; the caller hears at the end of the run that it is in the chat. */
  private async answer(callId: string, text: string, older: string[]): Promise<void> {
    const isHeldBack = this.isResultHeldBack(callId);
    try {
      await (isHeldBack
        ? this.speakAsMessage(text)
        : this.session.speech.speak(() => this.settle(callId, { result: text })));
    } catch (error) {
      for (const unheard of [...older, callId]) {
        this.unheardCallIds.add(unheard);
      }
      throw error;
    }
    if (!this.isCurrent) {
      return;
    }
    const answered = isHeldBack ? [...older, callId] : older;
    for (const id of answered) {
      this.answeredCallIds.add(id);
    }
    await Promise.all(
      this.stillOpen(answered).map((id) =>
        this.settleSilently(id, {
          ...buildAlreadyDeliveredToolResult(),
          ...(id === callId ? { result: text } : {}),
        }),
      ),
    );
  }

  private get canSpeakMessages(): boolean {
    return this.session.bridge.bridge.sendUserMessage !== undefined;
  }

  /** Some providers speak no tool result while another call is open, but do speak a message. */
  private isResultHeldBack(callId: string): boolean {
    return (
      this.canSpeakMessages &&
      !this.isForced(callId) &&
      suppressedToolResultOptions(this.session) !== undefined &&
      [...this.session.activeAgentToolCalls.keys()].some((id) => id !== callId)
    );
  }

  private speakAsMessage(text: string): void | Promise<void> {
    return this.session.speech.speak(() =>
      this.session.bridge.sendUserMessage(buildLaterReplySpeechPrompt(text)),
    );
  }

  /** Speaks how the run ended for a consult that got no answer, and closes it. */
  private async settleAloud(callId: string, text: string, isFailure: boolean): Promise<void> {
    if (!this.isResultHeldBack(callId)) {
      await this.session.speech.speak(() =>
        this.settle(callId, isFailure ? { error: text } : { result: text }),
      );
      return;
    }
    try {
      await this.speakAsMessage(text);
    } finally {
      if (this.isCurrent) {
        await this.settleSilently(
          callId,
          isFailure
            ? buildUnspokenFailure(text)
            : { ...buildAlreadyDeliveredToolResult(), result: text },
        );
      }
    }
  }

  /** The caller misses nothing when this is refused, so it is logged and doesn't count as a Talk error. */
  private async settleSilently(callId: string, result: unknown): Promise<void> {
    try {
      await this.session.speech.handleRefusal(() => this.settle(callId, result, true));
    } catch {
      this.session.context.logGateway.warn(
        "realtime relay provider refused closing a consult without speech",
      );
    }
  }

  private finish(job: Awaited<ReturnType<typeof waitForAgentJob>>): void {
    if (this.work.isClosing) {
      return;
    }
    this.unsubscribe();
    this.ended = true;
    const outcome = job
      ? classifyAgentRunTerminalOutcome(buildAgentRunTerminalOutcome(job))
      : "failure";
    let failure = outcome === "timeout" ? TIMEOUT_TEXT : FAILURE_TEXT;
    let result: unknown;
    let silent = this.closingSpokenByCaller;
    if (outcome === "success") {
      failure = "";
      if (!this.closingSpokenByCaller) {
        this.flush();
      }
      result = silent ? buildAlreadyDeliveredToolResult() : { result: NO_TEXT };
    } else {
      this.session.speech.drop(this);
      if (outcome === "cancellation") {
        failure = "";
        result = buildRealtimeVoiceAgentCancelProviderResult();
        silent = true;
      }
    }
    const settleOpen = () => {
      const open = this.stillOpen(this.callIds);
      const isAnswered = (callId: string) => this.answeredCallIds.has(callId);
      const isStopped = (callId: string) => this.session.toolCalls.isStopped(callId);
      const isUnheard = (callId: string) =>
        outcome === "success" && this.unheardCallIds.has(callId);
      const wanted = open.filter((callId) => !isStopped(callId));
      const spoken =
        wanted.findLast(isUnheard) ??
        (silent ? undefined : wanted.findLast((callId) => !isAnswered(callId)));
      return open.map((callId) => {
        if (isAnswered(callId)) {
          return this.settleSilently(callId, buildAlreadyDeliveredToolResult());
        }
        if (isStopped(callId)) {
          return this.settleSilently(callId, buildRealtimeVoiceAgentCancelProviderResult());
        }
        const error = isUnheard(callId) ? UNHEARD_TEXT : failure;
        if (callId === spoken) {
          return this.settleAloud(callId, error || NO_TEXT, Boolean(error));
        }
        return this.settleSilently(callId, error ? buildUnspokenFailure(error) : result);
      });
    };
    this.session.speech.enqueue({
      owner: this,
      isClosing: true,
      run: () => {
        this.stop();
        return settleOpen();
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

  private isForced(callId: string): boolean {
    return this.session.harness.forcedConsults.handles().some((handle) => handle.id === callId);
  }

  private async settle(callId: string, result: unknown, silent = false): Promise<void> {
    const options = this.isForced(callId)
      ? { suppressResponse: true }
      : suppressedToolResultOptions(this.session);
    await this.submit({ callId, result, ...(silent && options ? { options } : {}) });
  }
}
