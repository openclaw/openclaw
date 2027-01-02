import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, onTestFinished, vi, type MockInstance } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { extractText } from "../../ui/src/lib/chat/message-extract.ts";
import { buildEmbeddedRunPayloads } from "../agents/embedded-agent-runner/run/payloads.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadTranscriptEventsSync } from "../config/sessions/session-accessor.js";
import * as transcriptTurns from "../config/sessions/session-accessor.sqlite-transcript-turn.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../talk/agent-consult-tool.js";
import * as sleep from "../utils/sleep.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { createIdleRelayProvider } from "./talk/relay/index.test-support.js";
import { closeRelaySession, flushTalkRealtimeRelayVoiceWrites } from "./talk/relay/operations.js";
import { createTalkRealtimeRelaySession } from "./talk/relay/session-create.js";
import { relaySessions } from "./talk/relay/state.js";
import { enqueueRelayVoiceTranscript } from "./talk/relay/voice.js";
import { rememberUnifiedTalkSession } from "./talk/session-registry.js";
import { prepareTalkSessionTarget } from "./talk/session-target.js";

export async function runTalkRelayCloseHistory(input: {
  disposition: "abort" | "detach" | undefined;
  afterFinal: boolean;
  spokenReplacement: boolean;
  pendingFollowUp: boolean;
  unknownAppendOutcome?: "before" | "after";
  savedEarly?: "part" | "whole";
  scope: () => { agentId: string; sessionKey: string; sessionId: string; storePath: string };
  sessionKey: string;
  connectionId: string;
  context: GatewayRequestContext;
  runEmbeddedAgent: MockInstance<typeof import("../agents/embedded-agent.js").runEmbeddedAgent>;
  rpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  waitForDispatchEnd: () => Promise<void>;
  drainPublications: () => Promise<void>;
  historyMessages: () => Promise<unknown[]>;
  liveMessages: () => unknown[];
  answer: string;
  args: Record<string, unknown>;
}) {
  const { scope, runEmbeddedAgent, rpc, answer, waitForDispatchEnd } = input;
  const { agentId, sessionId, storePath, sessionKey: canonicalKey } = scope();
  let modelStarted = createDeferred();
  let releaseModel = createDeferred();
  const finalCommitted = createDeferred();
  const spokenAnswer = "SPOKEN_DETACH_171310: The requested note is saved.";
  const followUpAnswer = "FOLLOWUP_DETACH_171310: The next requested note is saved.";
  const workText = "WORK_DETACH_171310: Let me look at the note.";
  const partText = "PART_DETACH_171310: The first half of the answer.";
  let modelCalls = 0;
  runEmbeddedAgent.mockImplementation(async (params) => {
    const modelAnswer = modelCalls++ === 0 ? answer : followUpAnswer;
    await params.userTurnTranscriptRecorder?.persistApproved();
    await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
    params.onExecutionPhase?.({ phase: "model_call_started" });
    const work = makeAgentAssistantMessage({ content: [{ type: "text", text: workText }] });
    expect(
      params.prepareAssistantTranscriptMessage?.({ ...work, endTurn: false }, workText),
    ).toMatchObject({ display: false });
    if (input.savedEarly) {
      const part = {
        ...makeAgentAssistantMessage({ content: [{ type: "text", text: partText }] }),
        phase: "final_answer",
        endTurn: false,
        idempotencyKey: "saved-part",
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(params.prepareAssistantTranscriptMessage?.(part, partText)).toMatchObject({
          display: false,
        });
      }
    }
    modelStarted.resolve();
    await releaseModel.promise;
    params.abortSignal?.throwIfAborted();
    const assistant = makeAgentAssistantMessage({
      content: [
        ...(input.savedEarly === "whole" ? [{ type: "text" as const, text: partText }] : []),
        { type: "text", text: modelAnswer },
      ],
    });
    if (input.savedEarly === "whole") {
      Object.assign(assistant, { openclawDisplayContent: [], excludeFromContext: true });
    }
    assistant.usage = { ...assistant.usage, input: 10, totalTokens: 10 };
    guardSessionManager(SessionManager.open(scope()), {
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      runId: params.runId,
      prepareAssistantTranscriptMessage: params.prepareAssistantTranscriptMessage,
    }).appendMessage(assistant);
    finalCommitted.resolve();
    return {
      payloads: buildEmbeddedRunPayloads({
        assistantTexts: [modelAnswer],
        lastAssistant: assistant,
        assistantTranscriptOwned: true,
        sessionKey: canonicalKey,
      }),
      meta: { durationMs: 0 },
    };
  });
  const target = await prepareTalkSessionTarget(getRuntimeConfig(), input.sessionKey);
  const relay = createTalkRealtimeRelaySession({
    context: input.context,
    connId: input.connectionId,
    provider: createIdleRelayProvider(),
    providerConfig: {},
    controlSource: "transcript",
    sessionTarget: target,
    instructions: "Test relay",
    tools: [],
  });
  rememberUnifiedTalkSession(relay.relaySessionId, {
    kind: "realtime-relay",
    connId: input.connectionId,
    relaySessionId: relay.relaySessionId,
    sessionTarget: target,
  });
  const consult = (callId: string, consultArgs: Record<string, unknown>) =>
    rpc("talk.client.toolCall", {
      sessionKey: input.sessionKey,
      relaySessionId: relay.relaySessionId,
      voiceSessionId: relay.relaySessionId,
      callId,
      name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
      args: consultArgs,
    });
  const writeVoice = async (text: string) => {
    const owner = expectDefined(relaySessions.get(relay.relaySessionId), "live relay");
    expect(enqueueRelayVoiceTranscript(owner, "assistant", text)).toBe(true);
    await flushTalkRealtimeRelayVoiceWrites({
      relaySessionId: relay.relaySessionId,
      connId: input.connectionId,
    });
  };
  try {
    const ack = await consult("close-held-relay-consult", input.args);
    await Promise.race([
      modelStarted.promise,
      captureSessionControllerSettlement({
        scope: storePath,
        identities: [canonicalKey, sessionId],
        agentId,
      }),
    ]);
    const run = expectDefined(runEmbeddedAgent.mock.calls[0]?.[0], "relay model invocation");
    const signal = expectDefined(run.abortSignal, "relay run cancellation");
    expect(run).toMatchObject({ agentId, sessionId, sessionKey: canonicalKey });
    expect(signal.aborted).toBe(false);
    expect(ack.runId).toBe(run.runId);
    if (input.afterFinal) {
      releaseModel.resolve();
      await finalCommitted.promise;
      await waitForDispatchEnd();
    }
    if (input.pendingFollowUp) {
      modelStarted = createDeferred();
      releaseModel = createDeferred();
      await consult("pending-follow-up-consult", {
        question: "Save the next requested note.",
      });
      await modelStarted.promise;
      await writeVoice("Let me check the next note.");
      if (input.spokenReplacement) {
        releaseModel.resolve();
        await waitForDispatchEnd();
      }
    }
    if (input.spokenReplacement) {
      await writeVoice(spokenAnswer);
    }
    const transcriptBeforeClose = loadTranscriptEventsSync(scope());
    if (input.unknownAppendOutcome) {
      const append = transcriptTurns.appendExpectedSessionTranscriptTurn;
      const injected = vi
        .spyOn(transcriptTurns, "appendExpectedSessionTranscriptTurn")
        .mockImplementationOnce(async (...params) => {
          if (input.unknownAppendOutcome === "after") {
            await append(...params);
          }
          throw new SqliteWorkerError("Detached answer outcome unknown", "outcome-unknown");
        });
      const delay = vi.spyOn(sleep, "sleep").mockResolvedValue();
      onTestFinished(() => {
        injected.mockRestore();
        delay.mockRestore();
      });
    }
    await rpc("talk.session.close", {
      sessionId: relay.relaySessionId,
      ...(input.disposition ? { disposition: input.disposition } : {}),
    });
    const detached = input.disposition !== "abort";
    expect(signal.aborted).toBe(!detached);
    releaseModel.resolve();
    await waitForDispatchEnd();
    await input.drainPublications();
    if (input.savedEarly) {
      const shown = JSON.stringify(await input.historyMessages());
      expect(shown.match(/(?:PART|WORK)_DETACH_171310/g)).toEqual(["PART_DETACH_171310"]);
      expect(shown.split(answer)).toHaveLength(2);
      expect(shown.indexOf(partText)).toBeLessThan(shown.indexOf(answer));
      return;
    }
    const expectedAnswers = [
      ...(input.spokenReplacement ? [spokenAnswer] : []),
      ...(detached ? [answer] : []),
      ...(input.pendingFollowUp ? [followUpAnswer] : []),
    ];
    expect(
      (await input.historyMessages())
        .map(extractText)
        .filter((text) => text === answer || text === spokenAnswer || text === followUpAnswer),
    ).toEqual(expectedAnswers);
    expect((await input.historyMessages()).map(extractText)).not.toContain(workText);
    const transcriptAfterClose = loadTranscriptEventsSync(scope());
    expect(transcriptAfterClose.slice(0, transcriptBeforeClose.length)).toEqual(
      transcriptBeforeClose,
    );
    const stored = transcriptAfterClose.flatMap((event) => {
      const message = asOptionalRecord(asOptionalRecord(event)?.message);
      return message && extractText(message) === answer ? [message] : [];
    });
    expect(stored.map(extractText)).toEqual(
      detached ? (input.afterFinal ? [answer, answer] : [answer]) : [],
    );
    if (detached) {
      expect(input.liveMessages().map(extractText)).toContain(answer);
      expect(stored.at(-1)?.display).toBeUndefined();
      if (input.afterFinal) {
        expect(stored[0]).toMatchObject({ display: false, usage: { input: 10, totalTokens: 10 } });
        expect(stored[1]?.excludeFromContext).toBe(true);
        expect(stored[1]?.usage).toBeUndefined();
      }
    }
  } finally {
    const active = relaySessions.get(relay.relaySessionId);
    if (active) {
      await closeRelaySession(active, "completed");
    }
    releaseModel.resolve();
  }
}
