import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { prepareTerminalAssistantReply } from "../../../agents/assistant-terminal-reply.js";
import { hasPendingExecResultFromRun } from "../../../agents/bash-process-registry.js";
import { getAgentRunContext } from "../../../infra/agent-run-registry.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { pruneMapToMaxSize } from "../../../infra/map-size.js";
import { onSessionIdentityMutation } from "../../../sessions/session-lifecycle-events.js";
import { onSessionRunStopped } from "../../../sessions/session-run-stopped.js";
import {
  onInternalSessionTranscriptUpdate,
  readSessionTranscriptRunId,
  type InternalSessionTranscriptUpdate,
} from "../../../sessions/transcript-events.js";
import {
  buildRealtimeVoiceAgentConsultSpeechPrompt,
  REALTIME_VOICE_AGENT_CONSULT_EMPTY_TEXT,
  REALTIME_VOICE_AGENT_CONSULT_NO_ANSWER_TEXT,
  REALTIME_VOICE_AGENT_CONSULT_STILL_WORKING_RESULT,
} from "../../../talk/agent-consult-tool.js";
import { readSpeakableRealtimeVoiceToolResult } from "../../../talk/consult-question.js";
import { isTalkAgentConsultFinalMessage } from "../agent-consult-transcript.js";
import { buildAlreadyDeliveredToolResult } from "./forced-consults.js";
import { stopRelayToolCalls, type RelayAgentRunRegistration, type RelaySession } from "./state.js";

const MAX_FOLLOWED_RUNS = 64;

type FollowedRun = {
  source?: FollowedRun;
  joined?: FollowedRun;
  answered: boolean;
  late: boolean;
  reply?: string;
};

export class RelayLateResults {
  private readonly runs = new Map<string, FollowedRun>();
  private waiting: string[] = [];
  private speaking = false;
  private stopped = false;
  private readonly unsubscribe = onInternalSessionTranscriptUpdate((update) =>
    this.observe(update),
  );
  private readonly unsubscribeStop = onSessionRunStopped(
    ({ keptQueued, wholeChat, runIds, sessions }) => {
      const session = this.getSession();
      const target = session?.sessionTarget;
      if (
        session &&
        sessions.some(
          ({ agentId, sessionKey }) =>
            agentId === target?.agentId && sessionKey === target?.canonicalKey,
        ) &&
        (wholeChat ||
          runIds.some((runId) => this.runs.has(runId) || session.activeAgentRuns.has(runId)))
      ) {
        this.discard();
        this.stopped = true;
        stopRelayToolCalls(session, keptQueued);
      }
    },
  );

  private readonly unsubscribeReplaced = onSessionIdentityMutation(
    ({ agentId, kind, previous }) => {
      const target = this.getSession()?.sessionTarget;
      if (
        (kind === "reset" || kind === "delete") &&
        agentId === target?.agentId &&
        previous.sessionKeys.includes(target.canonicalKey)
      ) {
        this.discardOwed();
      }
    },
  );

  constructor(private readonly getSession: () => RelaySession | undefined) {}

  follow(runId: string): void {
    if (this.getSession()?.bridge.bridge.sendUserMessage && !this.runs.has(runId)) {
      this.track(runId, { answered: false, late: false });
    }
  }

  join(runId: string, joinedRunId: string): void {
    const run = this.runs.get(runId);
    const joined = this.runs.get(joinedRunId) ?? { source: run, answered: false, late: true };
    if (!run || run.joined || joined === run) {
      return;
    }
    run.joined = joined;
    this.track(joinedRunId, joined);
  }

  discard(): void {
    this.runs.clear();
    this.waiting = [];
    this.speaking = false;
  }

  resume(): void {
    this.stopped = false;
  }

  private discardOwed(): void {
    this.waiting = [];
    for (const [runId, run] of this.runs) {
      if (run.answered || run.late || run.reply) {
        this.runs.delete(runId);
      }
    }
  }

  close(): void {
    this.unsubscribe();
    this.unsubscribeStop();
    this.unsubscribeReplaced();
    this.discard();
  }

  settle(
    registration: RelayAgentRunRegistration | undefined,
    result: unknown,
  ): { result: unknown; onAccepted?: () => void } {
    const runId = registration?.run.runId;
    const run = runId && this.runs.get(runId);
    if (!run || this.stopped) {
      return { result };
    }
    const { error, status } = asOptionalRecord(result) ?? {};
    if (status === "cancelled") {
      this.runs.delete(runId);
      return { result };
    }
    const failed = error !== undefined;
    const answered =
      (readSpeakableRealtimeVoiceToolResult(result) ?? REALTIME_VOICE_AGENT_CONSULT_EMPTY_TEXT) !==
      REALTIME_VOICE_AGENT_CONSULT_EMPTY_TEXT;
    const joined = !failed && !answered ? run.joined : undefined;
    if (joined?.reply) {
      if (joined.source !== run) {
        return { result: buildAlreadyDeliveredToolResult() };
      }
      joined.late = false;
      return { result: { result: joined.reply } };
    }
    const late =
      !run.reply &&
      (failed
        ? registration.isRunning()
        : !answered &&
          (joined !== undefined || [...this.runs.keys()].some(hasPendingExecResultFromRun)));
    const answer = failed && run.reply ? { result: run.reply } : result;
    return {
      result: late ? REALTIME_VOICE_AGENT_CONSULT_STILL_WORKING_RESULT : answer,
      onAccepted: () => {
        if (run.answered) {
          return;
        }
        run.answered = true;
        run.late = late;
        for (const followed of this.runs.values()) {
          if ((followed === run || followed.source === run) && followed.late && followed.reply) {
            this.speak(followed.reply);
          }
        }
        if (late && failed) {
          registration.onEnded(() => {
            if (this.runs.get(runId) === run && !run.reply && !hasPendingExecResultFromRun(runId)) {
              this.speak(REALTIME_VOICE_AGENT_CONSULT_NO_ANSWER_TEXT);
            }
          });
        }
      },
    };
  }

  onIdle(): void {
    this.speaking = false;
    this.flush();
  }

  onReady(): void {
    this.flush();
  }

  private flush(): void {
    const session = this.getSession();
    if (!session) {
      return;
    }
    const continuous = session.bridge.bridge.outputAudioMode === "continuous";
    const canSpeak = () =>
      session.outputOwnership.connected &&
      (continuous || (session.outputOwnership.idle && !this.speaking));
    while (this.waiting.length > 0 && canSpeak()) {
      this.speaking = this.send(session, this.waiting.shift()!);
    }
  }

  private track(runId: string, run: FollowedRun): void {
    this.runs.set(runId, run);
    pruneMapToMaxSize(this.runs, MAX_FOLLOWED_RUNS);
  }

  private observe({ agentId, sessionKey, message, ...update }: InternalSessionTranscriptUpdate) {
    const target = this.getSession()?.sessionTarget;
    const runId = update.runId ?? readSessionTranscriptRunId(message);
    if (
      !runId ||
      !target ||
      agentId !== target.agentId ||
      sessionKey !== target.canonicalKey ||
      !isTalkAgentConsultFinalMessage(message)
    ) {
      return;
    }
    let run = this.runs.get(runId);
    if (!run) {
      const sourceRunId = getAgentRunContext(runId)?.execSourceRunId;
      const source = sourceRunId && this.runs.get(sourceRunId);
      if (!source) {
        return;
      }
      run = { source: source.source ?? source, answered: false, late: true };
      this.track(runId, run);
    }
    const { terminalReply } = prepareTerminalAssistantReply(asOptionalRecord(message));
    const text =
      terminalReply.disposition === "visible"
        ? readSpeakableRealtimeVoiceToolResult(terminalReply.text)
        : undefined;
    if (!text || text === run.reply) {
      return;
    }
    run.reply = text;
    if (run.late && (run.source ?? run).answered) {
      this.speak(text);
    }
  }

  private speak(text: string): void {
    this.waiting.push(text);
    if (this.waiting.length > MAX_FOLLOWED_RUNS) {
      this.waiting.shift();
    }
    this.flush();
  }

  private send(session: RelaySession, text: string): boolean {
    try {
      session.runAuthority?.assertCurrent();
      session.sessionTarget.assertCurrent(session.context.getRuntimeConfig());
      session.outputOwnership.speak(() =>
        session.bridge.sendUserMessage(buildRealtimeVoiceAgentConsultSpeechPrompt(text)),
      );
      return true;
    } catch (error) {
      session.context.logGateway.warn(
        `realtime relay late result was not spoken: ${formatErrorMessage(error)}`,
      );
      return false;
    }
  }
}
