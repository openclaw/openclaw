import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { retireUnadoptedReplySource } from "../../auto-reply/reply/reply-source-binding.js";
import { formatErrorMessage as formatError, readErrorName } from "../../infra/errors.js";
import { bindGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  type SessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../talk/agent-consult-tool.js";
import {
  buildRealtimeVoiceAgentCancelProviderResult,
  controlTalkAgentRun,
  parseRealtimeVoiceAgentControlToolArgs,
  REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME,
} from "../../talk/agent-run-control.js";
import { createClientVoiceTranscriptReadiness } from "../../talk/client-voice-transcript-readiness.js";
import {
  buildRealtimeVoiceSpeakExactMessage,
  readRealtimeVoicePlaybackEcho,
} from "../../talk/exact-speech-protocol.js";
import type {
  RealtimeVoiceAgentConsultRunner,
  RealtimeVoiceCloseDisposition,
  RealtimeVoiceToolCallEvent,
} from "../../talk/provider-types.js";
import {
  createRealtimeVoiceSessionHarness,
  handleRealtimeVoiceHarnessBridgeEvent,
} from "../../talk/realtime-session-harness.js";
import type { TalkEvent, TalkEventInput } from "../../talk/talk-events.js";
import type {
  TalkClientGatewayControlOptions,
  ReusableTalkAgentConsult,
  GatewayControlCommands,
  GatewayControlOwner,
  TalkAgentConsultRequest,
} from "./client-agent-consult.types.js";
import { createTalkRealtimeRunControlOwner, createTalkRunCancel } from "./realtime-run-control.js";
import { resolveOwnedActiveTalkRunTarget } from "./run-ownership.js";
import { registerTalkConnectionCleanup } from "./session-registry.js";
import type { PreparedTalkSessionTarget } from "./session-target.types.js";

const owners = new Map<string, GatewayControlOwner>();
const pendingOwners = new Set<GatewayControlOwner>();
const MAX_ACCEPTED_TALK_CONSULTS = 9;

export function createTalkClientGatewayControlOwner(
  params: TalkClientGatewayControlOptions,
): GatewayControlOwner {
  let commands: GatewayControlCommands | undefined;
  let ready = false;
  let retainedExactSpeechTexts: string[] = [];
  let closeProvider: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let transcriptSequence = 0;
  let acceptingProviderTranscripts = true;
  let appendTranscript = params.appendTranscript;
  const transcriptReadiness = createClientVoiceTranscriptReadiness({
    flushTranscript: params.flushTranscript,
  });
  const entryPrefix = `gateway-${randomUUID()}`;
  const consults = new Set<Promise<void>>();
  let consultAdmissionSealed = false;
  type Consult = {
    controller: AbortController;
    closeDisposition: RealtimeVoiceCloseDisposition;
    delivery?: { callId: string; turnId: string | undefined };
  };
  const activeConsults = new Set<Consult>();
  const warn = (message: string) => params.context.logGateway.warn(message);
  const talkPayload = () => ({ voiceSessionId: params.voiceSessionId });
  const brain = params.controlSource === "none" ? "none" : "agent-consult";
  const harness = createRealtimeVoiceSessionHarness({
    talk: {
      sessionId: params.voiceSessionId,
      mode: "realtime",
      transport: "webrtc",
      brain,
      provider: params.providerId,
    },
    talkPayloads: {
      turnStarted: talkPayload,
      turnEnded: (reason) => ({ ...talkPayload(), reason }),
      inputAudioDelta: (audio) => ({ ...talkPayload(), byteLength: audio.byteLength }),
      outputAudioStarted: talkPayload,
      outputAudioDelta: (audio) => ({ ...talkPayload(), byteLength: audio.byteLength }),
      outputAudioDone: (reason) => ({ ...talkPayload(), reason }),
    },
    onTalkEvent: (talkEvent: TalkEvent) =>
      params.context.broadcastToConnIds(
        "talk.event",
        { voiceSessionId: params.voiceSessionId, talkEvent },
        new Set([params.connId]),
        { dropIfSlow: talkEvent.final !== true },
      ),
    captureBridgeEvents: false,
  });

  const assertActive = () => {
    owner.assertOpen();
    if (owners.get(params.voiceSessionId) !== owner) {
      throw new Error("Realtime voice session is not active");
    }
  };
  const readSpeechEcho = (args: unknown) =>
    readRealtimeVoicePlaybackEcho(args, {
      retainedExactSpeechTexts,
      surfaceLabel: "the caller",
    });
  const admitConsult = async (
    runner: ReusableTalkAgentConsult,
    args: unknown,
    sourceInput: SessionControllerInput,
  ) => {
    const consultSignal = sourceInput.abortSignal;
    assertActive();
    consultSignal.throwIfAborted();
    await params.flushTranscript();
    assertActive();
    consultSignal.throwIfAborted();
    return runner(args, consultSignal, assertActive, "tool-call", sourceInput);
  };
  const awaitProviderConsultReadiness = async (consultSignal: AbortSignal): Promise<void> => {
    assertActive();
    consultSignal.throwIfAborted();
    await transcriptReadiness.wait(consultSignal);
    assertActive();
    consultSignal.throwIfAborted();
  };
  const bindControl = (nextCommands: GatewayControlCommands) => {
    owner.assertOpen();
    if (!pendingOwners.has(owner) && owners.get(params.voiceSessionId) !== owner) {
      throw new Error("Realtime voice session is not active");
    }
    commands = nextCommands;
  };
  const submit = async (callId: string, result: unknown): Promise<void> => {
    assertActive();
    if (!commands?.submitToolResult) {
      throw new Error("Realtime voice tool control is not available");
    }
    await commands.submitToolResult(callId, result);
  };
  const rejectToolCall = (callId: string, message: string) => {
    void submit(callId, { error: message }).catch((error: unknown) => {
      warn(`talk Gateway control rejection failed: ${formatError(error)}`);
    });
  };

  const resolveRunTarget = () =>
    resolveOwnedActiveTalkRunTarget({
      clientConnId: params.connId,
      sessionTarget: params.sessionTarget,
      scope: { kind: "voice-session", voiceSessionId: params.voiceSessionId },
      assertCurrent: assertActive,
    });

  const cancelRun = createTalkRunCancel({
    context: params.context,
    sessionTarget: params.sessionTarget,
    connId: params.connId,
    assertCurrent: assertActive,
  });
  const prepareControl = (args: unknown) => {
    assertActive();
    const parsed = parseRealtimeVoiceAgentControlToolArgs(args);
    const runTarget = resolveRunTarget();
    const admittedConsults = [...activeConsults];
    const getToolAuthorityOverlay = params.getToolAuthorityOverlay;
    return async () => {
      assertActive();
      const result = await (params.controlAgentRun ?? controlTalkAgentRun)({
        sessionKey: params.sessionTarget.canonicalKey,
        runTarget,
        getToolAuthorityOverlayAsync: getToolAuthorityOverlay
          ? () => getToolAuthorityOverlay(runTarget?.toolAuthoritySource)
          : undefined,
        text: parsed.text,
        mode: parsed.mode,
        cancelRun,
      });
      assertActive();
      if (result.mode === "cancel" && result.ok) {
        for (const { controller } of admittedConsults) {
          controller.abort(new Error("Realtime voice consult cancelled"));
        }
      }
      return result;
    };
  };

  const emitConsultLifecycle = (consult: Consult, event: TalkEventInput): void => {
    const delivery = consult.delivery;
    if (event.final) {
      delete consult.delivery;
    }
    if (!delivery?.turnId) {
      return;
    }
    try {
      assertActive();
      harness.emit({ ...event, callId: delivery.callId, turnId: delivery.turnId });
    } catch {}
  };

  const runConsult = async (
    args: unknown,
    consult: Consult,
    reservedInput: SessionControllerInput | Promise<SessionControllerInput>,
  ): Promise<void> => {
    let input: SessionControllerInput | undefined;
    try {
      input = await reservedInput;
      const result = await admitConsult(params.runToolAgentConsult, args, input);
      if (signal.aborted || !consult.delivery) {
        return;
      }
      await submit(consult.delivery.callId, { result: result.text });
      emitConsultLifecycle(consult, {
        type: "tool.result",
        payload: { result: { ok: true } },
        final: true,
      });
    } catch (error) {
      if (signal.aborted || !consult.delivery) {
        return;
      }
      const cancelled =
        (input?.abortSignal ?? consult.controller.signal).aborted ||
        readErrorName(error) === "AbortError";
      const result = cancelled
        ? buildRealtimeVoiceAgentCancelProviderResult()
        : { error: formatError(error) };
      try {
        await submit(consult.delivery.callId, result);
      } finally {
        emitConsultLifecycle(consult, {
          type: "tool.error",
          payload: cancelled ? { cancelled: true } : {},
          final: true,
        });
      }
    } finally {
      retireUnadoptedReplySource(input);
      activeConsults.delete(consult);
    }
  };

  const runControl = createTalkRealtimeRunControlOwner({
    controlSource: params.controlSource,
    supportsToolCalls: params.supportsToolCalls,
    hasActiveRun: () => activeConsults.size > 0 || resolveRunTarget() !== null,
    prepare: prepareControl,
    speak: (message) => {
      assertActive();
      if (!commands?.sendUserMessage) {
        throw new Error("Realtime voice speech control is not available");
      }
      commands.sendUserMessage(message);
    },
    warn,
  });
  let completionClaimsAdopted = false;
  const claimForCurrentOwner = (claim: "claimAppend" | "claimFailureAppend"): boolean => {
    let current = true;
    try {
      assertActive();
    } catch {
      current = false;
    }
    const claimed = params.runAgentConsult[claim]?.() === true;
    return current && claimed;
  };
  const runAgentConsult = Object.assign(
    async ({
      prompt,
      signal: consultSignal = new AbortController().signal,
      requesterFinal,
    }: TalkAgentConsultRequest) => {
      assertActive();
      const consult: Consult = { controller: new AbortController(), closeDisposition: "detach" };
      const delegatedSignal = AbortSignal.any([consultSignal, consult.controller.signal]);
      activeConsults.add(consult);
      const ownerBoundRequesterFinal: typeof requesterFinal = requesterFinal
        ? {
            append: (...args) => {
              try {
                assertActive();
              } catch {
                return false;
              }
              return requesterFinal.append(...args);
            },
          }
        : undefined;
      try {
        if (completionClaimsAdopted) {
          return await params.runAgentConsult(
            { question: prompt },
            delegatedSignal,
            () => awaitProviderConsultReadiness(delegatedSignal),
            assertActive,
            ownerBoundRequesterFinal,
            "native-delegation",
          );
        }
        await awaitProviderConsultReadiness(delegatedSignal);
        return await params.runToolAgentConsult(
          { question: prompt },
          delegatedSignal,
          assertActive,
          "native-delegation",
        );
      } finally {
        activeConsults.delete(consult);
      }
    },
    {
      adoptCompletionClaims: () => {
        completionClaimsAdopted = true;
      },
      claimAppend: () => claimForCurrentOwner("claimAppend"),
      claimFailureAppend: () => claimForCurrentOwner("claimFailureAppend"),
      revokeRequesterFinal: () => params.runAgentConsult.revokeRequesterFinal?.(),
      steer: params.runAgentConsult.steer
        ? async (request: Parameters<RealtimeVoiceAgentConsultRunner>[0]) => {
            await awaitProviderConsultReadiness(request.signal ?? signal);
            return await params.runAgentConsult.steer!(request);
          }
        : undefined,
    },
  );

  const handleToolCall = (event: RealtimeVoiceToolCallEvent): void => {
    if (brain === "none" || signal.aborted) {
      return;
    }
    if (event.name === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME) {
      const echo = readSpeechEcho(event.args);
      if (echo !== undefined) {
        void submit(event.callId, { result: echo }).catch((error: unknown) => {
          warn(`talk Gateway speech echo failed: ${formatError(error)}`);
        });
        return;
      }
      if (consultAdmissionSealed || consults.size >= MAX_ACCEPTED_TALK_CONSULTS) {
        consultAdmissionSealed = true;
        rejectToolCall(event.callId, "Realtime Talk consult queue is full");
        return;
      }
      const controller = new AbortController();
      const admissionSignal = AbortSignal.any([signal, controller.signal]);
      const reserve = () => {
        assertActive();
        admissionSignal.throwIfAborted();
        const input = reserveSessionControllerSource(params.sessionTarget.canonicalKey, {
          policy: { mode: "followup" },
          target: captureSessionTarget({
            storeScope: params.sessionTarget.storePath,
            sessionKey: params.sessionTarget.canonicalKey,
            agentId: params.sessionTarget.agentId,
          }),
          adapter: { signal: controller.signal },
        });
        bindGatewayContextResolver(input, params.context.resolveGatewayContext);
        return input;
      };
      const input = reserve();
      const consult: Consult = {
        controller,
        closeDisposition: "abort",
        delivery: { callId: event.callId, turnId: harness.talk.activeTurnId },
      };
      activeConsults.add(consult);
      const work = runConsult(event.args, consult, input)
        .catch((error: unknown) => {
          warn(`talk Gateway control consult failed: ${formatError(error)}`);
        })
        .finally(() => consults.delete(work));
      consults.add(work);
      emitConsultLifecycle(consult, { type: "tool.call", payload: {} });
      return;
    }
    if (event.name === REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME) {
      if (
        !runControl.enqueue(event.args, {
          onResult: (result) => submit(event.callId, result),
          onError: (error) => submit(event.callId, { error: formatError(error) }),
        })
      ) {
        rejectToolCall(event.callId, "Realtime Talk control queue is full");
      }
      return;
    }
    rejectToolCall(event.callId, `Unsupported realtime Talk tool: ${event.name}`);
  };

  const handleTranscript = (role: "user" | "assistant", text: string, final: boolean): void => {
    if (!acceptingProviderTranscripts || (signal.aborted && !final)) {
      return;
    }
    if (final ? !text.trim() : !text) {
      return;
    }
    if (!signal.aborted) {
      const turnId = harness.ensureTurn();
      harness.emit({
        type:
          role === "assistant"
            ? final
              ? "output.text.done"
              : "output.text.delta"
            : final
              ? "transcript.done"
              : "transcript.delta",
        turnId,
        payload: role === "assistant" ? { text } : { role, text },
        final,
      });
    }
    if (!final || !acceptingProviderTranscripts) {
      return;
    }
    transcriptSequence += 1;
    const entryId = `${entryPrefix}-${transcriptSequence}`;
    void appendTranscript({
      entryId,
      role,
      text,
    }).then(undefined, (error: unknown) => {
      transcriptReadiness.fail(error);
      warn(`talk Gateway control transcript failed: ${formatError(error)}`);
    });
    if (role === "user" && !signal.aborted) {
      runControl.handleSpoken(text, params.flushTranscript);
    }
  };

  const owner: GatewayControlOwner = {
    brain,
    signal,
    connId: params.connId,
    sessionTarget: params.sessionTarget,
    voiceSessionId: params.voiceSessionId,
    assertOpen: () => {
      signal.throwIfAborted();
      params.assertConnectionOpen?.();
    },
    runAgentConsult,
    sendSpeech: (text) => {
      assertActive();
      if (!ready || !commands?.sendUserMessage) {
        throw new Error("Realtime voice speech control is not ready");
      }
      const previous = retainedExactSpeechTexts;
      retainedExactSpeechTexts = [...previous, text].slice(-8);
      try {
        commands.sendUserMessage(
          buildRealtimeVoiceSpeakExactMessage({ text, surfaceLabel: "the caller" }),
        );
      } catch (error) {
        retainedExactSpeechTexts = previous;
        throw error;
      }
    },
    control: {
      bindControl,
      bindBridge: bindControl,
      onEvent: (event) => {
        if (signal.aborted) {
          return;
        }
        if (event.direction === "client" && event.type === "session.continuity.reset") {
          for (const consult of activeConsults) {
            if (consult.delivery) {
              emitConsultLifecycle(consult, { type: "tool.error", payload: {}, final: true });
            }
          }
        }
        const legacyOutcome = handleRealtimeVoiceHarnessBridgeEvent(harness, event);
        if (
          legacyOutcome &&
          (legacyOutcome.status === "failed" || legacyOutcome.status === "incomplete")
        ) {
          warn(`talk Gateway control ${legacyOutcome.message}`);
        }
        if (
          event.direction === "server" &&
          (event.type === "conversation.output_audio.delta" ||
            event.type === "response.audio.delta" ||
            event.type === "response.output_audio.delta")
        ) {
          const turnId = harness.ensureTurn();
          harness.talk.startOutputAudio({ turnId, payload: talkPayload() });
        }
      },
      onTranscript: handleTranscript,
      ...(runControl.handleDelegationInput
        ? {
            handleDelegationInput: (text, respond) => {
              assertActive();
              const echo = readSpeechEcho(text);
              if (echo !== undefined) {
                respond(echo);
                return "control";
              }
              return runControl.handleDelegationInput!(
                text,
                (message) => {
                  assertActive();
                  respond(message);
                },
                params.flushTranscript,
              );
            },
          }
        : {}),
      onToolCall: handleToolCall,
      onResponseDone: (outcome) => {
        if (signal.aborted) {
          return;
        }
        const terminal = harness.finishResponse(outcome);
        if (terminal.ok && (outcome.status === "failed" || outcome.status === "incomplete")) {
          warn(`talk Gateway control ${outcome.message}`);
        }
      },
      onReady: () => {
        if (!signal.aborted) {
          ready = true;
          harness.emit({ type: "session.ready", payload: talkPayload() });
        }
      },
      onError: (error) => {
        if (signal.aborted) {
          return;
        }
        warn(`talk Gateway control provider error: ${error.message}`);
        harness.emit({
          type: "session.error",
          payload: { ...talkPayload(), message: error.message },
          final: true,
        });
      },
      onClose: () => {
        if (signal.aborted) {
          return;
        }
        harness.emit({ type: "session.closed", payload: talkPayload(), final: true });
        harness.close();
        void owner.close({ skipProvider: true }).catch((error: unknown) => {
          warn(`talk Gateway control close failed: ${formatError(error)}`);
        });
      },
    },
    adoptProvider: async (nextCloseProvider) => {
      if (signal.aborted) {
        await nextCloseProvider();
        signal.throwIfAborted();
      }
      closeProvider = nextCloseProvider;
      owner.assertOpen();
    },
    activate: () => {
      owner.assertOpen();
      pendingOwners.delete(owner);
      const previous = owners.get(params.voiceSessionId);
      owners.set(params.voiceSessionId, owner);
      if (previous && previous !== owner) {
        void previous
          .close({ preserveLogicalSession: true, preserveRuns: true })
          .catch((error: unknown) => {
            warn(`talk replaced Gateway transport close failed: ${formatError(error)}`);
          });
      }
    },
    close: (options) => {
      if (closing) {
        return closing;
      }
      ready = false;
      retainedExactSpeechTexts = [];
      const preserveRuns = options?.preserveRuns ?? true;
      acceptingProviderTranscripts = !options?.skipProvider && closeProvider !== undefined;
      pendingOwners.add(owner);
      closing = (params.withCloseSettlement ?? ((run) => run()))(() => {
        appendTranscript = AsyncLocalStorage.bind(params.appendTranscript);
        return Promise.resolve()
          .then(async () => {
            harness.close();
            if (owners.get(params.voiceSessionId) === owner) {
              owners.delete(params.voiceSessionId);
            }
            if (!preserveRuns) {
              for (const { controller, closeDisposition } of activeConsults) {
                if (closeDisposition === "abort") {
                  controller.abort(new Error("Realtime voice session closed"));
                }
              }
            }
            const providerClose = Promise.resolve()
              .then(() => (options?.skipProvider ? undefined : closeProvider?.()))
              .finally(() => {
                acceptingProviderTranscripts = false;
              });
            const controlCleanup = Promise.allSettled([
              runControl.close(),
              preserveRuns ? undefined : Promise.all(consults),
            ]);
            const [providerResult] = await Promise.allSettled([providerClose, controlCleanup]);
            const [transcriptResult] = await Promise.allSettled([params.flushTranscript()]);
            if (!options?.preserveLogicalSession) {
              await params.closeLogicalSession();
            }
            if (providerResult?.status === "rejected") {
              throw providerResult.reason;
            }
            if (transcriptResult?.status === "rejected") {
              throw transcriptResult.reason;
            }
          })
          .finally(() => {
            pendingOwners.delete(owner);
          });
      });
      params.runAgentConsult.revokeRequesterFinal?.();
      lifetime.abort(new Error("Realtime voice session closed"));
      transcriptReadiness.close();
      return closing;
    },
  };
  owner.assertOpen();
  pendingOwners.add(owner);
  registerTalkConnectionCleanup(params.connId, "browser-control", async () => {
    const pendingCloses: Promise<void>[] = [];
    for (const current of [...pendingOwners, ...owners.values()]) {
      if (current.connId === params.connId) {
        pendingCloses.push(
          current.close().catch((error: unknown) => {
            warn(`talk disconnected Gateway control close failed: ${formatError(error)}`);
          }),
        );
      }
    }
    await Promise.all(pendingCloses);
  });
  return owner;
}

export function assertTalkClientVoiceConsultSupported(voiceSessionId: string): void {
  if (owners.get(voiceSessionId)?.brain === "none") {
    throw new Error("This operation requires an agent-backed Talk session");
  }
}

export function sendTalkClientGatewayControlSpeech(params: {
  voiceSessionId: string;
  sessionTarget: PreparedTalkSessionTarget;
  connId?: string;
  text: string;
}): void {
  const owner = owners.get(params.voiceSessionId);
  if (!owner) {
    throw new Error("Gateway-controlled voice session is not active");
  }
  const target = params.sessionTarget;
  if (
    owner.connId !== params.connId ||
    owner.sessionTarget.sessionKey !== target.sessionKey ||
    owner.sessionTarget.canonicalKey !== target.canonicalKey ||
    owner.sessionTarget.agentId !== target.agentId ||
    owner.sessionTarget.storePath !== target.storePath
  ) {
    throw new Error("Gateway-controlled voice session is not owned by this client");
  }
  owner.sendSpeech(params.text);
}

export async function closeTalkClientGatewayControlSession(params: {
  voiceSessionId: string;
  sessionKey: string;
  connId?: string;
}): Promise<boolean> {
  const matching = [...pendingOwners, ...owners.values()].filter(
    (owner) => owner.voiceSessionId === params.voiceSessionId,
  );
  if (matching.length === 0) {
    return false;
  }
  const owned = matching.filter(
    (owner) =>
      owner.sessionTarget.sessionKey === params.sessionKey.trim() && owner.connId === params.connId,
  );
  if (owned.length === 0) {
    throw new Error("Gateway-controlled voice session is not owned by this client");
  }
  await Promise.all(owned.map((owner) => owner.close()));
  return true;
}
