import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { prepareAgentRunTerminalReply } from "../../../agents/agent-run-terminal-reply.js";
import { hasRunningCommandFromRun } from "../../../agents/bash-process-registry.js";
import { getAgentRunContext } from "../../../infra/agent-run-registry.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import {
  onInternalSessionTranscriptUpdate,
  readSessionTranscriptRunId,
} from "../../../sessions/transcript-events.js";
import { extractAssistantPhaseText } from "../../../shared/chat-message-content.js";
import {
  buildRealtimeVoiceAgentConsultSpeechPrompt,
  REALTIME_VOICE_AGENT_CONSULT_NO_ANSWER_TEXT,
  REALTIME_VOICE_AGENT_CONSULT_STILL_WORKING_RESULT,
} from "../../../talk/agent-consult-tool.js";
import { readSpeakableRealtimeVoiceToolResult } from "../../../talk/consult-question.js";
import { isTalkAgentConsultFinalMessage } from "../agent-consult-transcript.js";
import { relaySessions, type RelayAgentRunRegistration, type RelaySession } from "./state.js";

type LateRun = { late: boolean; reply?: string };

export class RelayLateResults {
  private readonly runs = new Map<string, LateRun>();
  readonly close: () => void;

  constructor(private readonly getSession: () => RelaySession | undefined) {
    this.close = onInternalSessionTranscriptUpdate(({ runId, message }) =>
      this.observe(runId ?? readSessionTranscriptRunId(message), message),
    );
  }

  follow(runId: string): void {
    if (this.getSession()?.bridge.bridge.sendUserMessage && !this.runs.has(runId)) {
      this.runs.set(runId, { late: false });
    }
  }

  discard(): void {
    this.runs.clear();
  }

  settle(registration: RelayAgentRunRegistration | undefined, result: unknown): unknown {
    const runId = registration?.run.runId;
    const run = runId && this.runs.get(runId);
    if (!run) {
      return result;
    }
    const { error, status } = asOptionalRecord(result) ?? {};
    if (status === "cancelled") {
      this.runs.delete(runId);
      return result;
    }
    if (error === undefined) {
      if (run.reply || !hasRunningCommandFromRun(runId)) {
        return result;
      }
    } else if (run.reply) {
      return { result: run.reply };
    } else if (!registration.isRunning()) {
      return result;
    } else {
      registration.onEnded(() => {
        if (!run.reply && !hasRunningCommandFromRun(runId)) {
          this.speak(run, runId, REALTIME_VOICE_AGENT_CONSULT_NO_ANSWER_TEXT);
        }
      });
    }
    run.late = true;
    return REALTIME_VOICE_AGENT_CONSULT_STILL_WORKING_RESULT;
  }

  private observe(runId: string | undefined, message: unknown): void {
    if (!runId) {
      return;
    }
    let run = this.runs.get(runId);
    if (!run) {
      const sourceRunId = getAgentRunContext(runId)?.execSourceRunId;
      if (!sourceRunId || !this.runs.has(sourceRunId)) {
        return;
      }
      run = { late: true };
      this.runs.set(runId, run);
    }
    if (!isTalkAgentConsultFinalMessage(message)) {
      return;
    }
    const { terminalReply } = prepareAgentRunTerminalReply({
      rawText: extractAssistantPhaseText(message),
    });
    const text =
      terminalReply.disposition === "visible"
        ? readSpeakableRealtimeVoiceToolResult(terminalReply.text)
        : undefined;
    if (!text || text === run.reply) {
      return;
    }
    run.reply = text;
    if (run.late) {
      this.speak(run, runId, text);
    }
  }

  private speak(run: LateRun, runId: string, text: string): void {
    const send = () => {
      const session = this.getSession();
      if (!session || relaySessions.get(session.id) !== session || this.runs.get(runId) !== run) {
        return false;
      }
      try {
        session.runAuthority?.assertCurrent();
        session.sessionTarget.assertCurrent(session.context.getRuntimeConfig());
        session.bridge.sendUserMessage(buildRealtimeVoiceAgentConsultSpeechPrompt(text));
        return true;
      } catch (error) {
        session.context.logGateway.warn(
          `realtime relay late result was not spoken: ${formatErrorMessage(error)}`,
        );
        return false;
      }
    };
    const session = this.getSession();
    if (session?.bridge.bridge.outputAudioMode === "continuous") {
      send();
    } else {
      session?.outputOwnership.whenIdle(send);
    }
  }
}
