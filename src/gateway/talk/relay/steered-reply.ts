import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  buildAgentRunTerminalOutcome,
  classifyAgentRunTerminalOutcome,
} from "../../../agents/agent-run-terminal-outcome.js";
import { isSilentReplyText } from "../../../auto-reply/tokens.js";
import { onAgentEventForRun, type AgentEventPayload } from "../../../infra/agent-events.js";
import { runOutsideAsyncWorkScope } from "../../../shared/async-work-scope.js";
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

const MAX_WAITING_REPLIES = 3;
const MORE_REPLIES_NOTICE = "There are more messages in the chat.";

type SubmitToolResult = (params: {
  callId: string;
  result: unknown;
  options?: RealtimeVoiceToolResultOptions;
}) => void | Promise<void>;

/** Speaks what a running agent turn answers to consults that were steered into it. */
export class SteeredReplyFollower implements SteeredReplies {
  private readonly epoch: number;
  private readonly callIds: string[] = [];
  private readonly closingSpokenByCaller: boolean;
  private readonly unsubscribe: () => void;
  private itemId: string | undefined;
  private seenText: string | undefined;
  private segmentStart = 0;
  private completedText: string | undefined;
  private lastReply: string | undefined;
  private waitingReplies = 0;
  private overflowed = false;

  constructor(
    private readonly session: RelaySession,
    private readonly runId: string,
    private readonly submit: SubmitToolResult,
  ) {
    this.epoch = session.toolResultEpoch;
    this.closingSpokenByCaller = resolveClientVoiceRunBinding(runId)?.voiceSessionId === session.id;
    this.unsubscribe = onAgentEventForRun(runId, (event) => this.observe(event));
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
    this.callIds.push(callId);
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

  private observe({ stream, data }: AgentEventPayload): void {
    if (!this.isCurrent) {
      this.stop();
      return;
    }
    if (stream === "assistant") {
      this.observeText(data);
    } else if (stream === "item" && data.kind === "preamble") {
      if (data.phase === "end" && typeof data.progressText === "string") {
        this.flush();
        this.speak(data.progressText);
      }
    } else if ((stream === "tool" || stream === "item") && data.phase === "start") {
      this.flush();
    }
  }

  private observeText(data: AgentEventPayload["data"]): void {
    if (typeof data.completedText === "string") {
      this.speakCompleted();
      this.completedText = data.completedText;
      this.segmentStart = this.seenText?.length ?? 0;
      return;
    }
    const delta = typeof data.delta === "string" ? data.delta : "";
    const itemId = typeof data.itemId === "string" ? data.itemId : undefined;
    if (this.seenText !== undefined && this.itemId !== itemId) {
      this.flush();
      this.seenText = undefined;
    }
    const text = typeof data.text === "string" ? data.text : (this.seenText ?? "") + delta;
    if (this.seenText === undefined) {
      const paragraph = text.lastIndexOf("\n\n", text.length - delta.length);
      this.segmentStart = delta && paragraph > 0 ? paragraph : 0;
    } else if (!text.startsWith(this.seenText.slice(0, this.segmentStart))) {
      this.segmentStart = 0;
    }
    this.itemId = itemId;
    this.seenText = text;
    if (text.slice(this.segmentStart).trim()) {
      this.speakCompleted();
    }
  }

  private flush(): void {
    this.speakCompleted();
    const text = this.seenText?.slice(this.segmentStart) ?? "";
    this.segmentStart = this.seenText?.length ?? 0;
    this.speak(text);
  }

  private speakCompleted(): void {
    const text = this.completedText;
    this.completedText = undefined;
    this.speak(text ?? "");
  }

  private speak(rawText: string): void {
    const text = rawText.trim();
    if (!text || text === this.lastReply || isSilentReplyText(text)) {
      return;
    }
    this.lastReply = text;
    if (this.waitingReplies < MAX_WAITING_REPLIES) {
      this.enqueueReply(text);
    } else if (!this.overflowed) {
      this.overflowed = true;
      this.session.context.logGateway.warn(
        "realtime relay is behind on spoken replies; further ones stay in the chat",
      );
      this.enqueueReply(MORE_REPLIES_NOTICE);
    }
  }

  private enqueueReply(text: string): void {
    this.waitingReplies += 1;
    this.session.speech.enqueue({
      owner: this,
      run: () => {
        this.session.speech.noteResponseExpected();
        this.waitingReplies -= 1;
        this.overflowed &&= this.waitingReplies > 0;
        const open = this.openCallIds();
        const newest = open.pop();
        const superseded = open.map((callId) =>
          this.settle(callId, buildAlreadyDeliveredToolResult(), true),
        );
        if (newest) {
          return [...superseded, this.settle(newest, { result: text })];
        }
        this.session.bridge.sendUserMessage(buildLaterReplySpeechPrompt(text));
        return superseded;
      },
      onHeard: () => {
        if (this.closingSpokenByCaller && text.length <= FORCED_CONSULT_RESULT_MAX_CHARS) {
          const heard = this.session.heardReplies.get(this.runId) ?? [];
          this.session.heardReplies.set(this.runId, [...heard, text]);
        }
      },
    });
  }

  private finish(job: Awaited<ReturnType<typeof waitForAgentJob>>): void {
    this.unsubscribe();
    if (!this.isCurrent) {
      this.stop();
      return;
    }
    const outcome = job
      ? classifyAgentRunTerminalOutcome(buildAgentRunTerminalOutcome(job))
      : "failure";
    let result: unknown = { error: RUN_FAILURE_FALLBACK_SUMMARY };
    let silent = this.closingSpokenByCaller;
    if (outcome === "cancellation") {
      this.session.speech.drop(this);
      result = buildRealtimeVoiceAgentCancelProviderResult();
      silent = true;
    } else if (outcome === "success") {
      if (!this.closingSpokenByCaller) {
        this.flush();
      }
      result = silent
        ? buildAlreadyDeliveredToolResult()
        : { result: "OpenClaw finished with no text." };
    }
    this.session.speech.enqueue({
      owner: this,
      run: () => {
        this.stop();
        const open = this.openCallIds();
        if (open.length > 0 && !silent) {
          this.session.speech.noteResponseExpected();
        }
        return open.map((callId, index) =>
          this.settle(callId, result, silent || index < open.length - 1),
        );
      },
    });
  }

  private openCallIds(): string[] {
    const { toolCalls, pendingFinalToolResults } = this.session;
    return this.callIds.filter(
      (callId) =>
        !toolCalls.isAgentCompleted(callId) &&
        !toolCalls.hasCancelled(callId) &&
        !pendingFinalToolResults.has(callId),
    );
  }

  private settle(callId: string, result: unknown, silent = false): void | Promise<void> {
    const options = silentResultOptions(this.session, callId);
    return this.submit({ callId, result, ...(silent && options ? { options } : {}) });
  }
}

export function silentResultOptions(
  session: RelaySession,
  callId: string,
): RealtimeVoiceToolResultOptions | undefined {
  const isForced = session.harness.forcedConsults.handles().some((handle) => handle.id === callId);
  return isForced ? { suppressResponse: true } : suppressedToolResultOptions(session);
}

/** Leaves replies the user already heard out of a closing message; undefined if nothing is left. */
export function removeHeardReplies(result: unknown, heard: readonly string[]): unknown {
  if (typeof result === "string") {
    let text = `\n\n${result.trim()}\n\n`;
    for (const reply of heard) {
      text = text.replace(`\n\n${reply}\n\n`, () => "\n\n");
    }
    return text.trim() || undefined;
  }
  const record = asOptionalRecord(result);
  const field = ["result", "text"].find((name) => typeof record?.[name] === "string");
  if (!field) {
    return result;
  }
  const text = removeHeardReplies(record?.[field], heard);
  return text === undefined ? undefined : { ...record, [field]: text };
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
