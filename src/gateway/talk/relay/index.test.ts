import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  detachActiveEmbeddedRun,
  attachActiveEmbeddedRun,
} from "../../../agents/embedded-agent-runner/runs.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import {
  readSessionTranscriptMessageEvents,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.js";
import { getAgentEventLifecycleGeneration } from "../../../infra/agent-events.js";
import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";
import { requestRpcSourceCancellation } from "../../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../../sessions/session-lifecycle-admission.test-support.js";
import { drainGlobalSingletonLifecycleState } from "../../../shared/global-singleton.js";
import { captureOpenClawStateDatabaseReadAdmission } from "../../../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../../state/openclaw-state-db.paths.js";
import { clientVoiceSessionTesting } from "../../../talk/client-voice-session.test-support.js";
import type { RealtimeVoiceBridgeCreateRequest } from "../../../talk/provider-contexts.js";
import { resolveRealtimeVoiceProviderCapabilitiesAsync } from "../../../talk/provider-resolver.js";
import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  type RealtimeVoiceAgentConsultRunner,
  type RealtimeVoiceBridge,
  type RealtimeVoiceProviderCapabilities,
} from "../../../talk/provider-types.js";
import { captureEnv, setTestEnvValue } from "../../../test-utils/env.js";
import { expectObjectFields as expectRecordFields } from "../../../test-utils/mock-call-assertions.js";
import { createChatRunState } from "../../server-chat-state.js";
import { createRpcSourceForTest, claimRpcSourceForTest } from "../../test-helpers.rpc-source.js";
import { cleanupTalkConnection, prepareTalkConnectionClose } from "../session-registry.js";
import { prepareTalkSessionTarget } from "../session-target.js";
import {
  completeTalkVoiceChange,
  prepareTalkVoiceReplacement,
  registerTalkVoiceSession,
  requestTalkVoiceChange,
  resolveTalkVoiceSession,
} from "../voice-selection.js";
import { bindTalkRealtimeRelayAgentConsult } from "./agent-consult.js";
import { submitRelayAgentControlProviderResults } from "./forced-consults.js";
import {
  createIdleRelayProvider,
  createRelayAgentConfig,
  createRelayEventRecorder,
  ensureActiveRelayTurnId,
  makeRelayTransport,
  observeRelayTranscriptFailures,
} from "./index.test-support.js";
import {
  acknowledgeTalkRealtimeRelayMark,
  cancelTalkRealtimeRelayTurn,
  closeRelaySession,
  ensureTalkRealtimeRelayVoiceSession,
  flushTalkRealtimeRelayVoiceWrites,
  listTalkRealtimeRelayRunCalls,
  registerTalkRealtimeRelayAgentRun,
  sendTalkRealtimeRelayAudio as sendRelayAudio,
  steerTalkRealtimeRelayAgentRun,
  reserveTalkRealtimeRelaySpeech,
  speakTalkRealtimeRelayLaterText,
  submitTalkRealtimeRelayRunResult,
  submitTalkRealtimeRelayToolResult,
  stopTalkRealtimeRelaySession as stopRelayRaw,
} from "./operations.js";
import { createTalkRealtimeRelaySession as createRelayRaw } from "./session-create.js";
import { usePersistentRelayTestState } from "./session-state.test-support.js";
import { drainingRelaySessions, relaySessions, type RelayAgentRun } from "./state.js";
import { MAX_RELAY_TOOL_CALL_IDENTITIES } from "./tool-call-ledger.js";

const activeRelaySessions = new Map<string, string>();
const relayRunSettlements: Array<() => Promise<void>> = [];
const RELAY_AUTH_ERROR =
  "Realtime provider authentication failed. Check the provider credentials and try again.";
const RELAY_CONFIG_ERROR =
  "Realtime session configuration was rejected. Check the provider and model settings.";
const RELAY_RETRY_ERROR = "Realtime provider cannot start this session right now. Try again later.";
const RELAY_UNAVAILABLE_ERROR = "Realtime provider is unavailable. Try again later.";
const RELAY_GENERIC_ERROR = "Realtime provider error.";
const WORKING_RESULT = {
  status: "working",
  tool: "openclaw_agent_consult",
  message:
    "Tell the person briefly that you are checking, then wait for the final OpenClaw result before answering with the actual result.",
};
const CANCELLED_RESULT = {
  status: "cancelled",
  message: "OpenClaw cancelled this consult before completion. Do not restart it.",
};
const DELIVERED_RESULT = {
  status: "already_delivered",
  message: "OpenClaw already delivered this consult result internally. Do not repeat it.",
};

type RelaySessionParams = Parameters<typeof createRelayRaw>[0];
type RelayFixtureDefaults = "connId" | "providerConfig" | "instructions" | "tools";

function stopRelay(params: Parameters<typeof stopRelayRaw>[0]): ReturnType<typeof stopRelayRaw> {
  const stopped = stopRelayRaw(params);
  activeRelaySessions.delete(params.relaySessionId);
  return stopped;
}

async function createRelay(
  params: Omit<RelaySessionParams, "sessionTarget" | "controlSource" | RelayFixtureDefaults> &
    Partial<Pick<RelaySessionParams, RelayFixtureDefaults | "controlSource">> & {
      sessionKey?: string;
    },
): Promise<ReturnType<typeof createRelayRaw>> {
  const {
    sessionKey,
    connId = "conn-1",
    providerConfig = {},
    instructions = "brief",
    tools = [],
    ...request
  } = params;
  const cfg = params.cfg ?? { agents: { entries: { main: {} } } };
  const capabilities = await resolveRealtimeVoiceProviderCapabilitiesAsync({
    provider: params.provider,
    providerConfig,
    cfg,
    model: params.model,
    surface: "gateway-relay",
  });
  const session = createRelayRaw({
    ...request,
    connId,
    providerConfig,
    instructions,
    tools,
    controlSource:
      params.controlSource ??
      (capabilities?.handlesAgentConsult === true ? "delegation" : "transcript"),
    capabilities,
    context: request.context,
    cfg,
    sessionTarget: await prepareTalkSessionTarget(cfg, sessionKey ?? "agent:main:main"),
  });
  activeRelaySessions.set(session.relaySessionId, connId);
  return session;
}

function indexRpcSourceForTest(ref: ReturnType<typeof createRpcSourceForTest>) {
  rpcSourceTesting.set("run-1", ref);
  void ref.input.settlement.promise.finally(() => rpcSourceTesting.deleteExpected("run-1", ref));
}

async function claimRelayRunForTest(
  source: ReturnType<typeof createRpcSourceForTest>,
  backend?: Parameters<typeof attachActiveEmbeddedRun>[1],
) {
  const release = await claimRpcSourceForTest(source);
  const claim = source.input.claim!;
  const sessionId = source.input.sourceSessionId ?? "";
  const attachment = backend
    ? attachActiveEmbeddedRun(
        sessionId,
        backend,
        source.input.mailbox.key,
        undefined,
        "main",
        claim.operation!,
      )
    : undefined;
  let finished: Promise<void> | undefined;
  const finish = () =>
    (finished ??= Promise.resolve().then(async () => {
      source.input.abortSignal.removeEventListener("abort", onAbort);
      try {
        if (backend && attachment) {
          detachActiveEmbeddedRun(
            sessionId,
            backend,
            source.input.mailbox.key,
            undefined,
            "run_completed",
            attachment,
          );
        }
      } finally {
        release();
      }
      await claim.settlement.promise;
    }));
  const onAbort = () => {
    void finish();
  };
  source.input.abortSignal.addEventListener("abort", onAbort, { once: true });
  relayRunSettlements.push(finish);
}

function createRelayContext(overrides: Record<string, unknown> = {}) {
  return {
    broadcastToConnIds: vi.fn(),
    getRuntimeConfig: () => ({}),
    logGateway: { warn: vi.fn() },
    ...overrides,
  } as never;
}

function voiceRecord(session: { relaySessionId: string }) {
  return clientVoiceSessionTesting.readRecord("main", session.relaySessionId);
}

function relayTarget(session: { relaySessionId: string }, connId = "conn-1") {
  return { relaySessionId: session.relaySessionId, connId };
}

function submitResult(
  session: { relaySessionId: string },
  callId: string,
  result: Parameters<typeof submitTalkRealtimeRelayToolResult>[0]["result"],
  options?: Parameters<typeof submitTalkRealtimeRelayToolResult>[0]["options"],
) {
  return submitTalkRealtimeRelayToolResult({ ...relayTarget(session), callId, result, options });
}

function steerCancel(session: { relaySessionId: string }) {
  return steerTalkRealtimeRelayAgentRun({
    ...relayTarget(session),
    text: "cancel that",
    mode: "cancel",
  });
}

function registerRun(
  session: { relaySessionId: string },
  callId: string | undefined,
  runId = "run-1",
  sessionKey = "agent:main:main",
) {
  return registerTalkRealtimeRelayAgentRun({ ...relayTarget(session), callId, runId, sessionKey });
}

function cancelTurn(
  session: { relaySessionId: string },
  turnId?: string,
  reason?: Parameters<typeof cancelTalkRealtimeRelayTurn>[0]["reason"],
) {
  return cancelTalkRealtimeRelayTurn({ ...relayTarget(session), turnId, reason });
}

function transmitAudio(
  session: { relaySessionId: string },
  audioBase64: string,
  timestamp?: number,
) {
  return sendRelayAudio({ ...relayTarget(session), audioBase64, timestamp });
}

function providerEvent(
  request: RealtimeVoiceBridgeCreateRequest | undefined,
  type: string,
  fields: Omit<
    Parameters<NonNullable<RealtimeVoiceBridgeCreateRequest["onEvent"]>>[0],
    "type" | "direction"
  > = {},
) {
  request?.onEvent?.({ direction: "server", type, ...fields });
}

function toolCall(
  request: RealtimeVoiceBridgeCreateRequest | undefined,
  itemId: string,
  callId: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  request?.onToolCall?.({ itemId, callId, name, args });
}

function resetContinuity(request: RealtimeVoiceBridgeCreateRequest | undefined) {
  request?.onEvent?.({ direction: "client", type: "session.continuity.reset" });
}

function consultCall(
  request: RealtimeVoiceBridgeCreateRequest | undefined,
  itemId: string,
  callId: string,
  question: string,
) {
  toolCall(request, itemId, callId, "openclaw_agent_consult", { question });
}

function eventPayloads(
  events: Array<{ payload: unknown }>,
  selector: string | ((payload: Record<string, unknown>) => boolean),
  callId?: string,
) {
  return events
    .map(({ payload }) => payload)
    .filter(
      (payload): payload is Record<string, unknown> =>
        typeof payload === "object" &&
        payload !== null &&
        (typeof selector === "string"
          ? (payload as Record<string, unknown>).type === selector
          : selector(payload as Record<string, unknown>)) &&
        (callId === undefined || (payload as Record<string, unknown>).callId === callId),
    );
}

function captureProvider(createBridge: () => RealtimeVoiceBridge = () => makeRelayTransport()) {
  let request: RealtimeVoiceBridgeCreateRequest | undefined;
  return {
    provider: createIdleRelayProvider((input) => {
      request = input;
      return createBridge();
    }),
    get request() {
      return request;
    },
  };
}

function captureControlProvider(
  supportsToolCalls: boolean,
  handlesAgentConsult: boolean,
  baseSupportsToolCalls = supportsToolCalls,
) {
  const bridge = makeRelayTransport({ sendUserMessage: vi.fn() });
  const captured = captureProvider(() => bridge);
  const capabilities: RealtimeVoiceProviderCapabilities = {
    transports: ["gateway-relay"],
    inputAudioFormats: [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ],
    outputAudioFormats: [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ],
    supportsToolCalls: baseSupportsToolCalls,
  };
  captured.provider.capabilities = capabilities;
  Object.defineProperty(
    captured.provider,
    Symbol.for("openclaw.internal.realtime-voice-provider.v1"),
    {
      value: {
        isBrowserSessionConfigured: () => true,
        resolveGatewayRelayCapabilities: () => ({
          ...capabilities,
          supportsToolCalls,
          handlesAgentConsult,
        }),
      },
    },
  );
  return {
    ...captured,
    get request() {
      return captured.request;
    },
    bridge,
  };
}

function mockEventPayloads(mock: ReturnType<typeof vi.fn>, type: string) {
  return eventPayloads(
    mock.mock.calls.map(([, payload]) => ({ payload })),
    type,
  );
}

function embeddedBackend(abort = vi.fn()) {
  return {
    runId: "run-1",
    queueMessage: vi.fn(async () => undefined),
    isStreaming: () => true,
    isCompacting: () => false,
    abort,
  };
}

describe("talk realtime relay helpers", () => {
  it.each(["late claim", "revocation"] as const)(
    "forwards the retained runner's %s",
    (operation) => {
      const claimFailureAppend = vi.fn(() => true);
      const adoptCompletionClaims = vi.fn();
      const revokeRequesterFinal = vi.fn();
      const runPrompt = Object.assign(
        vi.fn<RealtimeVoiceAgentConsultRunner>(async () => ({ text: "done" })),
        {
          adoptCompletionClaims,
          claimAppend: vi.fn(() => true),
          claimFailureAppend,
          revokeRequesterFinal,
        },
      );
      let current = true;
      const runner = bindTalkRealtimeRelayAgentConsult(
        runPrompt,
        () => current,
        async () => {},
      );
      if (operation === "late claim") {
        runner.adoptCompletionClaims();
        expect(adoptCompletionClaims).toHaveBeenCalledOnce();
        current = false;
        expect(runner.claimFailureAppend()).toBe(false);
        expect(claimFailureAppend).toHaveBeenCalledOnce();
      } else {
        runner.revokeRequesterFinal();
        expect(revokeRequesterFinal).toHaveBeenCalledOnce();
      }
    },
  );
});

describe("talk realtime gateway relay", () => {
  const { cleanupIsolatedRelayState } = usePersistentRelayTestState(
    activeRelaySessions,
    async () => {
      for (const finish of relayRunSettlements.splice(0)) {
        await finish();
      }
    },
  );

  it("keeps transcripts as speech and refuses agent operations for a direct relay", async () => {
    const captured = captureControlProvider(false, false);
    const session = await createRelay({
      context: createRelayContext(),
      provider: captured.provider,
      controlSource: "none",
    });
    const request = expectDefined(captured.request, "provider request");
    expect(request.runAgentConsult).toBeUndefined();
    expect(request.handleDelegationInput).toBeUndefined();
    request.onTranscript?.("user", "cancel", true);
    consultCall(request, "unexpected", "unexpected", "Check status");
    expect(
      relaySessions.get(session.relaySessionId)?.harness.talk.recentEvents.at(-1),
    ).toMatchObject({ type: "transcript.done", payload: { text: "cancel" }, brain: "none" });
    await expect(
      ensureTalkRealtimeRelayVoiceSession({
        ...relayTarget(session),
        sessionKey: "agent:main:main",
      }),
    ).rejects.toThrow("agent-backed Talk session");
    await expect(steerCancel(session)).rejects.toThrow("agent-backed Talk session");
    expect(() => submitResult(session, "unexpected", {})).toThrow("agent-backed Talk session");
    expect(captured.bridge.submitToolResult).not.toHaveBeenCalled();
    expect(captured.bridge.sendUserMessage).not.toHaveBeenCalled();
  });

  it.each([
    { forced: true, interrupt: undefined, expectedInterrupt: true },
    { forced: false, interrupt: undefined, expectedInterrupt: true },
    { forced: false, interrupt: false, expectedInterrupt: false },
    { forced: true, interrupt: false, expectedInterrupt: false },
  ])(
    "resolves forced audio routing $forced independently of interruption $interrupt",
    async ({ forced, interrupt, expectedInterrupt }) => {
      const captured = captureProvider();
      await createRelay({
        context: { broadcastToConnIds: vi.fn() } as never,
        provider: captured.provider,
        providerConfig: interrupt === undefined ? {} : { interruptResponseOnInputAudio: interrupt },
        forceAgentConsultOnFinalTranscript: forced,
      });
      expect(captured.request).toMatchObject({
        autoRespondToAudio: !forced,
        interruptResponseOnInputAudio: expectedInterrupt,
      });
    },
  );

  it.each(["failed", "cancelled"] as const)(
    "keeps a relay reusable after a %s response",
    async (status) => {
      const close = vi.fn();
      const { session, captured, events } = await createEventRelay(makeRelayTransport({ close }));
      void transmitAudio(session, "AQI=", 1);
      expect(eventPayloads(events, "responseStarted")).toHaveLength(0);
      providerEvent(captured.request, "response.created", { responseId: "response-1" });
      const firstTurnId = findEventPayload(events, "responseStarted").turnId;
      const raw = "private-outcome-detail";
      captured.request?.onResponseDone?.({
        status,
        responseId: "response-1",
        message: raw,
        reason: raw,
        error: { message: raw, code: raw, type: raw },
      });
      if (status !== "cancelled") {
        expect(findEventPayload(events, "error")).toMatchObject({
          message: RELAY_GENERIC_ERROR,
          talkEvent: {
            type: "session.error",
            final: true,
            payload: { code: "realtime_unavailable", message: RELAY_GENERIC_ERROR },
          },
        });
      }
      expect(JSON.stringify(events)).not.toContain(raw);
      providerEvent(captured.request, "response.done", { responseId: "response-1" });
      expect(eventPayloads(events, "error")).toHaveLength(status === "cancelled" ? 0 : 1);
      expect(eventPayloads(events, "audioDone")).toMatchObject([
        {
          talkEvent: {
            turnId: firstTurnId,
            type: status === "cancelled" ? "turn.cancelled" : "turn.ended",
          },
        },
      ]);
      expect(relaySessions.has(session.relaySessionId)).toBe(true);
      expect(close).not.toHaveBeenCalled();
      void transmitAudio(session, "AwQ=", 2);
      providerEvent(captured.request, "response.created", { responseId: "response-2" });
      expect(eventPayloads(events, "responseStarted")).toHaveLength(2);
      expect(eventPayloads(events, "responseStarted").at(-1)?.turnId).not.toBe(firstTurnId);
      captured.request?.onResponseDone?.({ status: "completed" });
      providerEvent(captured.request, "response.done", { responseId: "response-2" });
      expect(eventPayloads(events, "audioDone")).toHaveLength(2);
      expect(events.at(-1)?.payload).toMatchObject({
        type: "audioDone",
        talkEvent: { type: "turn.ended" },
      });
      expect(relaySessions.has(session.relaySessionId)).toBe(true);
      expect(close).not.toHaveBeenCalled();
    },
  );

  async function createEventRelay(
    bridge: RealtimeVoiceBridge = makeRelayTransport(),
    options: Omit<Parameters<typeof createRelay>[0], "provider" | "context"> = {},
  ) {
    const captured = captureProvider(() => bridge);
    const { events, context, closed } = createRelayEventRecorder();
    const session = await createRelay({
      context,
      provider: captured.provider,
      ...options,
    });
    await Promise.resolve();
    return { session, captured, events, closed };
  }

  async function createMockRelay(
    bridge: RealtimeVoiceBridge = makeRelayTransport(),
    options: Omit<Parameters<typeof createRelay>[0], "provider" | "context"> = {},
  ) {
    const captured = captureProvider(() => bridge);
    const broadcastToConnIds = vi.fn();
    const session = await createRelay({
      context: { broadcastToConnIds } as never,
      provider: captured.provider,
      ...options,
    });
    return { session, captured, broadcastToConnIds };
  }

  it("closes only realtime relays owned by the disconnected connection", async () => {
    const lateConnect = createDeferred();
    const bridges: Array<{
      request: RealtimeVoiceBridgeCreateRequest;
      bridge: ReturnType<typeof makeRelayTransport>;
    }> = [];
    const provider = createIdleRelayProvider((request) => {
      const connect = bridges.length === 1 ? () => lateConnect.promise : async () => {};
      const bridge = makeRelayTransport({ connect: vi.fn(connect) });
      bridges.push({ request, bridge });
      return bridge;
    });
    const logGateway = { warn: vi.fn() };
    const broadcastToConnIds = vi.fn();
    const context = createRelayContext({ broadcastToConnIds, logGateway });
    const create = (connId: string) => createRelay({ context, connId, provider });
    const first = await create("conn-owner");
    await ensureTalkRealtimeRelayVoiceSession({
      ...relayTarget(first, "conn-owner"),
      sessionKey: "agent:main:main",
    });
    expect(voiceRecord(first)?.status).toBe("open");
    const second = await create("conn-owner");
    const unrelated = await create("conn-other");
    const ownerBridge = expectDefined(bridges[0], "owner bridge");
    const otherBridge = expectDefined(bridges[2], "unrelated bridge");
    ownerBridge.bridge.close.mockImplementationOnce(() => {
      throw new Error("provider close failed");
    });
    expect(() => cleanupTalkConnection("conn-owner", logGateway)).not.toThrow();
    lateConnect.reject(new Error("late connect failure"));
    await Promise.allSettled([lateConnect.promise]);
    expect(bridges.map(({ bridge }) => bridge.close.mock.calls.length)).toEqual([1, 1, 0]);
    await vi.waitFor(() => expect(voiceRecord(first)?.status).toBe("closed"));
    expect(logGateway.warn).toHaveBeenCalledWith(expect.stringContaining("provider close failed"));
    expect(mockEventPayloads(broadcastToConnIds, "close")).toContainEqual(
      expect.objectContaining({
        relaySessionId: first.relaySessionId,
        talkEvent: expect.objectContaining({ type: "session.closed", final: true }),
      }),
    );
    expect(
      mockEventPayloads(broadcastToConnIds, "error").map((p) => p.relaySessionId),
    ).not.toContain(second.relaySessionId);
    const count = broadcastToConnIds.mock.calls.length;
    const request = ownerBridge.request;
    request.onReady?.();
    request.onError?.(new Error("late provider error"));
    providerEvent(request, "response.created", { responseId: "late-response" });
    providerEvent(request, "response.done");
    request.onAudio(Buffer.from("late audio"));
    request.onClearAudio("barge-in");
    request.onMark?.("late-mark");
    request.onTranscript?.("user", "late transcript", true);
    consultCall(request, "late-item", "late-call", "late consult");
    request.onClose?.("error");
    await expect(request.runAgentConsult!({ prompt: "late direct consult" })).rejects.toThrow(
      "Realtime gateway-relay session is closed",
    );
    await Promise.resolve();
    expect(broadcastToConnIds).toHaveBeenCalledTimes(count);
    expect(ownerBridge.bridge.submitToolResult).not.toHaveBeenCalled();
    for (const session of [first, second]) {
      expect(() =>
        sendRelayAudio({ ...relayTarget(session, "conn-owner"), audioBase64: "AQI=" }),
      ).toThrow("Unknown realtime relay session");
    }
    void sendRelayAudio({ ...relayTarget(unrelated, "conn-other"), audioBase64: "AQI=" });
    expect(otherBridge.bridge.sendAudio).toHaveBeenCalledOnce();
    void stopRelay(relayTarget(unrelated, "conn-other"));
    cleanupTalkConnection("conn-other", logGateway);
    expect(otherBridge.bridge.close).toHaveBeenCalledOnce();
  });

  it("rejects a consult when its relay is replaced during startup", async () => {
    const { captured, session } = await createMockRelay(undefined, {
      connId: "conn-replaced-runner",
    });
    const original = relaySessions.get(session.relaySessionId);
    const runAgentConsult = captured.request?.runAgentConsult;
    if (!original || !runAgentConsult) {
      throw new Error("expected active relay agent runner");
    }
    expect(captured.request?.agentId).toBe("main");

    const run = runAgentConsult({ prompt: "late consult", signal: AbortSignal.timeout(1_000) });
    const replacement = { ...original, activeAgentRuns: new Map<string, RelayAgentRun>() };
    relaySessions.set(session.relaySessionId, replacement);
    try {
      await expect(run).rejects.toThrow("Realtime gateway-relay session is closed");
    } finally {
      relaySessions.set(session.relaySessionId, original);
      void stopRelay(relayTarget(session, "conn-replaced-runner"));
    }
  });

  it.each(["error before close", "close before error", "construction failure"] as const)(
    "rejects a synchronous provider %s during bridge creation",
    async (mode) => {
      const bridge = makeRelayTransport();
      const expected =
        mode === "construction failure"
          ? RELAY_CONFIG_ERROR
          : mode === "error before close"
            ? RELAY_AUTH_ERROR
            : "Realtime provider closed during session creation: completed";
      const provider = createIdleRelayProvider((request) => {
        const error = Object.assign(new Error("raw-provider-secret"), {
          status: mode === "construction failure" ? 404 : 401,
        });
        if (mode === "construction failure") {
          throw error;
        }
        if (mode === "error before close") {
          request.onError?.(error);
        }
        request.onClose?.(mode === "error before close" ? "error" : "completed");
        if (mode === "close before error") {
          request.onError?.(error);
        }
        return bridge;
      });
      const broadcastToConnIds = vi.fn();
      await expect(
        createRelay({
          context: createRelayContext({ broadcastToConnIds }),
          connId: "conn-early-terminal",
          provider,
          ...(mode === "construction failure" ? { model: "gpt-realtime-test-public" } : {}),
        }),
      ).rejects.toThrow(new Error(expected));
      expect(bridge.connect).not.toHaveBeenCalled();
      expect(bridge.sendAudio).not.toHaveBeenCalled();
      if (mode !== "construction failure") {
        expect(bridge.close).toHaveBeenCalledOnce();
      }
      expect(broadcastToConnIds).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["agent:main:main", "agent:main:main", "main", "per-sender" as const],
    ["main", "agent:main:work", "work", "per-sender" as const],
    ["agent:main:main", "global", "main", "global" as const],
  ])(
    "appends relay transcripts from %s to %s",
    async (sessionKey, canonicalKey, mainKey, scope) => {
      const outerStateAdmission = captureOpenClawStateDatabaseReadAdmission(
        resolveOpenClawStateSqlitePath(),
      );
      const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
      const tempDir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-relay-voice-")),
      );
      setTestEnvValue("OPENCLAW_STATE_DIR", tempDir);
      const storePath = path.join(tempDir, "configured", "sessions.sqlite");
      const cfg: OpenClawConfig = { session: { store: storePath, mainKey, scope } };
      try {
        await replaceSessionEntry(
          { agentId: "main", sessionKey: canonicalKey, storePath },
          { sessionId: "relay-voice-session", updatedAt: Date.now() },
        );
        const captured = captureProvider();
        const session = await createRelay({
          context: createRelayContext(),
          connId: "conn-voice",
          cfg,
          provider: captured.provider,
          sessionKey,
        });
        captured.request?.onTranscript?.("user", "relay hello", true);
        captured.request?.onTranscript?.("assistant", "relay response", true);
        await flushTalkRealtimeRelayVoiceWrites(relayTarget(session, "conn-voice"));

        const events = readSessionTranscriptMessageEvents({
          agentId: "main",
          sessionId: "relay-voice-session",
          storePath,
        });
        expect(voiceRecord(session)).toMatchObject({
          agentId: "main",
          sessionKey,
          origin: "relay",
        });
        expect(events).toHaveLength(2);
        expect(events[0]?.event).toMatchObject({
          id: `voice:${session.relaySessionId}:1`,
          message: { role: "user", content: [{ type: "text", text: "relay hello" }] },
        });
        expect(events[1]?.event).toMatchObject({
          id: `voice:${session.relaySessionId}:2`,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "relay response" }],
            api: "realtime",
            provider: "relay-test",
            model: "realtime-voice",
          },
        });
        void stopRelay(relayTarget(session, "conn-voice"));
        await vi.waitFor(() => expect(voiceRecord(session)?.status).toBe("closed"));
      } finally {
        await cleanupIsolatedRelayState(tempDir);
        envSnapshot.restore();
        await fs.rm(tempDir, { recursive: true, force: true });
      }
      expect(() => outerStateAdmission.assertCurrent()).not.toThrow();
    },
  );

  it("emits one terminal error and close when transcript persistence overflows", async () => {
    setRuntimeConfigSnapshot({});
    const { promise: queueBlocked, resolve: releaseQueue } = createDeferred();
    try {
      await replaceSessionEntry(
        { agentId: "main", sessionKey: "agent:main:main" },
        { sessionId: "relay-voice-overflow-session", updatedAt: Date.now() },
      );
      const bridge = makeRelayTransport();
      const { session, captured, events, closed } = await createEventRelay(bridge);
      const relay = relaySessions.get(session.relaySessionId);
      if (!relay) {
        throw new Error("expected active relay");
      }
      relay.voiceTranscriptQueue.enqueue(async () => await queueBlocked);

      for (let index = 0; index < 10_000; index += 1) {
        captured.request?.onTranscript?.("user", `message ${index}`, true);
      }

      const errorPayloads = eventPayloads(events, "error");
      expect(errorPayloads).toMatchObject([
        { message: expect.stringContaining("persistence could not keep up") },
      ]);
      expect(errorPayloads[0]).not.toHaveProperty("code");
      expect(bridge.close).toHaveBeenCalledOnce();
      expect(relaySessions.has(session.relaySessionId)).toBe(false);
      expect(drainingRelaySessions.has(relay)).toBe(true);
      await closed;
      expect(eventPayloads(events, "close")).toMatchObject([{ reason: "error" }]);

      const createAnother = () =>
        createRelay({
          context: createRelayContext(),
          provider: createIdleRelayProvider(),
        });
      await createAnother();
      await expect(createAnother()).rejects.toThrow(
        "Too many active realtime relay sessions for this connection",
      );

      releaseQueue();
      await expectDefined(relay.closing, "relay close").completion;
      expect(drainingRelaySessions.has(relay)).toBe(false);
      expect(voiceRecord(session)?.status).toBe("closed");
    } finally {
      releaseQueue();
    }
  });

  it.each([
    { sessionKey: "main", initialAgent: "main", close: true },
    { sessionKey: " agent:main:main ", initialAgent: "ops", close: false },
  ] as const)(
    "pins the relay owner for $sessionKey",
    async ({ sessionKey, initialAgent, close }) => {
      let runtimeConfig = createRelayAgentConfig(initialAgent);
      const session = createRelayRaw({
        controlSource: "transcript",
        context: {
          broadcastToConnIds: vi.fn(),
          getRuntimeConfig: () => runtimeConfig,
          logGateway: { warn: vi.fn() },
        } as never,
        connId: "conn-owner-pin",
        provider: createIdleRelayProvider(),
        providerConfig: {},
        instructions: "brief",
        tools: [],
        sessionTarget: await prepareTalkSessionTarget(runtimeConfig, sessionKey),
      });
      activeRelaySessions.set(session.relaySessionId, "conn-owner-pin");
      runtimeConfig = createRelayAgentConfig("ops");
      await ensureTalkRealtimeRelayVoiceSession({
        ...relayTarget(session, "conn-owner-pin"),
        sessionKey: sessionKey.trim(),
      });
      if (close) {
        void stopRelay(relayTarget(session, "conn-owner-pin"));
        await vi.waitFor(() => expect(voiceRecord(session)?.status).toBe("closed"));
      } else {
        expect(voiceRecord(session)).toMatchObject({
          status: "open",
        });
      }
      expect(clientVoiceSessionTesting.readRecord("ops", session.relaySessionId)).toBeUndefined();
    },
  );

  it("logs relay transcript append failures", async () => {
    const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
    const tempDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-relay-voice-failure-")),
    );
    setTestEnvValue("OPENCLAW_STATE_DIR", tempDir);
    const warn = vi.fn();
    const failures = observeRelayTranscriptFailures();
    try {
      vi.useFakeTimers();
      const captured = captureProvider();
      const session = await createRelay({
        context: createRelayContext({ logGateway: { warn } }),
        connId: "conn-voice-failure",
        cfg: {},
        provider: captured.provider,
        sessionKey: "agent:main:missing",
      });
      captured.request?.onTranscript?.("user", "cannot persist", true);
      await failures.afterAttempt(0);
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      await failures.afterAttempt(1);
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await flushTalkRealtimeRelayVoiceWrites(relayTarget(session, "conn-voice-failure"));

      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("realtime relay transcript append failed"),
      );
      await stopRelay(relayTarget(session, "conn-voice-failure"));
      expect(voiceRecord(session)?.status).toBe("closed");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      failures.restore();
      await cleanupIsolatedRelayState(tempDir);
      envSnapshot.restore();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  async function createForcedConsultFixture(
    nativeCallIds: string[],
    options: {
      firstSubmission?: Promise<void>;
      supportsToolResultContinuation?: boolean;
      supportsToolResultSuppression?: boolean;
    } = {},
  ) {
    vi.useFakeTimers();
    const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
    if (options.firstSubmission) {
      submitToolResult.mockReturnValueOnce(options.firstSubmission);
    }
    const sendUserMessage = vi.fn();
    const bridge = makeRelayTransport({
      supportsToolResultContinuation: options.supportsToolResultContinuation ?? false,
      supportsToolResultSuppression: options.supportsToolResultSuppression ?? false,
      sendUserMessage,
      submitToolResult,
    });
    const { session, captured, events } = await createEventRelay(bridge, {
      instructions: "be brief",
      forceAgentConsultOnFinalTranscript: true,
    });
    captured.request?.onTranscript?.("user", "Can you check this?", true);
    await vi.advanceTimersByTimeAsync(250);
    const forcedToolCall = findEventPayload(events, "toolCall", { forced: true });
    for (const callId of nativeCallIds) {
      consultCall(captured.request, `item-${callId}`, callId, "Can you check this?");
    }
    const callId = String(forcedToolCall.callId);
    return {
      bridgeRequest: captured.request,
      bridge,
      cancel: (reason?: string) =>
        cancelTurn(session, ensureActiveRelayTurnId(session.relaySessionId), reason),
      callId,
      submit: (
        result: Parameters<typeof submitResult>[2],
        resultOptions?: Parameters<typeof submitResult>[3],
      ) => submitResult(session, callId, result, resultOptions),
      events,
      sendUserMessage,
      session,
      submitToolResult,
    };
  }

  async function createAbortableRelayRunFixture(
    provider = createIdleRelayProvider(),
    options: {
      register?: boolean;
      voiceSelection?: boolean;
      forceAgentConsult?: boolean;
      backend?: Parameters<typeof attachActiveEmbeddedRun>[1];
    } = {},
  ) {
    const target = await prepareTalkSessionTarget({}, "main");
    const source = createRpcSourceForTest(
      {
        requester: { connectionId: "conn-1" },
        lifecycleGeneration: getAgentEventLifecycleGeneration(),
      },
      {
        runId: "run-1",
        sessionId: "run-1",
        sessionKey: target.canonicalKey,
        agentId: "main",
        storeScope: target.storePath,
      },
    );
    await claimRelayRunForTest(source, options.backend);
    const abortController = {
      signal: source.input.abortSignal,
      abort: (reason?: unknown) => requestRpcSourceCancellation(source, reason),
    };
    const broadcastToConnIds = vi.fn();
    const broadcast = vi.fn();
    const nodeSendToSession = vi.fn();
    const removeChatRun = vi.fn(() => ({ sessionKey: "agent:main:main", clientRunId: "run-1" }));
    const chatRunState = createChatRunState();
    Object.assign(chatRunState.getOrCreate("run-1"), {
      buffer: "partial answer",
      agentText: {
        assistant: {
          lastSentAt: Date.now(),
          bufferedEvent: {
            payload: {
              runId: "run-1",
              seq: 1,
              stream: "assistant",
              ts: Date.now(),
              data: { text: "pending", delta: "pending" },
            },
          },
        },
      },
    });
    indexRpcSourceForTest(source);
    const context = {
      broadcastToConnIds,
      broadcast,
      nodeSendToSession,
      logGateway: { warn: vi.fn() },
      chatRunState,
      removeChatRun,
      agentRunSeq: new Map(),
      getRuntimeConfig: () => ({}),
    } as never;
    const session = await createRelay({
      context,
      provider,
      sessionKey: "main",
      forceAgentConsultOnFinalTranscript: options.forceAgentConsult,
      ...(options.voiceSelection
        ? {
            clientCapabilities: ["voice-selection" as const],
            voiceSelectionVoices: ["cove", "ember"],
          }
        : {}),
    });
    ensureActiveRelayTurnId(session.relaySessionId);

    if (options.register !== false) {
      await registerRun(session, "call-1", "run-1", "agent:main:main");
    }
    return {
      submit: (
        result: Parameters<typeof submitResult>[2],
        resultOptions?: Parameters<typeof submitResult>[3],
      ) => submitResult(session, "call-1", result, resultOptions),
      cancel: (reason?: string) =>
        cancelTurn(session, ensureActiveRelayTurnId(session.relaySessionId), reason),
      eventsOf: (type: string) => mockEventPayloads(broadcastToConnIds, type),
      abortController,
      broadcast,
      nodeSendToSession,
      removeChatRun,
      chatRunState,
      broadcastToConnIds,
      session,
    };
  }

  async function createRunRelay(
    overrides: Partial<RealtimeVoiceBridge>,
    options: Parameters<typeof createAbortableRelayRunFixture>[1] = {},
  ) {
    const bridge = makeRelayTransport(overrides);
    const captured = captureProvider(() => bridge);
    return {
      ...(await createAbortableRelayRunFixture(captured.provider, options)),
      captured,
      bridge,
    };
  }

  function startRelayVoiceChange(voiceSessionId: string, ready = true) {
    const selected = resolveTalkVoiceSession({ kind: "client", connId: "conn-1", voiceSessionId });
    const send = vi.fn();
    const changing = requestTalkVoiceChange({
      session: selected,
      voice: "ember",
      requesterConnId: "conn-1",
      assertCurrent: () => {},
      send,
    });
    void changing.catch(() => {});
    const changeId = send.mock.calls[0]?.[0].changeId as string;
    const launch = prepareTalkVoiceReplacement({
      voiceChangeId: changeId,
      connId: "conn-1",
      sessionKey: "main",
    });
    const replacementId = `${voiceSessionId}-replacement`;
    const unregister = registerTalkVoiceSession({
      voiceSessionId: replacementId,
      connId: "conn-1",
      sessionTarget: selected.sessionTarget,
      selection: { ...selected.selection, voice: "ember" },
      launch: selected.launch,
      voiceChangeId: changeId,
      providerReady: ready,
    });
    const completion = ready
      ? completeTalkVoiceChange({
          changeId,
          connId: "conn-1",
          voiceSessionId: replacementId,
          outcome: "ready",
        })
      : undefined;
    void completion?.catch(() => {});
    return {
      launch: launch?.launch,
      send,
      changing,
      changeId,
      replacementId,
      completion,
      cleanup: async () => {
        unregister();
        cleanupTalkConnection("conn-1", { warn: vi.fn() });
        await changing.catch(() => {});
        await completion?.catch(() => {});
      },
    };
  }

  it("keeps client voice selection separate from normalized provider capabilities", async () => {
    const captured = captureProvider();
    const provider = captured.provider;
    provider.capabilities = {
      transports: ["gateway-relay"],
      inputAudioFormats: [],
      outputAudioFormats: [],
      supportsToolCalls: false,
      supportsBargeIn: false,
    };
    const session = await createRelay({
      context: createRelayContext(),
      provider,
      providerConfig: { model: "normalized-provider-model", voice: "cove" },
      model: "requested-model-alias",
      clientCapabilities: ["voice-selection"],
      voiceSelectionVoices: ["cove", "ember"],
      sessionKey: "main",
    });
    expect(session).toMatchObject({ model: "requested-model-alias", voice: "cove" });
    expect(captured.request?.providerConfig).toMatchObject({ model: "normalized-provider-model" });
    const changing = startRelayVoiceChange(session.relaySessionId, false);
    try {
      expect(changing.launch).toMatchObject({ model: "normalized-provider-model", voice: "ember" });
      expect(relaySessions.get(session.relaySessionId)?.capabilities).toBe(provider.capabilities);
    } finally {
      await changing.cleanup();
    }
  });

  it("aborts the exact relay consult when the provider cancels its tool call", async () => {
    const submitToolResult = vi.fn();
    const { captured, ...fixture } = await createRunRelay({ submitToolResult });
    await Promise.resolve();
    consultCall(captured.request, "call-1", "call-1", "status?");

    providerEvent(captured.request, "tool.call.cancelled", { itemId: "call-1" });

    expect(fixture.abortController.signal.aborted).toBe(true);
    expect(fixture.eventsOf("toolCallCancelled")).toEqual([
      expect.objectContaining({
        relaySessionId: fixture.session.relaySessionId,
        type: "toolCallCancelled",
        callId: "call-1",
      }),
    ]);
    await submitResult(fixture.session, "call-1", { result: "late" });
    expect(submitToolResult).not.toHaveBeenCalled();

    const eventCount = fixture.broadcastToConnIds.mock.calls.length;
    providerEvent(captured.request, "tool.call.cancelled", { itemId: "call-1" });
    providerEvent(captured.request, "tool.call.cancelled", { itemId: "unknown" });
    consultCall(captured.request, "call-1-replay", "call-1", "status?");
    expect(fixture.broadcastToConnIds).toHaveBeenCalledTimes(eventCount);

    resetContinuity(captured.request);
    captured.request?.onReady?.();
    relaySessions
      .get(fixture.session.relaySessionId)
      ?.harness.talk.startTurn({ turnId: "replacement-turn" });
    consultCall(captured.request, "replacement-item", "call-1", "status?");
    const replacementCall = fixture.eventsOf("toolCall").at(-1);
    expect(replacementCall?.itemId).toBe("replacement-item");
    expect(replacementCall?.callId).not.toBe("call-1");
    await submitResult(fixture.session, String(replacementCall?.callId), {
      result: "replacement result",
    });
    expect(submitToolResult).toHaveBeenCalledExactlyOnceWith(
      "call-1",
      { result: "replacement result" },
      undefined,
    );
  });

  it.each([
    { label: "provider", source: "provider", accepted: true },
    { label: "turn with an accepted result", source: "turn", accepted: true },
    { label: "turn with a pending result", source: "turn", accepted: false },
  ])("aborts a consult that registers after $label cancellation", async ({ source, accepted }) => {
    const cancellationAccepted = createDeferred();
    const { captured, ...fixture } = await createRunRelay(
      {
        submitToolResult: vi.fn(() => cancellationAccepted.promise),
      },
      { register: false },
    );
    await Promise.resolve();
    consultCall(captured.request, "call-1", "call-1", "status?");
    try {
      if (source === "provider") {
        providerEvent(captured.request, "tool.call.cancelled", { itemId: "call-1" });
      } else {
        const cancelled = cancelTurn(fixture.session, undefined, "user");
        providerEvent(captured.request, "response.cancelled");
        await cancelled;
        expect(relaySessions.has(fixture.session.relaySessionId)).toBe(true);
        if (accepted) {
          cancellationAccepted.resolve();
          await nextEventLoopTurn();
        }
      }

      await expect(
        registerRun(fixture.session, "call-1", "run-1", "agent:main:main"),
      ).rejects.toThrow("Realtime provider cancelled the tool call before run registration");
      expect(fixture.abortController.signal.aborted).toBe(true);
    } finally {
      cancellationAccepted.resolve();
      await nextEventLoopTurn();
    }
  });

  it("cancels the forced consult owner when a matching native call is cancelled", async () => {
    const submitToolResult = vi.fn();
    const { captured, ...fixture } = await createRunRelay(
      { submitToolResult },
      { register: false },
    );
    const relay = relaySessions.get(fixture.session.relaySessionId);
    const forcedConsult = relay?.harness.forcedConsults.prepare("status?", { id: "forced-call" });
    if (!relay || !forcedConsult) {
      throw new Error("missing forced consult fixture");
    }
    relay.harness.forcedConsults.markStarted(forcedConsult);
    await Promise.resolve();
    consultCall(captured.request, "native-call", "native-call", "status?");
    await registerRun(fixture.session, forcedConsult.id, "run-1", "agent:main:main");

    providerEvent(captured.request, "tool.call.cancelled", { itemId: "native-call" });

    expect(fixture.abortController.signal.aborted).toBe(true);
    expect(relay.harness.forcedConsults.isCancelled(forcedConsult)).toBe(true);
    expect(fixture.eventsOf("toolCallCancelled")).toEqual([
      expect.objectContaining({
        relaySessionId: fixture.session.relaySessionId,
        type: "toolCallCancelled",
        callId: forcedConsult.id,
      }),
    ]);
    expect(submitResult(fixture.session, forcedConsult.id, { result: "late" })).toBeUndefined();
    expect(submitToolResult).not.toHaveBeenCalled();
  });

  it("ignores provider replay and cancellation after accepted completion", async () => {
    const submitToolResult = vi.fn();
    const { captured, ...fixture } = await createRunRelay({ submitToolResult });
    await Promise.resolve();
    consultCall(captured.request, "call-1", "call-1", "status?");
    await submitResult(fixture.session, "call-1", { result: "done" });
    const toolEvents = () => [
      ...fixture.eventsOf("toolCall"),
      ...fixture.eventsOf("toolCallCancelled"),
    ];

    expect(toolEvents()).toHaveLength(1);

    consultCall(captured.request, "call-1-replay", "call-1", "status?");
    providerEvent(captured.request, "tool.call.cancelled", { itemId: "call-1" });

    expect(toolEvents()).toHaveLength(1);
    expect(submitToolResult).toHaveBeenCalledTimes(1);
  });

  function findEventPayload(
    events: Array<{ payload: unknown }>,
    selector: string | ((payload: Record<string, unknown>) => boolean),
    fields: Record<string, unknown> = {},
  ) {
    return expectDefined(
      eventPayloads(events, selector).find((payload) =>
        Object.entries(fields).every(([key, value]) => payload[key] === value),
      ),
      "Expected matching relay event",
    );
  }

  function expectChatAbortPayload(mock: ReturnType<typeof vi.fn>, stopReason: string) {
    expect(mock.mock.calls[0]?.slice(0, 2)).toEqual([
      "chat",
      expect.objectContaining({
        runId: "run-1",
        sessionKey: "agent:main:main",
        state: "aborted",
        stopReason,
      }),
    ]);
  }

  function expectNodeAbortPayload(mock: ReturnType<typeof vi.fn>) {
    expect(mock.mock.calls[0]?.slice(0, 3)).toEqual([
      "agent:main:main",
      "chat",
      expect.objectContaining({ runId: "run-1", state: "aborted" }),
    ]);
  }

  it("resets provider continuity without cancelling the replacement provider", async () => {
    const pendingWorking = createDeferred();
    const handleBargeIn = vi.fn();
    const submitToolResult = vi
      .fn<RealtimeVoiceBridge["submitToolResult"]>()
      .mockReturnValueOnce(pendingWorking.promise);
    const bridge = makeRelayTransport({
      supportsToolResultContinuation: true,
      sendUserMessage: vi.fn(),
      handleBargeIn,
      submitToolResult,
    });
    const captured = captureProvider(() => bridge);
    const fixture = await createAbortableRelayRunFixture(captured.provider);
    const relay = relaySessions.get(fixture.session.relaySessionId);
    if (!relay || !captured.request) {
      throw new Error("expected active relay continuity fixture");
    }
    const request = captured.request;
    request.onReady?.();
    relay.harness.talk.startTurn({ turnId: "turn-old" });
    providerEvent(request, "response.created", { responseId: "old-response" });
    providerEvent(request, "response.audio.delta", {
      itemId: "old-item",
      responseId: "old-response",
    });
    request.onAudio(Buffer.from("old audio"));
    toolCall(request, "old-item", "call-1", "custom_tool");
    const working = fixture.submit({ status: "working" }, { willContinue: true });

    resetContinuity(request);
    resetContinuity(request);

    expect(fixture.abortController.signal.aborted).toBe(false);
    expect(relay.activeAgentRuns.size).toBe(0);
    expect(relay.activeAgentToolCalls.size).toBe(0);
    expect(handleBargeIn).not.toHaveBeenCalled();
    expect(bridge.close).not.toHaveBeenCalled();
    expect(submitToolResult).toHaveBeenCalledTimes(1);

    const clears = fixture.eventsOf("clear");
    expect(clears).toHaveLength(1);
    expectRecordFields(clears[0]?.talkEvent, {
      type: "turn.cancelled",
      payload: { reason: "session.continuity.reset" },
      final: true,
    });

    pendingWorking.resolve();
    await working;
    expect(submitToolResult).toHaveBeenCalledTimes(1);

    providerEvent(request, "session.created");
    relay.harness.talk.startTurn({ turnId: "turn-new" });
    providerEvent(request, "response.created", { responseId: "fresh-response" });
    request.onAudio(Buffer.from("fresh audio"));
    const freshAudio = fixture.eventsOf("audio").at(-1);
    expectRecordFields(freshAudio, {
      type: "audio",
      audioBase64: Buffer.from("fresh audio").toString("base64"),
    });
    expect(freshAudio).not.toHaveProperty("itemId");
    expect(freshAudio).toHaveProperty("responseId", "fresh-response");

    toolCall(request, "fresh-item", "call-1", "custom_tool");
    const freshToolCall = fixture.eventsOf("toolCall").at(-1);
    const freshCallId = freshToolCall?.callId;
    expect(typeof freshCallId).toBe("string");
    expect(freshCallId).not.toBe("call-1");
    await fixture.submit({ stale: true });
    expect(submitToolResult).toHaveBeenCalledTimes(1);
    await submitResult(fixture.session, String(freshCallId), { ok: true });
    expect(submitToolResult).toHaveBeenLastCalledWith("call-1", { ok: true }, undefined);

    resetContinuity(request);
    resetContinuity(request);
    expect(fixture.eventsOf("clear")).toHaveLength(2);
  });

  it("bridges media and protocol events with reliable terminal delivery", async () => {
    const bridge = makeRelayTransport({
      supportsToolResultContinuation: true,
      connect: vi.fn(async () => {
        captured.request?.onReady?.();
        captured.request?.onTranscript?.("user", "hel", false, { textMode: "snapshot" });
        providerEvent(captured.request, "response.created", { responseId: "response-1" });
        captured.request?.onAudio(Buffer.from("audio-out"));
        captured.request?.onMark?.("mark-1");
        captured.request?.onTranscript?.("user", "hello", true);
        captured.request?.onTranscript?.("assistant", "hi there", true);
        consultCall(captured.request, "item-1", "call-1", "hello");
      }),
    });
    const captured = captureProvider(() => bridge);
    const { events, context } = createRelayEventRecorder();
    const session = await createRelay({ context, provider: captured.provider });
    await Promise.resolve();
    const event = (type: string) => findEventPayload(events, type);
    expect(session.audio).toEqual({
      inputEncoding: "pcm16",
      inputSampleRateHz: 24000,
      outputEncoding: "pcm16",
      outputSampleRateHz: 24000,
    });
    expect(events.find(({ payload }) => payload === event("ready"))).toMatchObject({
      event: "talk.event",
      connIds: ["conn-1"],
      payload: { relaySessionId: session.relaySessionId },
    });
    expect(event("audio").audioBase64).toBe(Buffer.from("audio-out").toString("base64"));
    expect(event("mark").markName).toBe("mark-1");
    expect(event("mark").talkEvent).toBeUndefined();
    expect(
      eventPayloads(events, "transcript").map((p) => [p.role, p.text, p.final, p.transcriptId]),
    ).toEqual([
      ["user", "hel", false, undefined],
      ["user", "hello", true, "voice:" + session.relaySessionId + ":1"],
      ["assistant", "hi there", true, "voice:" + session.relaySessionId + ":2"],
    ]);
    expect(event("transcript").textMode).toBe("snapshot");
    expect(event("toolCall")).toMatchObject({
      itemId: "item-1",
      callId: "call-1",
      name: "openclaw_agent_consult",
      args: { question: "hello" },
    });
    void transmitAudio(session, Buffer.from("audio-in").toString("base64"), 123);
    void submitResult(session, "call-1", { ok: true });
    acknowledgeTalkRealtimeRelayMark({ ...relayTarget(session), markName: "mark-1" });
    void cancelTurn(session, ensureActiveRelayTurnId(session.relaySessionId), "barge-in");
    const stopped = stopRelay(relayTarget(session));
    expect(bridge.sendAudio).toHaveBeenCalledWith(Buffer.from("audio-in"));
    expect(bridge.setMediaTimestamp).toHaveBeenCalledWith(123);
    expect(bridge.acknowledgeMark).toHaveBeenCalledWith("mark-1");
    expect(findEventPayload(events, "inputAudio", { byteLength: 8 }).talkEvent).toMatchObject({
      type: "input.audio.delta",
      payload: { byteLength: 8 },
    });
    expect(eventPayloads(events, "toolResult", "call-1")).toMatchObject([
      { talkEvent: { type: "tool.progress", payload: { status: "working" } } },
      { talkEvent: { type: "tool.result", final: true, payload: { result: { ok: true } } } },
    ]);
    expect(event("clear")).toMatchObject({
      talkEvent: { type: "turn.cancelled", payload: { reason: "barge-in" }, final: true },
    });
    await stopped;
    expect(event("close")).toMatchObject({
      reason: "completed",
      talkEvent: { type: "session.closed", final: true },
    });
    const lossy = new Set<unknown>([
      event("audio"),
      ...eventPayloads(events, "inputAudio"),
      event("transcript"),
      event("toolResult"),
    ]);
    for (const entry of events) {
      expect(entry.opts).toEqual({ dropIfSlow: lossy.has(entry.payload) });
    }
  });

  it.each([
    ["connect", 401, false, RELAY_AUTH_ERROR],
    ["close-before-ready", 401, false, undefined],
    ["error-before-close", 401, false, RELAY_AUTH_ERROR],
    ["provider-error", 401, false, RELAY_AUTH_ERROR],
    ["provider-error", 401, true, RELAY_GENERIC_ERROR],
    ["provider-error", 429, false, RELAY_RETRY_ERROR],
    ["provider-error", 503, false, RELAY_UNAVAILABLE_ERROR],
  ] as const)(
    "bounds %s issue details (status=%s, opaque=%s)",
    async (failure, status, opaque, message) => {
      const model = opaque ? "gpt-live-test-private" : "gpt-realtime-test-public";
      const privateDetails = ["sensitive-route", "sensitive-session", "sensitive-transcript"];
      const error = Object.assign(new Error(model + privateDetails.join(" ")), { status });
      const captured = captureProvider(() =>
        makeRelayTransport({
          connect: vi.fn(async () => {
            if (failure === "connect") {
              throw error;
            }
          }),
          isConnected: vi.fn(() => failure !== "connect"),
        }),
      );
      const provider: RealtimeVoiceProviderPlugin = {
        ...captured.provider,
        id: "openai",
        label: "OpenAI Realtime",
        ...(opaque
          ? {
              [Symbol.for("openclaw.internal.realtime-voice-provider.v1")]: {
                isBrowserSessionConfigured: () => true,
                projectPublicProjection: ({ config }: { config: Record<string, unknown> }) => {
                  const { model: _model, ...publicConfig } = config;
                  return { config: publicConfig };
                },
              },
            }
          : {}),
      };
      const { events, context } = createRelayEventRecorder();
      const session = await createRelay({ context, provider, providerConfig: { model }, model });
      const retainedSession = relaySessions.get(session.relaySessionId);
      if (failure === "connect") {
        await Promise.resolve();
      } else {
        if (failure !== "close-before-ready") {
          captured.request?.onError?.(error);
        }
        if (failure !== "provider-error") {
          captured.request?.onClose?.("error");
        }
      }
      const payload = findEventPayload(events, "error");
      const issue = {
        code: "realtime_unavailable",
        provider: "openai",
        transport: "gateway-relay",
        phase: "connect",
      };
      expect(payload).toMatchObject({
        ...issue,
        relaySessionId: session.relaySessionId,
        ...(opaque ? {} : { model }),
        ...(message ? { message } : {}),
      });
      if (failure === "connect") {
        expect(payload.talkEvent).toMatchObject({
          type: "session.error",
          final: true,
          payload: { ...issue, model },
        });
        expect(events.find((entry) => entry.payload === payload)?.opts).toEqual({
          dropIfSlow: false,
        });
      }
      if (failure === "close-before-ready") {
        expect(relaySessions.has(session.relaySessionId)).toBe(false);
        await expectDefined(retainedSession?.closing, "relay close").completion;
        expect(findEventPayload(events, "close").reason).toBe("error");
      }
      if (failure === "error-before-close") {
        expect(eventPayloads(events, "error")).toHaveLength(1);
      }
      if (opaque) {
        expect(session).not.toHaveProperty("model");
      } else {
        expect(session.model).toBe(model);
      }
      const projected = JSON.stringify(events);
      for (const value of [...privateDetails, ...(opaque ? [model] : [])]) {
        expect(projected).not.toContain(value);
      }
    },
  );

  it("forces an agent consult when configured and realtime transcript finalizes without a provider tool call", async () => {
    const fixture = await createForcedConsultFixture([], {
      supportsToolResultContinuation: true,
      supportsToolResultSuppression: true,
    });
    const { session, bridgeRequest, events, sendUserMessage, submitToolResult } = fixture;
    expectRecordFields(bridgeRequest, { autoRespondToAudio: false });
    expect(sendUserMessage).not.toHaveBeenCalledWith("Can you check this?");
    const forcedToolCall = findEventPayload(events, "toolCall", { forced: true });
    expect(forcedToolCall.args).toMatchObject({
      question: "Can you check this?",
      responseStyle: "Reply in a concise spoken tone.",
    });
    expect(fixture.bridge.handleBargeIn).toHaveBeenCalledWith({
      audioPlaybackActive: true,
      force: true,
    });

    const callId = String(forcedToolCall.callId);
    void submitResult(session, callId, { status: "working" }, { willContinue: true });
    expect(sendUserMessage).toHaveBeenLastCalledWith(
      "Briefly tell the person that you are checking with OpenClaw. Do not answer the request yet. Wait for the OpenClaw result before giving the actual answer.",
    );

    consultCall(bridgeRequest, "native-item", "native-call", "Can you check this?");
    expect(submitToolResult).toHaveBeenLastCalledWith("native-call", WORKING_RESULT, {
      willContinue: true,
    });

    const forcedAcceptance = createDeferred();
    submitToolResult.mockImplementationOnce(() => forcedAcceptance.promise);
    const forcedSubmission = submitResult(session, callId, {
      result: "Here is the checked answer.",
    });
    expect(sendUserMessage).not.toHaveBeenCalledWith(
      expect.stringContaining("Here is the checked answer."),
    );
    forcedAcceptance.resolve();
    await forcedSubmission;
    expect(submitToolResult).toHaveBeenLastCalledWith("native-call", DELIVERED_RESULT, {
      suppressResponse: true,
    });
    expect(sendUserMessage).toHaveBeenLastCalledWith(
      expect.stringContaining("Here is the checked answer."),
    );
    expect(submitToolResult.mock.invocationCallOrder.at(-1)).toBeLessThan(
      sendUserMessage.mock.invocationCallOrder.at(-1) ?? 0,
    );
    expect(eventPayloads(events, "toolCall", "native-call")).toHaveLength(0);

    consultCall(
      bridgeRequest,
      "native-other-item",
      "native-other-call",
      "Can you check something else?",
    );
    expect(submitToolResult).toHaveBeenLastCalledWith("native-other-call", WORKING_RESULT, {
      willContinue: true,
    });
    expect(findEventPayload(events, "toolCall", { callId: "native-other-call" }).args).toEqual({
      question: "Can you check something else?",
    });
    void stopRelay({ relaySessionId: session.relaySessionId, connId: "conn-1" });
  });

  it.each([
    { label: "without native calls", nativeCallIds: [] },
    { label: "with a matching native call", nativeCallIds: ["native-call"] },
  ])("honors response suppression for forced consults $label", async ({ nativeCallIds }) => {
    const fixture = await createForcedConsultFixture(nativeCallIds, {
      supportsToolResultSuppression: true,
    });
    await fixture.submit({ status: "working" }, { willContinue: true, suppressResponse: true });
    const result = { result: "This answer was delivered elsewhere." };
    await fixture.submit(result, { suppressResponse: true });

    expect(fixture.sendUserMessage).not.toHaveBeenCalled();
    expect(fixture.submitToolResult).toHaveBeenCalledTimes(nativeCallIds.length);
    if (nativeCallIds.length > 0) {
      expect(fixture.submitToolResult).toHaveBeenCalledWith(
        "native-call",
        expect.objectContaining({ status: "already_delivered" }),
        { suppressResponse: true },
      );
    }
    expect(
      findEventPayload(
        fixture.events,
        (payload) =>
          payload.type === "toolResult" &&
          (payload.talkEvent as { final?: boolean } | undefined)?.final === true,
      ),
    ).toMatchObject({
      callId: fixture.callId,
      talkEvent: { type: "tool.result", payload: { result, forced: true }, final: true },
    });
  });

  async function playResponse(
    session: { relaySessionId: string },
    request: RealtimeVoiceBridgeCreateRequest | undefined,
  ) {
    const context = relaySessions.get(session.relaySessionId)?.context;
    if (context) {
      const { broadcastToConnIds } = context;
      context.broadcastToConnIds = (...args) => {
        broadcastToConnIds(...args);
        for (const { markName } of eventPayloads([{ payload: args[1] }], "mark")) {
          const played = { markName: String(markName), discarded: false };
          queueMicrotask(() =>
            acknowledgeTalkRealtimeRelayMark({ ...relayTarget(session), ...played }),
          );
        }
      };
    }
    request?.onAudio(Buffer.alloc(48));
    request?.onResponseDone?.({ status: "completed" });
    await (vi.isFakeTimers()
      ? vi.advanceTimersByTimeAsync(5)
      : new Promise((resolve) => {
          setTimeout(resolve, 5);
        }));
  }

  async function speakSteeredReply(
    session: { relaySessionId: string },
    request: RealtimeVoiceBridgeCreateRequest | undefined,
    text: string,
    activeRunId = "run-active",
  ) {
    consultCall(request, "item-steered", "steered-call", "And the photos?");
    request?.onResponseDone?.({ status: "completed" });
    await registerRun(session, "steered-call", "run-steered");
    const accepted = await submitSteeredReply(text, activeRunId);
    await playResponse(session, request);
    return accepted;
  }

  const steeredCalls = (connId = "conn-1") => listTalkRealtimeRelayRunCalls(connId, "run-steered");

  async function submitSteeredReply(
    text: string,
    activeRunId: string,
    signal = new AbortController().signal,
    calls = steeredCalls(),
    turn = reserveTalkRealtimeRelaySpeech(calls, activeRunId),
  ) {
    try {
      return await submitTalkRealtimeRelayRunResult({
        calls,
        signal,
        turn,
        result: { result: text },
        spoken: { activeRunId, text },
      });
    } finally {
      turn.release();
    }
  }

  it("settles a fully repeated forced final without another speech request", async () => {
    const fixture = await createForcedConsultFixture([], {
      supportsToolResultContinuation: true,
      supportsToolResultSuppression: true,
    });
    await registerRun(fixture.session, fixture.callId, "run-active");
    await speakSteeredReply(fixture.session, fixture.bridgeRequest, "Photos are added.");
    fixture.sendUserMessage.mockClear();

    await fixture.submit({ result: "Photos are added." });

    expect(fixture.sendUserMessage).not.toHaveBeenCalled();
    expect(
      findEventPayload(
        fixture.events,
        (payload) =>
          payload.type === "toolResult" &&
          payload.callId === fixture.callId &&
          (payload.talkEvent as { final?: boolean } | undefined)?.final === true,
      ),
    ).toMatchObject({ talkEvent: { payload: { result: DELIVERED_RESULT, forced: true } } });
  });

  const unsuppressedFinals = [
    {
      label: "fully spoken",
      final: "Photos are added.",
      expected: [DELIVERED_RESULT, { preferSilent: true }],
    },
    {
      label: "partly spoken",
      final: "Photos are added.\n\nStorage is fine.",
      expected: [{ result: "Storage is fine." }, undefined],
    },
    {
      label: "corrected in spacing",
      final: "Photos are  added.",
      expected: [{ result: "Photos are  added." }, undefined],
    },
    {
      label: "ordinary",
      final: "Storage is fine.",
      expected: [{ result: "Storage is fine." }, undefined],
    },
  ];

  it.each(unsuppressedFinals)(
    "prefers silence only for a fully spoken native final: $label",
    async ({ final, expected }) => {
      const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
      const { captured, session } = await createRunRelay({
        supportsToolResultSuppression: false,
        submitToolResult,
      });
      consultCall(captured.request, "call-1", "call-1", "Check the storage");
      await speakSteeredReply(session, captured.request, "Photos are added.", "run-1");

      await submitResult(session, "call-1", { result: final });

      expect(submitToolResult).toHaveBeenLastCalledWith("call-1", ...expected);
    },
  );

  it.each(unsuppressedFinals)(
    "prefers silence for native calls joined to a forced consult only when fully spoken: $label",
    async ({ final, expected }) => {
      const fixture = await createForcedConsultFixture(["native-call"]);
      await registerRun(fixture.session, fixture.callId, "run-active");
      await speakSteeredReply(fixture.session, fixture.bridgeRequest, "Photos are added.");
      fixture.sendUserMessage.mockClear();
      const acceptance = createDeferred();
      fixture.submitToolResult.mockReturnValueOnce(acceptance.promise);

      const submission = fixture.submit({ result: final });
      expect(fixture.submitToolResult).toHaveBeenLastCalledWith("native-call", ...expected);
      consultCall(fixture.bridgeRequest, "item-late", "late-call", "Can you check this?");
      acceptance.resolve();
      await submission;

      expect(fixture.submitToolResult).toHaveBeenLastCalledWith("late-call", ...expected);
      expect(fixture.sendUserMessage).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: "fully repeated",
      final: "Photos are added.",
      expected: [DELIVERED_RESULT, { suppressResponse: true }],
    },
    {
      label: "partly repeated with a code block",
      final: "Photos are added.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```",
      expected: [{ result: "```ts\nconst a = 1;\n\nconst b = 2;\n```" }, undefined],
    },
  ])("removes a spoken steered reply from a $label native final", async ({ final, expected }) => {
    const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
    const { captured, session } = await createRunRelay({
      supportsToolResultSuppression: true,
      submitToolResult,
    });
    consultCall(captured.request, "call-1", "call-1", "Check the storage");
    await speakSteeredReply(session, captured.request, "Photos are added.", "run-1");

    await submitResult(session, "call-1", { result: final });

    expect(submitToolResult).toHaveBeenLastCalledWith("call-1", ...expected);
  });

  it.each([
    { label: "native", forced: false, joined: false },
    { label: "forced", forced: true, joined: false },
    { label: "forced with a joined native call", forced: true, joined: true },
  ])(
    "submits a run result once for a $label consult before and after acceptance",
    async ({ forced, joined }) => {
      const acceptance = createDeferred();
      const fixture = await createForcedConsultFixture(joined ? ["native-call"] : [], {
        supportsToolResultSuppression: true,
        ...(forced && !joined ? {} : { firstSubmission: acceptance.promise }),
      });
      const callId = forced ? fixture.callId : "other-call";
      if (!forced) {
        consultCall(fixture.bridgeRequest, "other-item", callId, "And the photos?");
      }
      await registerRun(fixture.session, callId, "run-steered");
      expect(steeredCalls()).toHaveLength(1);
      expect(steeredCalls("conn-2")).toEqual([]);

      void submitSteeredReply("Photos are added.", "run-active");
      const pending = submitResult(fixture.session, callId, { result: "" });
      acceptance.resolve();
      await pending;
      await submitResult(fixture.session, callId, { result: "" });

      expect(fixture.submitToolResult.mock.calls).toEqual(
        forced
          ? joined
            ? [["native-call", DELIVERED_RESULT, { suppressResponse: true }]]
            : []
          : [[callId, { result: "Photos are added." }, undefined]],
      );
      expect(fixture.sendUserMessage.mock.calls).toEqual(
        forced ? [[expect.stringContaining("Photos are added.")]] : [],
      );
      expect(steeredCalls()).toEqual([]);
    },
  );

  it.each([
    { label: "forced at the speech limit", forced: true, length: 1_800, removed: true },
    { label: "forced over the speech limit", forced: true, length: 1_801, removed: false },
    { label: "native over the speech limit", forced: false, length: 1_801, removed: true },
  ])(
    "counts a steered reply as spoken only in full: $label",
    async ({ forced, length, removed }) => {
      const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
      const { captured, session } = await createRunRelay({ submitToolResult });
      const relay = expectDefined(relaySessions.get(session.relaySessionId), "relay fixture");
      consultCall(captured.request, "call-1", "call-1", "Check the storage");
      if (forced) {
        relay.harness.forcedConsults.markStarted(
          expectDefined(
            relay.harness.forcedConsults.prepare("And the photos?", { id: "steered" }),
            "forced consult",
          ),
        );
      } else {
        consultCall(captured.request, "steered-item", "steered", "And the photos?");
      }
      captured.request?.onResponseDone?.({ status: "completed" });
      await registerRun(session, "steered", "run-steered");
      const reply = "a".repeat(length);
      await submitSteeredReply(reply, "run-1");
      await playResponse(session, captured.request);

      await submitResult(session, "call-1", { result: `${reply}\n\nStorage is fine.` });
      await nextEventLoopTurn();

      expect(submitToolResult).toHaveBeenLastCalledWith(
        "call-1",
        { result: removed ? "Storage is fine." : `${reply}\n\nStorage is fine.` },
        undefined,
      );
    },
  );

  async function createSteeredPlaybackFixture(
    withdrawToolResult = vi.fn((_callId: string) => false),
    options: { confirmsSpeech?: boolean; confirmsResults?: boolean } = {},
  ) {
    vi.useFakeTimers();
    const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
    const submitUserMessage = vi.fn(async (_text: string) => {});
    const sendUserMessage = vi.fn();
    const acknowledgeMark = vi.fn();
    let connected = true;
    const { session, captured, events } = await createEventRelay(
      makeRelayTransport({
        announcesResponseStart: false,
        isConnected: () => connected,
        ...(options.confirmsResults ? { heldToolResultDelivery: async () => {} } : {}),
        submitToolResult,
        sendUserMessage,
        ...(options.confirmsSpeech === false ? {} : { submitUserMessage }),
        acknowledgeMark,
        withdrawToolResult,
      }),
    );
    ensureActiveRelayTurnId(session.relaySessionId);
    consultCall(captured.request, "call-1", "call-1", "Check the storage");
    consultCall(captured.request, "item-steered", "steered-call", "And the photos?");
    captured.request?.onResponseDone?.({ status: "completed" });
    await registerRun(session, "call-1", "run-1");
    await registerRun(session, "steered-call", "run-steered");
    const endResponse = async (status: "completed" | "failed" | "incomplete" = "completed") => {
      captured.request?.onResponseDone?.(
        status === "completed" ? { status } : { status, message: `response ${status}` },
      );
      await vi.advanceTimersByTimeAsync(0);
    };
    let playedAt = 0;
    const speak = () => {
      playedAt = Math.max(playedAt, Date.now()) + 1_000;
      captured.request?.onAudio(Buffer.alloc(48_000));
    };
    const acknowledged = new Set<string>();
    const acknowledge = (
      markName: string,
      receipt: { discarded?: boolean } = { discarded: false },
    ) => {
      acknowledged.add(markName);
      acknowledgeTalkRealtimeRelayMark({ ...relayTarget(session), markName, ...receipt });
    };
    const finishPlayback = () => vi.advanceTimersByTimeAsync(Math.max(0, playedAt - Date.now()));
    const acknowledgeAll = async () => {
      await finishPlayback();
      const marks = eventPayloads(events, "mark").map(({ markName }) => String(markName));
      for (const markName of marks.filter((name) => !acknowledged.has(name))) {
        acknowledge(markName);
      }
      await vi.advanceTimersByTimeAsync(0);
    };
    return {
      session,
      request: captured.request,
      events,
      submitToolResult,
      submitUserMessage,
      sendUserMessage,
      acknowledgeMark,
      setConnected: (value: boolean) => {
        connected = value;
      },
      endResponse,
      speak,
      acknowledge,
      finishPlayback,
      acknowledgeAll,
      playResponse: async () => {
        speak();
        await endResponse();
        await acknowledgeAll();
      },
      playbackMark: () => String(findEventPayload(events, "mark").markName),
    };
  }

  it("holds a steered reply until its client played the queued audio", async () => {
    const fixture = await createSteeredPlaybackFixture();
    for (let second = 0; second < 10; second += 1) {
      fixture.speak();
    }
    await fixture.endResponse();
    const submission = submitSteeredReply("Photos are added.", "run-1");
    const submitFinal = () =>
      submitResult(fixture.session, "call-1", {
        result: "Photos are added.\n\nStorage is fine.",
      });
    expect(submitFinal()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(submitFinal()).toBeUndefined();
    fixture.acknowledge("provider-mark");
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.submitToolResult).not.toHaveBeenCalled();

    fixture.acknowledge(fixture.playbackMark());
    await expect(submission).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(submitFinal()).toBeUndefined();
    expect(fixture.submitToolResult).toHaveBeenCalledOnce();
    await fixture.playResponse();

    expect(fixture.submitToolResult.mock.calls).toEqual([
      ["steered-call", { result: "Photos are added." }, undefined],
      ["call-1", { result: "Storage is fine." }, undefined],
    ]);
    expect(fixture.acknowledgeMark.mock.calls).toEqual([["provider-mark"]]);
  });

  const LOOKUP_ANSWER = "The network is called Blue Pelican.";
  const speakLaterText = (
    text: string,
    signal = new AbortController().signal,
    replyFirst = true,
  ) => {
    if (replyFirst) {
      void submitSteeredReply("I'll look that up.", "run-1", signal);
    }
    return speakTalkRealtimeRelayLaterText({
      calls: laterCalls,
      text,
      signal,
      activeRunId: "run-1",
    });
  };
  let laterCalls: ReturnType<typeof steeredCalls> = [];

  it("speaks later text after the reply and leaves both out of the final", async () => {
    const fixture = await createSteeredPlaybackFixture();
    laterCalls = steeredCalls();
    fixture.speak();
    await fixture.endResponse();
    const later = speakLaterText(LOOKUP_ANSWER);
    void submitResult(fixture.session, "call-1", {
      result: `I'll look that up.\n\n${LOOKUP_ANSWER}\n\nStorage is fine.`,
    });
    fixture.submitToolResult.mockImplementationOnce(fixture.speak);
    await fixture.acknowledgeAll();
    expect(fixture.submitToolResult).toHaveBeenCalledOnce();
    expect(fixture.submitUserMessage).not.toHaveBeenCalled();

    await fixture.endResponse();
    expect(fixture.submitUserMessage).not.toHaveBeenCalled();
    await fixture.acknowledgeAll();
    await later;
    await fixture.playResponse();

    expect(fixture.submitUserMessage.mock.calls).toEqual([
      [expect.stringContaining(LOOKUP_ANSWER), { signal: expect.any(AbortSignal) }],
    ]);
    expect(fixture.submitToolResult.mock.calls).toEqual([
      ["steered-call", { result: "I'll look that up." }, undefined],
      ["call-1", { result: "Storage is fine." }, undefined],
    ]);
  });

  it.each([
    { label: "the provider refused", text: LOOKUP_ANSWER, refused: true },
    { label: "was cut at the speech limit", text: "a".repeat(1_801), refused: false },
  ])("keeps later text that $label in the final", async ({ text, refused }) => {
    const fixture = await createSteeredPlaybackFixture();
    laterCalls = steeredCalls();
    if (refused) {
      fixture.submitUserMessage.mockRejectedValueOnce(new Error("offline"));
    }
    const later = speakLaterText(text);
    await vi.advanceTimersByTimeAsync(0);
    await fixture.endResponse();
    await later;
    await fixture.endResponse();
    await submitResult(fixture.session, "call-1", { result: `${text}\n\nStorage is fine.` });

    expect(fixture.submitUserMessage).toHaveBeenCalledOnce();
    expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
      "call-1",
      { result: `${text}\n\nStorage is fine.` },
      undefined,
    );
    expect(eventPayloads(fixture.events, "error")).toHaveLength(refused ? 1 : 0);
  });

  it("speaks waiting later texts together once the response before them ended", async () => {
    const fixture = await createSteeredPlaybackFixture();
    laterCalls = steeredCalls();
    const { signal } = new AbortController();
    void speakLaterText("First.", signal);
    const second = speakLaterText("Second.", signal, false);
    const texts = () => fixture.submitUserMessage.mock.calls.map(([text]) => text);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.submitToolResult).toHaveBeenCalledOnce();
    expect(texts()).toEqual([]);
    await fixture.playResponse();
    await second;
    expect(texts()).toEqual([expect.stringContaining("First.\n\nSecond.")]);
    const third = speakLaterText("Third.", signal, false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(texts()).toHaveLength(1);
    await fixture.playResponse();
    await third;
    expect(texts()).toEqual([
      expect.stringContaining("First.\n\nSecond."),
      expect.stringContaining("Third."),
    ]);

    await fixture.playResponse();
    await submitResult(fixture.session, "call-1", {
      result: "First.\n\nSecond.\n\nThird.\n\nStorage is fine.",
    });
    expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
      "call-1",
      { result: "Storage is fine." },
      undefined,
    );
  });

  it("drops the oldest waiting later texts above the speech limit but not from the final", async () => {
    const fixture = await createSteeredPlaybackFixture();
    laterCalls = steeredCalls();
    const relay = expectDefined(relaySessions.get(fixture.session.relaySessionId), "relay");
    const warn = vi.spyOn(relay.context.logGateway, "warn");
    const { signal } = new AbortController();
    const steps = Array.from({ length: 50 }, (_, index) => `Step ${index}: `.padEnd(400, "x"));
    const spoken = steps.map((step, index) => speakLaterText(step, signal, index === 0));
    await vi.advanceTimersByTimeAsync(0);
    await fixture.playResponse();
    await Promise.all(spoken);
    await fixture.playResponse();
    await submitResult(fixture.session, "call-1", {
      result: [...steps, "Storage is fine."].join("\n\n"),
    });

    expect(fixture.submitUserMessage.mock.calls).toEqual([
      [expect.stringContaining(steps.slice(-4).join("\n\n")), { signal: expect.any(AbortSignal) }],
    ]);
    expect(fixture.submitUserMessage.mock.calls[0]?.[0]).not.toContain("Step 45:");
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("left 46 waiting"));
    expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
      "call-1",
      { result: [...steps.slice(0, -4), "Storage is fine."].join("\n\n") },
      undefined,
    );
  });

  it("keeps the order if a reply waits between two later texts", async () => {
    const fixture = await createSteeredPlaybackFixture();
    laterCalls = steeredCalls();
    consultCall(fixture.request, "item-reply", "reply-call", "And the backup?");
    await registerRun(fixture.session, "reply-call", "run-reply");
    await fixture.endResponse();
    const { signal } = new AbortController();
    const sent: string[] = [];
    fixture.submitUserMessage.mockImplementation(async (text) => void sent.push(text));
    fixture.submitToolResult.mockImplementation((callId) => void sent.push(callId));
    fixture.speak();
    void speakLaterText("First.", signal);
    void submitSteeredReply(
      "The backup is fine.",
      "run-1",
      signal,
      listTalkRealtimeRelayRunCalls("conn-1", "run-reply"),
    );
    const last = speakLaterText("Second.", signal, false);
    await vi.advanceTimersByTimeAsync(0);
    for (let response = 0; response < 4; response += 1) {
      await fixture.playResponse();
    }
    await last;

    expect(sent).toEqual([
      "steered-call",
      expect.stringContaining("First."),
      "reply-call",
      expect.stringContaining("Second."),
    ]);
  });

  it("goes on with later text if the provider never ends its response", async () => {
    const fixture = await createSteeredPlaybackFixture();
    laterCalls = steeredCalls();
    const later = speakLaterText(LOOKUP_ANSWER);
    await vi.advanceTimersByTimeAsync(0);
    fixture.speak();
    await vi.advanceTimersByTimeAsync(10_900);
    expect(fixture.submitUserMessage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);
    await later;
    expect(fixture.submitUserMessage).toHaveBeenCalledOnce();
  });

  it.each([{ forced: true }, { forced: false }])(
    "accepts a final at once and sends it after the answer to the later text (forced: $forced)",
    async ({ forced }) => {
      const fixture = await createSteeredPlaybackFixture();
      laterCalls = steeredCalls();
      const callId = forced ? "forced-call" : "call-1";
      if (forced) {
        const relay = expectDefined(relaySessions.get(fixture.session.relaySessionId), "relay");
        relay.harness.forcedConsults.markStarted(
          expectDefined(
            relay.harness.forcedConsults.prepare("Check the storage", { id: callId }),
            "forced consult",
          ),
        );
        await registerRun(fixture.session, callId, "run-1");
      }
      const later = speakLaterText(LOOKUP_ANSWER);
      await vi.advanceTimersByTimeAsync(0);
      await fixture.endResponse();
      await later;
      await vi.advanceTimersByTimeAsync(0);

      expect(
        submitResult(fixture.session, callId, { result: `${LOOKUP_ANSWER}\n\nStorage is fine.` }),
      ).toBeUndefined();
      const sent = () =>
        [
          ...fixture.submitUserMessage.mock.calls.map(([text]) => text),
          ...fixture.submitToolResult.mock.calls.map(([, result]) => JSON.stringify(result)),
        ].filter((text) => text.includes("Storage is fine."));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent()).toEqual([]);
      await fixture.playResponse();

      expect(sent()).toHaveLength(1);
      expect(sent()[0]).not.toContain(LOOKUP_ANSWER);
    },
  );

  it.each([
    { label: "speaks it while connected", activeRunId: "run-1", played: true, sent: 1 },
    { label: "keeps it in the final if it stays silent", activeRunId: "run-1", sent: 1 },
    { label: "leaves it to the final", activeRunId: "run-1", connected: false, sent: 0 },
    { label: "sends it if no final repeats it", connected: false, sent: 1 },
  ])("$label when the provider cannot confirm later text", async (options) => {
    const { activeRunId, connected = true, played = false, sent } = options;
    const fixture = await createSteeredPlaybackFixture(undefined, { confirmsSpeech: false });
    laterCalls = steeredCalls();
    const { signal } = new AbortController();
    void submitSteeredReply("I'll look that up.", "run-1", signal);
    const later = speakTalkRealtimeRelayLaterText({
      calls: laterCalls,
      text: LOOKUP_ANSWER,
      signal,
      activeRunId,
    });
    await vi.advanceTimersByTimeAsync(0);
    fixture.setConnected(connected);
    await fixture.endResponse();
    await later;
    await (played ? fixture.playResponse() : fixture.endResponse());
    await submitResult(fixture.session, "call-1", {
      result: `${LOOKUP_ANSWER}\n\nStorage is fine.`,
    });

    expect(fixture.sendUserMessage).toHaveBeenCalledTimes(sent);
    expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
      "call-1",
      { result: played ? "Storage is fine." : `${LOOKUP_ANSWER}\n\nStorage is fine.` },
      undefined,
    );
  });

  it("keeps a reply in a final that the same response waits for", async () => {
    const fixture = await createSteeredPlaybackFixture();
    consultCall(fixture.request, "item-next", "next-call", "Check the storage again");
    consultCall(fixture.request, "item-reply", "reply-call", "And the photos?");
    await registerRun(fixture.session, "next-call", "run-next");
    await registerRun(fixture.session, "reply-call", "run-reply");
    await submitSteeredReply(
      "Photos are added.",
      "run-next",
      undefined,
      listTalkRealtimeRelayRunCalls("conn-1", "run-reply"),
    );
    const final = { result: "Photos are added.\n\nStorage is fine." };
    await submitResult(fixture.session, "next-call", final);
    await vi.advanceTimersByTimeAsync(0);

    expect(fixture.submitToolResult.mock.calls).toEqual([
      ["reply-call", { result: "Photos are added." }, undefined],
      ["next-call", final, undefined],
    ]);
  });

  it("keeps a reply in the final if its response was cut off before the next one", async () => {
    const fixture = await createSteeredPlaybackFixture();
    fixture.speak();
    consultCall(fixture.request, "item-reply", "reply-call", "And the backup?");
    await registerRun(fixture.session, "reply-call", "run-reply");
    const queued = submitSteeredReply("Photos are added.", "run-1");
    await fixture.acknowledgeAll();
    await queued;
    await submitSteeredReply(
      "The backup is fine.",
      "run-1",
      undefined,
      listTalkRealtimeRelayRunCalls("conn-1", "run-reply"),
    );
    fixture.speak();
    fixture.request?.onClearAudio("barge-in");
    await fixture.endResponse();
    await fixture.playResponse();
    await submitResult(fixture.session, "call-1", {
      result: "Photos are added.\n\nThe backup is fine.\n\nStorage is fine.",
    });

    expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
      "call-1",
      { result: "The backup is fine.\n\nStorage is fine." },
      undefined,
    );
  });

  it("plays the later text before the final goes out", async () => {
    const fixture = await createSteeredPlaybackFixture();
    laterCalls = steeredCalls();
    const later = speakLaterText(LOOKUP_ANSWER);
    await vi.advanceTimersByTimeAsync(0);
    await fixture.endResponse();
    await later;
    fixture.speak();
    await fixture.endResponse();

    expect(submitResult(fixture.session, "call-1", { result: "Storage is fine." })).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.submitToolResult).toHaveBeenCalledOnce();

    fixture.acknowledge(String(eventPayloads(fixture.events, "mark").at(-1)?.markName));
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
      "call-1",
      { result: "Storage is fine." },
      undefined,
    );
  });

  it.each([{ steered: false }, { steered: true }])(
    "gives a response the result it waits for before it ended (steered: $steered)",
    async ({ steered }) => {
      const fixture = await createSteeredPlaybackFixture();
      laterCalls = steeredCalls();
      await submitSteeredReply("I'll look that up.", "run-1");
      consultCall(fixture.request, "item-next", "next-call", "And the backup?");
      await registerRun(fixture.session, "next-call", steered ? "run-steered" : "run-next");
      if (steered) {
        laterCalls = steeredCalls();
        void submitTalkRealtimeRelayRunResult({
          calls: laterCalls,
          result: { result: "The backup is fine." },
          signal: new AbortController().signal,
          spoken: { activeRunId: "run-1", text: "The backup is fine." },
        });
      } else {
        void submitResult(fixture.session, "next-call", { result: "The backup is fine." });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
        "next-call",
        { result: "The backup is fine." },
        undefined,
      );

      void submitResult(fixture.session, "call-1", { result: "Storage is fine." });
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.submitToolResult).toHaveBeenCalledTimes(2);
      await fixture.endResponse();
      expect(fixture.submitToolResult).toHaveBeenCalledTimes(3);
    },
  );

  it.each([{ confirmsResults: false }, { confirmsResults: true }])(
    "leaves out a reply that waited for a reconnect in the final (confirmed: $confirmsResults)",
    async ({ confirmsResults }) => {
      const fixture = await createSteeredPlaybackFixture(undefined, { confirmsResults });
      fixture.setConnected(false);
      const submission = submitSteeredReply("Photos are added.", "run-1");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fixture.submitToolResult).toHaveBeenCalledTimes(confirmsResults ? 1 : 0);
      fixture.setConnected(true);
      await vi.advanceTimersByTimeAsync(250);
      await expect(submission).resolves.toBe(true);
      await fixture.playResponse();
      await submitResult(fixture.session, "call-1", {
        result: "Photos are added.\n\nStorage is fine.",
      });

      expect(fixture.submitToolResult.mock.calls).toEqual([
        ["steered-call", { result: "Photos are added." }, undefined],
        ["call-1", { result: "Storage is fine." }, undefined],
      ]);
    },
  );

  it.each([
    { label: "fails", end: "failure", expected: false },
    { label: "loses the call", end: "reset", expected: false },
    { label: "outlasts a stop", end: "stop", expected: true },
    { label: "outlasts the client's own result", end: "client", expected: true },
  ])("does not hand over a reply if an unconfirmed reconnect $label", async ({ end, expected }) => {
    const fixture = await createSteeredPlaybackFixture();
    const controller = new AbortController();
    fixture.setConnected(false);
    const submission = submitSteeredReply("Photos are added.", "run-1", controller.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    if (end === "failure") {
      fixture.request?.onClose?.("error");
    } else if (end === "reset") {
      resetContinuity(fixture.request);
    } else if (end === "stop") {
      controller.abort();
    } else {
      await submitResult(fixture.session, "steered-call", { result: "" });
    }
    await vi.advanceTimersByTimeAsync(250);

    await expect(submission).resolves.toBe(expected);
    expect(fixture.submitToolResult).not.toHaveBeenCalledWith(
      "steered-call",
      { result: "Photos are added." },
      undefined,
    );
  });

  it.each([
    { label: "keeps an interrupted reply", interrupted: "reply", final: "all" },
    { label: "keeps an interrupted later text", interrupted: "later", final: "later" },
    { label: "leaves out what was played", interrupted: "afterwards", final: "rest" },
    { label: "leaves out a reply that cut off another", interrupted: "before", final: "rest" },
  ])("$label in the final", async ({ interrupted, final }) => {
    const fixture = await createSteeredPlaybackFixture();
    laterCalls = steeredCalls();
    const reply = "I'll look that up.";
    const { acknowledgeAll } = fixture;
    if (interrupted === "before") {
      fixture.speak();
    }
    const submission = submitSteeredReply(reply, "run-1");
    await acknowledgeAll();
    await submission;
    if (interrupted === "before") {
      fixture.request?.onClearAudio("barge-in");
      await fixture.endResponse();
    }
    fixture.speak();
    if (interrupted === "reply") {
      fixture.request?.onClearAudio("barge-in");
    }
    await fixture.endResponse();
    if (interrupted !== "reply") {
      await acknowledgeAll();
      const later = speakLaterText(LOOKUP_ANSWER, undefined, false);
      await vi.advanceTimersByTimeAsync(0);
      await later;
      fixture.speak();
      await fixture.endResponse();
      if (interrupted === "later") {
        fixture.request?.onClearAudio("barge-in");
      } else {
        await acknowledgeAll();
      }
    }
    fixture.speak();
    fixture.request?.onClearAudio("barge-in");
    await submitResult(fixture.session, "call-1", {
      result: `${reply}\n\n${LOOKUP_ANSWER}\n\nStorage is fine.`,
    });

    const kept = { all: [reply, LOOKUP_ANSWER], later: [LOOKUP_ANSWER], rest: [] }[final] ?? [];
    expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
      "call-1",
      { result: [...kept, "Storage is fine."].join("\n\n") },
      undefined,
    );
  });

  it.each([
    { label: "a silent reply", silent: "reply", limit: false },
    { label: "a silent later text", silent: "later", limit: false },
    { label: "a silent reply whose response never ends", silent: "reply", limit: true },
    { label: "a reply that only a cut off response spoke before", silent: "after", limit: false },
  ])("keeps $label in the final", async ({ silent, limit }) => {
    const fixture = await createSteeredPlaybackFixture();
    laterCalls = steeredCalls();
    const reply = "I'll look that up.";
    if (silent === "after") {
      fixture.speak();
    }
    const submission = submitSteeredReply(reply, "run-1");
    await fixture.acknowledgeAll();
    await submission;
    if (silent === "after") {
      fixture.speak();
      fixture.request?.onClearAudio("barge-in");
      await fixture.endResponse();
    }
    if (limit) {
      void submitResult(fixture.session, "call-1", { result: `${reply}\n\nStorage is fine.` });
      await vi.advanceTimersByTimeAsync(10_100);
    } else if (silent === "later") {
      await fixture.playResponse();
      await speakLaterText(LOOKUP_ANSWER, undefined, false);
    }
    await fixture.endResponse();
    const kept = silent === "later" ? LOOKUP_ANSWER : reply;
    await submitResult(fixture.session, "call-1", { result: `${kept}\n\nStorage is fine.` });

    expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
      "call-1",
      { result: `${kept}\n\nStorage is fine.` },
      undefined,
    );
  });

  it.each([
    { label: "failed", status: "failed", played: true },
    { label: "stayed incomplete", status: "incomplete", played: true },
    { label: "was never confirmed as played", status: "completed", played: false },
  ] as const)(
    "keeps later text in the final if its response $label",
    async ({ status, played }) => {
      const fixture = await createSteeredPlaybackFixture(undefined, { confirmsSpeech: false });
      laterCalls = steeredCalls();
      const later = speakLaterText(LOOKUP_ANSWER);
      await vi.advanceTimersByTimeAsync(0);
      await fixture.playResponse();
      await later;
      fixture.speak();
      await fixture.endResponse(status);
      void submitResult(fixture.session, "call-1", {
        result: `I'll look that up.\n\n${LOOKUP_ANSWER}\n\nStorage is fine.`,
      });
      await (played ? fixture.acknowledgeAll() : vi.advanceTimersByTimeAsync(12_000));

      expect(fixture.sendUserMessage).toHaveBeenCalledOnce();
      expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
        "call-1",
        { result: `${LOOKUP_ANSWER}\n\nStorage is fine.` },
        undefined,
      );
    },
  );

  it.each([
    { label: "dropped its audio", receipt: { discarded: true } },
    { label: "dropped audio before a provider mark", provider: true, receipt: { discarded: true } },
    { label: "confirmed audio it then had to clear", receipt: { discarded: false }, cleared: true },
    { label: "does not say whether it played it", receipt: {} },
    { label: "played it", receipt: { discarded: false }, played: true },
  ])(
    "leaves later text out of the final only once played (client $label)",
    async ({ receipt, provider = false, cleared = false, played = false }) => {
      const fixture = await createSteeredPlaybackFixture(undefined, { confirmsSpeech: false });
      laterCalls = steeredCalls();
      const later = speakLaterText(LOOKUP_ANSWER);
      await vi.advanceTimersByTimeAsync(0);
      await fixture.playResponse();
      await later;
      fixture.speak();
      if (provider) {
        fixture.acknowledge("provider-mark", receipt);
      }
      await fixture.endResponse();
      void submitResult(fixture.session, "call-1", {
        result: `I'll look that up.\n\n${LOOKUP_ANSWER}\n\nStorage is fine.`,
      });
      if (!provider) {
        fixture.acknowledge(
          String(eventPayloads(fixture.events, "mark").at(-1)?.markName),
          receipt,
        );
      }
      if (!receipt.discarded) {
        await vi.advanceTimersByTimeAsync(500);
        expect(fixture.submitToolResult).toHaveBeenCalledOnce();
      }
      if (cleared) {
        fixture.request?.onClearAudio("barge-in");
      }
      await fixture.acknowledgeAll();

      expect(fixture.submitToolResult).toHaveBeenLastCalledWith(
        "call-1",
        {
          result: played ? "Storage is fine." : `${LOOKUP_ANSWER}\n\nStorage is fine.`,
        },
        undefined,
      );
    },
  );

  it("sends a final that the open response waits for ahead of queued speech, once", async () => {
    const fixture = await createSteeredPlaybackFixture();
    consultCall(fixture.request, "item-next", "next-call", "Check the storage again");
    await registerRun(fixture.session, "next-call", "run-next");
    const { signal } = new AbortController();
    const calls = steeredCalls();
    fixture.speak();
    void submitSteeredReply("Photos are added.", "run-next", signal, calls);
    void speakTalkRealtimeRelayLaterText({
      calls,
      text: LOOKUP_ANSWER,
      signal,
      activeRunId: "run-next",
    });
    const final = { result: `Photos are added.\n\n${LOOKUP_ANSWER}\n\nStorage is fine.` };
    void submitResult(fixture.session, "next-call", final);
    await vi.advanceTimersByTimeAsync(0);
    await fixture.acknowledgeAll();
    expect(fixture.submitToolResult.mock.calls).toEqual([["next-call", final, undefined]]);

    for (let responses = 0; responses < 3; responses += 1) {
      await fixture.playResponse();
    }
    expect(fixture.submitUserMessage).not.toHaveBeenCalled();
    expect(fixture.submitToolResult.mock.calls.slice(1)).toEqual([
      ["steered-call", DELIVERED_RESULT, { suppressResponse: true }],
    ]);
  });

  it.each([
    { label: "failed", status: "failed", played: true },
    { label: "stayed incomplete", status: "incomplete", played: true },
    { label: "was never confirmed as played", status: "completed", played: false },
  ] as const)(
    "speaks queued texts if the early final's response $label",
    async ({ status, played }) => {
      const fixture = await createSteeredPlaybackFixture();
      consultCall(fixture.request, "item-next", "next-call", "Check the storage again");
      await registerRun(fixture.session, "next-call", "run-next");
      const { signal } = new AbortController();
      const calls = steeredCalls();
      fixture.speak();
      void submitSteeredReply("Photos are added.", "run-next", signal, calls);
      void speakTalkRealtimeRelayLaterText({
        calls,
        text: LOOKUP_ANSWER,
        signal,
        activeRunId: "run-next",
      });
      const final = { result: `Photos are added.\n\n${LOOKUP_ANSWER}\n\nStorage is fine.` };
      void submitResult(fixture.session, "next-call", final);
      await fixture.acknowledgeAll();
      expect(fixture.submitToolResult.mock.calls).toEqual([["next-call", final, undefined]]);

      fixture.speak();
      await fixture.endResponse(status);
      await (played ? fixture.acknowledgeAll() : vi.advanceTimersByTimeAsync(12_000));
      expect(fixture.submitToolResult.mock.calls.slice(1)).toEqual([
        ["steered-call", { result: "Photos are added." }, undefined],
      ]);
      await fixture.playResponse();
      expect(fixture.submitUserMessage).toHaveBeenCalledOnce();
      expect(fixture.submitUserMessage.mock.calls[0]?.[0]).toContain(LOOKUP_ANSWER);
    },
  );

  it("keeps its own notice when the client reports the outcome first", async () => {
    const fixture = await createSteeredPlaybackFixture();
    fixture.speak();
    await fixture.endResponse();
    const turn = reserveTalkRealtimeRelaySpeech(steeredCalls());
    const notice = submitTalkRealtimeRelayRunResult({
      calls: steeredCalls(),
      signal: new AbortController().signal,
      result: CANCELLED_RESULT,
      turn,
      notice: {},
    });
    void submitResult(fixture.session, "steered-call", { error: "OpenClaw tool call aborted" });
    await fixture.acknowledgeAll();
    await notice;
    expect(fixture.submitToolResult.mock.calls).toEqual([
      ["steered-call", CANCELLED_RESULT, undefined],
    ]);
  });

  it.each([{ dropped: false }, { dropped: true }])(
    "speaks replies to several consults one after another (one dropped: $dropped)",
    async ({ dropped }) => {
      const fixture = await createSteeredPlaybackFixture();
      const consults = ["run-steered"];
      for (const id of ["second", "third"]) {
        consultCall(fixture.request, `item-${id}`, `${id}-call`, `And the ${id}?`);
        await registerRun(fixture.session, `${id}-call`, `run-${id}`);
        consults.push(`run-${id}`);
      }
      fixture.speak();
      await fixture.endResponse();
      const stop = new AbortController();
      const turns = consults.map((runId) => {
        const calls = listTalkRealtimeRelayRunCalls("conn-1", runId);
        return { runId, calls, turn: reserveTalkRealtimeRelaySpeech(calls, "run-1") };
      });
      for (const { runId, calls, turn } of turns.toReversed()) {
        const signal = runId === "run-second" ? stop.signal : new AbortController().signal;
        void submitSteeredReply(`Reply to ${runId}.`, "run-1", signal, calls, turn);
      }
      if (dropped) {
        stop.abort();
      }
      const sent = () => fixture.submitToolResult.mock.calls.map(([callId]) => callId);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent()).toEqual([]);

      const expected = ["steered-call", ...(dropped ? [] : ["second-call"]), "third-call"];
      await fixture.acknowledgeAll();
      for (let count = 1; count <= expected.length; count += 1) {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(sent()).toEqual(expected.slice(0, count));
        await fixture.playResponse();
      }
    },
  );

  it("answers a call with the cancellation after its held reply was stopped", async () => {
    const fixture = await createSteeredPlaybackFixture();
    const controller = new AbortController();
    const calls = steeredCalls();
    fixture.speak();
    const submission = submitSteeredReply("Photos are added.", "run-1", controller.signal);
    controller.abort();
    await expect(submission).resolves.toBe(true);
    const cancellation = submitTalkRealtimeRelayRunResult({
      calls,
      signal: new AbortController().signal,
      result: CANCELLED_RESULT,
    });
    await vi.advanceTimersByTimeAsync(0);
    await fixture.acknowledgeAll();

    await expect(cancellation).resolves.toBe(true);
    expect(fixture.submitToolResult.mock.calls).toEqual([
      ["steered-call", CANCELLED_RESULT, undefined],
    ]);
  });

  it("sends a final after a reply that cut off another response was played", async () => {
    const fixture = await createSteeredPlaybackFixture();
    fixture.speak();
    const submission = submitSteeredReply("Photos are added.", "run-1");
    await fixture.acknowledgeAll();
    await submission;
    fixture.request?.onClearAudio("barge-in");
    void submitResult(fixture.session, "call-1", { result: "Storage is fine." });
    await fixture.endResponse();
    expect(fixture.submitToolResult).toHaveBeenCalledOnce();

    await fixture.endResponse();
    expect(fixture.submitToolResult).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: "a stop", end: "stop" },
    { label: "a turn cancellation", end: "cancel" },
    { label: "a hang-up", end: "hang-up" },
    { label: "a continuity reset", end: "reset" },
  ])("drops held later text after $label", async ({ end }) => {
    const fixture = await createSteeredPlaybackFixture();
    laterCalls = steeredCalls();
    const controller = new AbortController();
    fixture.speak();
    const later = speakLaterText(LOOKUP_ANSWER, controller.signal);
    if (end === "stop") {
      controller.abort();
    } else if (end === "cancel") {
      void cancelTurn(
        fixture.session,
        ensureActiveRelayTurnId(fixture.session.relaySessionId),
        "user",
      );
    } else if (end === "hang-up") {
      void stopRelay(relayTarget(fixture.session));
    } else {
      resetContinuity(fixture.request);
    }
    await vi.advanceTimersByTimeAsync(12_000);
    await later;

    expect(fixture.submitUserMessage).not.toHaveBeenCalled();
    expect(eventPayloads(fixture.events, "error")).toEqual([]);
  });

  it.each([
    { label: "a stop of the active run", end: "stop" },
    { label: "a turn cancellation", end: "cancel" },
    { label: "a hang-up", end: "hang-up" },
    { label: "a continuity reset", end: "reset" },
  ])("drops an accepted final after $label", async ({ end }) => {
    const fixture = await createSteeredPlaybackFixture();
    fixture.speak();
    void submitSteeredReply("Photos are added.", "run-1");
    void submitResult(fixture.session, "call-1", { result: "Storage is fine." });
    if (end === "stop") {
      const relay = expectDefined(relaySessions.get(fixture.session.relaySessionId), "relay");
      submitRelayAgentControlProviderResults(
        relay,
        { ok: true, mode: "cancel", providerResult: CANCELLED_RESULT } as never,
        ensureActiveRelayTurnId(relay.id),
      );
    } else if (end === "cancel") {
      void cancelTurn(
        fixture.session,
        ensureActiveRelayTurnId(fixture.session.relaySessionId),
        "user",
      );
    } else if (end === "hang-up") {
      void stopRelay(relayTarget(fixture.session));
    } else {
      resetContinuity(fixture.request);
    }
    await vi.advanceTimersByTimeAsync(12_000);

    expect(
      fixture.submitToolResult.mock.calls.filter(
        ([, result]) => JSON.stringify(result) !== JSON.stringify(CANCELLED_RESULT),
      ),
    ).toEqual([]);
    expect(eventPayloads(fixture.events, "error")).toEqual([]);
  });

  it("reports an accepted final that the provider refuses later", async () => {
    const fixture = await createSteeredPlaybackFixture();
    fixture.speak();
    await fixture.endResponse();
    void submitSteeredReply("Photos are added.", "run-1");
    fixture.submitToolResult
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("offline"));
    const final = { result: "Storage is fine." };
    expect(submitResult(fixture.session, "call-1", final)).toBeUndefined();

    await fixture.acknowledgeAll();
    await fixture.endResponse();

    expect(eventPayloads(fixture.events, "error")).toMatchObject([
      {
        message: RELAY_GENERIC_ERROR,
        talkEvent: { type: "session.error", final: true },
      },
    ]);
    await submitResult(fixture.session, "call-1", final);
    expect(fixture.submitToolResult).toHaveBeenCalledTimes(3);
    expect(fixture.submitToolResult).toHaveBeenLastCalledWith("call-1", final, undefined);
  });

  it("accepts a final at once while the provider reconnects", async () => {
    const acceptance = createDeferred();
    const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
    submitToolResult.mockReturnValue(acceptance.promise);
    const { captured, session } = await createRunRelay({
      submitToolResult,
      isConnected: () => false,
    });
    consultCall(captured.request, "call-1", "call-1", "Check the storage");
    const final = { result: "Storage is fine." };

    expect(submitResult(session, "call-1", final)).toBeUndefined();
    expect(submitResult(session, "call-1", final)).toBeUndefined();
    acceptance.resolve();
    await nextEventLoopTurn();

    expect(submitToolResult).toHaveBeenCalledExactlyOnceWith("call-1", final, undefined);
    expect(relaySessions.get(session.relaySessionId)?.activeAgentToolCalls.size).toBe(0);
  });

  it.each([
    { label: "cleared playback", release: "clear" },
    { label: "a client that never acknowledges", release: "timeout" },
  ])("releases a held steered reply after $label", async ({ release }) => {
    const fixture = await createSteeredPlaybackFixture();
    fixture.speak();
    const submission = submitSteeredReply("Photos are added.", "run-1");
    await vi.advanceTimersByTimeAsync(10_900);
    expect(fixture.submitToolResult).not.toHaveBeenCalled();

    if (release === "clear") {
      fixture.request?.onClearAudio("barge-in");
    } else {
      await vi.advanceTimersByTimeAsync(200);
    }

    await expect(submission).resolves.toBe(true);
    expect(fixture.submitToolResult).toHaveBeenCalledExactlyOnceWith(
      "steered-call",
      { result: "Photos are added." },
      undefined,
    );
  });

  it.each([
    { label: "a stop", end: "stop", expected: true },
    { label: "a turn cancellation", end: "cancel", expected: true },
    { label: "a hang-up", end: "hang-up", expected: true },
    { label: "the client's own result", end: "client", expected: true },
    { label: "a provider failure", end: "failure", expected: false },
    { label: "a continuity reset", end: "reset", expected: false },
  ])("drops a held steered reply after $label", async ({ end, expected }) => {
    const fixture = await createSteeredPlaybackFixture();
    const controller = new AbortController();
    fixture.speak();
    const submission = submitSteeredReply("Photos are added.", "run-1", controller.signal);
    if (end === "stop") {
      controller.abort();
    } else if (end === "cancel") {
      void cancelTurn(
        fixture.session,
        ensureActiveRelayTurnId(fixture.session.relaySessionId),
        "user",
      );
    } else if (end === "hang-up") {
      void stopRelay(relayTarget(fixture.session));
    } else if (end === "client") {
      await submitResult(fixture.session, "steered-call", { result: "" });
      await fixture.acknowledgeAll();
    } else if (end === "reset") {
      resetContinuity(fixture.request);
    } else {
      fixture.request?.onClose?.("error");
    }
    await vi.advanceTimersByTimeAsync(0);

    await expect(submission).resolves.toBe(expected);
    expect(fixture.submitToolResult).not.toHaveBeenCalledWith(
      "steered-call",
      { result: "Photos are added." },
      undefined,
    );
    expect(relaySessions.get(fixture.session.relaySessionId)?.spokenSteeredReplies).toBeUndefined();
  });

  it.each([
    { label: "a continuity reset", end: "reset", expected: false },
    { label: "a provider failure", end: "failure", expected: false },
    { label: "a hang-up", end: "hang-up", expected: true },
    { label: "the client's own result", end: "client", expected: true },
  ])("reports a reply that gets ready after $label", async ({ end, expected }) => {
    const fixture = await createSteeredPlaybackFixture();
    const calls = steeredCalls();
    if (end === "reset") {
      resetContinuity(fixture.request);
    } else if (end === "failure") {
      fixture.request?.onClose?.("error");
    } else if (end === "hang-up") {
      void stopRelay(relayTarget(fixture.session));
    } else {
      await submitResult(fixture.session, "steered-call", { result: "" });
    }
    await vi.advanceTimersByTimeAsync(0);
    fixture.submitToolResult.mockClear();

    await expect(submitSteeredReply("Photos are added.", "run-1", undefined, calls)).resolves.toBe(
      expected,
    );
    expect(fixture.submitToolResult).not.toHaveBeenCalled();
    expect(relaySessions.get(fixture.session.relaySessionId)?.spokenSteeredReplies).toBeUndefined();
  });

  async function createHeldSpeechFixture() {
    const fixture = await createForcedConsultFixture([]);
    const acceptance = createDeferred();
    const submitUserMessage = vi.fn((_text: string, options?: { signal?: AbortSignal }) => {
      options?.signal?.addEventListener("abort", () => acceptance.resolve());
      return acceptance.promise;
    });
    Object.assign(fixture.bridge, { submitUserMessage });
    await registerRun(fixture.session, fixture.callId, "run-steered");
    const relay = expectDefined(relaySessions.get(fixture.session.relaySessionId), "relay fixture");
    const finals = () => eventPayloads(fixture.events, "toolResult", fixture.callId);
    return { ...fixture, acceptance, submitUserMessage, relay, finals };
  }

  it.each([
    { label: "sent", expected: true, spoken: true, result: { result: "Photos are added." } },
    { label: "refused", expected: false, spoken: false },
    { label: "withdrawn by a stop", expected: true, spoken: false, result: CANCELLED_RESULT },
    { label: "withdrawn by a turn cancellation", expected: true, spoken: false },
    { label: "lost in a continuity reset", expected: false, spoken: false },
  ])("waits until a held forced answer is $label", async ({ label, expected, spoken, result }) => {
    const fixture = await createHeldSpeechFixture();
    const controller = new AbortController();
    const submission = submitSteeredReply("Photos are added.", "run-active", controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.submitUserMessage).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Photos are added."),
      { signal: expect.any(AbortSignal) },
    );
    expect(fixture.finals()).toEqual([]);

    if (label === "sent") {
      fixture.acceptance.resolve();
    } else if (label === "refused") {
      fixture.acceptance.reject(new Error("offline"));
    } else if (label === "withdrawn by a stop") {
      controller.abort();
    } else if (label === "withdrawn by a turn cancellation") {
      void fixture.cancel("user");
    } else {
      resetContinuity(fixture.bridgeRequest);
      fixture.acceptance.reject(new Error("context lost"));
    }

    await expect(submission).resolves.toBe(expected);
    const signal = fixture.submitUserMessage.mock.lastCall?.[1]?.signal;
    expect(signal?.aborted).toBe(label.startsWith("withdrawn"));
    await playResponse(fixture.session, fixture.bridgeRequest);
    expect(fixture.relay.spokenSteeredReplies !== undefined).toBe(spoken);
    if (result) {
      expect(fixture.finals().at(-1)).toMatchObject({
        talkEvent: { final: true, payload: { result } },
      });
    }
    expect(fixture.sendUserMessage).not.toHaveBeenCalled();
  });

  it("settles native calls that join a held forced answer without repeating it", async () => {
    const fixture = await createHeldSpeechFixture();
    const joined = createDeferred();
    fixture.submitToolResult.mockReturnValueOnce(joined.promise);
    const submission = Promise.resolve(fixture.submit({ result: "Photos are added." }));
    consultCall(fixture.bridgeRequest, "joined-item", "joined-1", "Can you check this?");
    expect(fixture.submitToolResult).not.toHaveBeenCalled();

    fixture.acceptance.resolve();
    await vi.advanceTimersByTimeAsync(0);
    consultCall(fixture.bridgeRequest, "later-item", "joined-2", "Can you check this?");
    expect(fixture.finals()).toEqual([]);
    joined.resolve();
    await submission;

    expect(fixture.submitToolResult.mock.calls).toEqual([
      ["joined-1", DELIVERED_RESULT, { preferSilent: true }],
      ["joined-2", DELIVERED_RESULT, { preferSilent: true }],
    ]);
    expect(fixture.submitUserMessage).toHaveBeenCalledOnce();
    expect(fixture.finals()).toHaveLength(1);
  });

  it.each([
    { label: "refuses", reset: false },
    { label: "loses in a continuity reset", reset: true },
  ])("settles the client's forced result that the provider $label", async ({ reset }) => {
    const fixture = await createHeldSpeechFixture();
    const submission = Promise.resolve(fixture.submit({ result: "Photos are added." }));
    if (reset) {
      resetContinuity(fixture.bridgeRequest);
    }
    fixture.acceptance.reject(new Error("offline"));

    await (reset
      ? expect(submission).resolves.toBeUndefined()
      : expect(submission).rejects.toThrow("offline"));
    expect(fixture.finals()).toEqual([]);
  });

  it.each([
    { label: "native", forced: false, withdrawn: true },
    { label: "native already sent", forced: false, withdrawn: false },
    { label: "forced with a native call", forced: true, withdrawn: true },
  ])(
    "replaces a held provider result with the cancellation on stop: $label",
    async ({ forced, withdrawn }) => {
      const acceptance = createDeferred();
      const fixture = await createForcedConsultFixture(forced ? ["native-call"] : [], {
        firstSubmission: acceptance.promise,
      });
      const withdrawToolResult = vi.fn((_callId: string) => {
        acceptance.resolve();
        return withdrawn;
      });
      Object.assign(fixture.bridge, { withdrawToolResult });
      const callId = forced ? fixture.callId : "steered-call";
      const providerCallId = forced ? "native-call" : "steered-call";
      if (!forced) {
        consultCall(fixture.bridgeRequest, "item-steered", callId, "And the photos?");
      }
      await registerRun(fixture.session, callId, "run-steered");
      const controller = new AbortController();
      const submission = submitSteeredReply("Photos are added.", "run-active", controller.signal);
      expect(fixture.submitToolResult).toHaveBeenCalledOnce();

      controller.abort();
      const joined = submitResult(fixture.session, callId, { result: "" });
      await expect(submission).resolves.toBe(true);
      await joined;

      expect(withdrawToolResult).toHaveBeenCalledExactlyOnceWith(providerCallId);
      expect(fixture.submitToolResult.mock.calls.slice(1)).toEqual(
        withdrawn ? [[providerCallId, CANCELLED_RESULT, undefined]] : [],
      );
      expect(fixture.sendUserMessage).not.toHaveBeenCalledWith(
        expect.stringContaining("Photos are added."),
      );
      expect(eventPayloads(fixture.events, "toolResult", callId).at(-1)).toMatchObject({
        talkEvent: { final: true, payload: { result: CANCELLED_RESULT } },
      });
      expect(steeredCalls()).toEqual([]);
      expect(
        relaySessions.get(fixture.session.relaySessionId)?.spokenSteeredReplies,
      ).toBeUndefined();
    },
  );

  it("does not fail the client when a continuity reset drops a pending result", async () => {
    const acceptance = createDeferred();
    const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
    submitToolResult.mockReturnValueOnce(acceptance.promise);
    const { captured, session } = await createRunRelay({ submitToolResult });
    consultCall(captured.request, "call-1", "call-1", "Check the storage");
    const submission = submitResult(session, "call-1", { result: "Storage is fine." });

    resetContinuity(captured.request);
    acceptance.reject(new Error("context lost"));

    await expect(submission).resolves.toBeUndefined();
  });

  it("leaves the call to the client when the provider rejects the run result", async () => {
    const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
    submitToolResult.mockRejectedValueOnce(new Error("offline"));
    const { captured, session } = await createRunRelay({ submitToolResult });
    consultCall(captured.request, "call-1", "call-1", "Check the storage");
    await expect(
      speakSteeredReply(session, captured.request, "Photos are added.", "run-1"),
    ).resolves.toBe(false);

    await submitResult(session, "steered-call", { result: "" });
    await submitResult(session, "call-1", { result: "Photos are added." });

    expect(submitToolResult.mock.calls.slice(1)).toEqual([
      ["steered-call", { result: "" }, undefined],
      ["call-1", { result: "Photos are added." }, undefined],
    ]);
  });

  it.each([
    { label: "after a hang-up", end: "hang-up", expected: true },
    { label: "after a turn cancellation", end: "cancel", expected: true },
    { label: "after a provider failure closed the call", end: "failure", expected: false },
    { label: "after a continuity reset", end: "reset", expected: false },
  ])("settles a rejected run result $label", async ({ end, expected }) => {
    const acceptance = createDeferred();
    const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
    submitToolResult.mockReturnValueOnce(acceptance.promise);
    const { captured, session } = await createRunRelay({ submitToolResult });
    const submission = speakSteeredReply(session, captured.request, "Photos are added.", "run-1");
    await vi.waitFor(() => expect(submitToolResult).toHaveBeenCalledOnce());

    if (end === "hang-up") {
      void stopRelay(relayTarget(session));
    } else if (end === "cancel") {
      void cancelTurn(session, ensureActiveRelayTurnId(session.relaySessionId), "user");
    } else if (end === "reset") {
      resetContinuity(captured.request);
    } else {
      captured.request?.onClose?.("error");
    }
    acceptance.reject(new Error("offline"));

    await expect(submission).resolves.toBe(expected);
  });

  it.each([
    { label: "turn-cancelled native", forced: false, cancel: "before" },
    { label: "turn-cancelled forced", forced: true, cancel: "before" },
    { label: "turn cancelled while pending", forced: false, cancel: "pending" },
    { label: "continuity reset while pending", forced: false, cancel: "reset" },
  ])("does not count a steered reply as spoken: $label", async ({ forced, cancel }) => {
    const acceptance = createDeferred();
    const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
    if (cancel !== "before") {
      submitToolResult.mockReturnValueOnce(acceptance.promise);
    }
    const { captured, session } = await createRunRelay({
      supportsToolResultSuppression: true,
      submitToolResult,
    });
    const relay = expectDefined(relaySessions.get(session.relaySessionId), "relay fixture");
    if (forced) {
      relay.harness.forcedConsults.markStarted(
        expectDefined(
          relay.harness.forcedConsults.prepare("And the photos?", { id: "steered" }),
          "forced consult",
        ),
      );
    }
    consultCall(captured.request, "steered-item", forced ? "native-steered" : "steered", "Photos?");
    await registerRun(session, "steered", "run-steered");
    if (cancel === "before") {
      void cancelTurn(session, ensureActiveRelayTurnId(session.relaySessionId), "user");
    }
    void submitSteeredReply("Photos are added.", "run-1");
    if (cancel === "pending") {
      void cancelTurn(session, ensureActiveRelayTurnId(session.relaySessionId), "user");
    } else if (cancel === "reset") {
      resetContinuity(captured.request);
    }
    acceptance.resolve();
    await nextEventLoopTurn();
    await playResponse(session, captured.request);

    expect(relay.spokenSteeredReplies).toBeUndefined();
  });

  it("classifies forced interim and terminal results only from willContinue", async () => {
    const fixture = await createForcedConsultFixture(["native-call"]);

    await fixture.submit({ phase: "checking" }, { willContinue: true });
    expect(fixture.submitToolResult).not.toHaveBeenCalled();

    await fixture.submit({ status: "working" });
    expect(fixture.submitToolResult).toHaveBeenCalledWith(
      "native-call",
      { status: "working" },
      undefined,
    );
    const finalStates = eventPayloads(fixture.events, "toolResult", fixture.callId).map(
      (payload) => (payload.talkEvent as { final?: boolean } | undefined)?.final,
    );
    expect(finalStates).toEqual([false, true]);
  });

  it("waits for every initial and late native result before publishing a forced result", async () => {
    const fixture = await createForcedConsultFixture(["native-1", "native-2"]);
    const first = createDeferred();
    const second = createDeferred();
    const third = createDeferred();
    const fourth = createDeferred();
    const thirdStarted = createDeferred();
    const fourthStarted = createDeferred();
    fixture.submitToolResult
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockImplementationOnce(() => {
        thirdStarted.resolve();
        return third.promise;
      })
      .mockImplementationOnce(() => {
        fourthStarted.resolve();
        return fourth.promise;
      });
    const submission = fixture.submit({ result: "checked" });
    expect(fixture.submit({ answer: "duplicate" })).toBe(submission);
    expect(fixture.submitToolResult.mock.calls).toEqual([
      ["native-1", { result: "checked" }, undefined],
      ["native-2", { result: "checked" }, undefined],
    ]);
    first.resolve();
    await Promise.resolve();
    expect(eventPayloads(fixture.events, "toolResult", fixture.callId)).toHaveLength(0);
    consultCall(fixture.bridgeRequest, "later-item", "native-3", "Can you check this?");
    second.resolve();
    await thirdStarted.promise;
    consultCall(fixture.bridgeRequest, "last-item", "native-4", "Can you check this?");
    third.resolve();
    await fourthStarted.promise;
    const settled = vi.fn();
    void Promise.resolve(submission).then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(eventPayloads(fixture.events, "toolResult", fixture.callId)).toHaveLength(0);
    fourth.resolve();
    await submission;
    expect(eventPayloads(fixture.events, "toolResult", fixture.callId)).toHaveLength(1);
    expect(fixture.submitToolResult.mock.calls.map((call) => call[0])).toEqual([
      "native-1",
      "native-2",
      "native-3",
      "native-4",
    ]);
    expect(fixture.sendUserMessage).not.toHaveBeenCalled();
    expect(
      eventPayloads(fixture.events, "toolResult").filter(({ callId }) =>
        ["native-2", "native-3", "native-4"].includes(String(callId)),
      ),
    ).toHaveLength(0);
  });

  it("retries only rejected native forced results after partial acceptance", async () => {
    const fixture = await createForcedConsultFixture(["native-1", "native-2"]);
    fixture.submitToolResult
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("second native rejected"));
    const firstAttempt = fixture.submit({ answer: "checked" });
    await expect(firstAttempt).rejects.toThrow("second native rejected");
    expect(fixture.sendUserMessage).not.toHaveBeenCalled();

    await fixture.submit({ answer: "checked" });
    expect(fixture.submitToolResult.mock.calls.map((call) => call[0])).toEqual([
      "native-1",
      "native-2",
      "native-2",
    ]);
    expect(fixture.sendUserMessage).not.toHaveBeenCalled();
  });

  it("satisfies late native forced calls without suppression or duplicate speech", async () => {
    const fixture = await createForcedConsultFixture([]);
    await fixture.submit({ result: "checked" });
    expect(fixture.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(fixture.sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("checked"));
    expect(fixture.submitToolResult).not.toHaveBeenCalled();

    consultCall(fixture.bridgeRequest, "late-item", "late-call", "Can you check this?");
    expect(fixture.submitToolResult).toHaveBeenCalledWith("late-call", DELIVERED_RESULT, undefined);
    expect(fixture.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("rejects unsupported suppression before submitting a relay result", async () => {
    const bridge = makeRelayTransport({ supportsToolResultSuppression: false });
    const { session } = await createMockRelay(bridge);
    expect(() => submitResult(session, "call-1", { ok: true }, { suppressResponse: true })).toThrow(
      "Realtime provider does not support suppressed tool results",
    );
    expect(bridge.submitToolResult).not.toHaveBeenCalled();
  });

  it.each([
    { transcript: "Can you check this?", question: "Can you check this for me?" },
    { transcript: "проверь статус", question: "проверь статус" },
    { transcript: "Cancel this consult", question: undefined },
  ])("does not force a duplicate consult after $transcript", async ({ transcript, question }) => {
    vi.useFakeTimers();
    const { session, captured, events } = await createEventRelay(
      makeRelayTransport({
        supportsToolResultContinuation: true,
        sendUserMessage: vi.fn(),
        triggerGreeting: vi.fn(),
      }),
      { forceAgentConsultOnFinalTranscript: true },
    );
    captured.request?.onTranscript?.("user", transcript, true);
    if (question) {
      consultCall(captured.request, "item-1", "call-1", question);
    } else {
      void cancelTurn(session, ensureActiveRelayTurnId(session.relaySessionId), "barge-in");
    }
    await vi.advanceTimersByTimeAsync(250);
    expect(eventPayloads(events, "toolCall").some(({ forced }) => forced === true)).toBe(false);
    expect(relaySessions.has(session.relaySessionId)).toBe(true);
  });

  it.each(["disconnect", "explicit-close"])(
    "joins asynchronous relay shutdown and final writes after %s",
    async (start) => {
      const finishProvider = createDeferred();
      const logGateway = { warn: vi.fn() };
      const provider: RealtimeVoiceProviderPlugin = createIdleRelayProvider((request) =>
        makeRelayTransport({
          close: async () => {
            await finishProvider.promise;
            request.onTranscript?.("user", "Final relay speech", true);
          },
        }),
      );
      const session = await createRelay({
        context: { broadcastToConnIds: vi.fn(), logGateway } as never,
        connId: "conn-relay-drain",
        provider,
      });
      await ensureTalkRealtimeRelayVoiceSession({
        ...relayTarget(session, "conn-relay-drain"),
        sessionKey: "agent:main:main",
      });
      const talkClose = prepareTalkConnectionClose([{ connId: "conn-relay-drain" }], logGateway);
      let closing: void | Promise<void> = undefined;
      let drain: Promise<void> | undefined;
      try {
        if (start === "explicit-close") {
          closing = stopRelay(relayTarget(session, "conn-relay-drain"));
        }
        cleanupTalkConnection("conn-relay-drain", logGateway);
        let drained = false;
        drain = talkClose.drain().then(() => {
          drained = true;
        });
        await nextEventLoopTurn();
        expect(drained).toBe(false);
        finishProvider.resolve();
        await drain;
        expect(voiceRecord(session)).toMatchObject({
          status: "closed",
          hasUserTranscript: true,
        });
        expect(
          [...drainingRelaySessions].some((relay) => relay.id === session.relaySessionId),
        ).toBe(false);
        await drainGlobalSingletonLifecycleState("restart");
      } finally {
        finishProvider.resolve();
        await Promise.allSettled([closing, drain, talkClose.drain()]);
      }
    },
  );

  it("claims a Talk turn for an ID-less response before browser audio", async () => {
    const { session, captured, broadcastToConnIds } = await createMockRelay();
    expect(relaySessions.get(session.relaySessionId)?.harness.talk.activeTurnId).toBeUndefined();

    providerEvent(captured.request, "response.created");
    expect(broadcastToConnIds.mock.calls.at(-1)?.[1]).toMatchObject({
      type: "responseStarted",
      relaySessionId: session.relaySessionId,
      turnId: expect.any(String),
    });
    providerEvent(captured.request, "response.output_audio.delta", { itemId: "item-1" });
    captured.request?.onAudio(Buffer.from("reply"));
    captured.request?.onResponseDone?.({ status: "completed" });

    const payloads = broadcastToConnIds.mock.calls.map(
      (call) => call[1] as Record<string, unknown>,
    );
    const audioPayload = payloads.find((payload) => payload.type === "audio");
    expect(audioPayload).toMatchObject({ type: "audio" });
    expect(audioPayload).not.toHaveProperty("responseId");
    expect(payloads.filter((payload) => payload.type === "audioDone")).toHaveLength(1);
    expect(payloads.some((payload) => payload.type === "error")).toBe(false);
    expect(payloads.some((payload) => payload.type === "close")).toBe(false);
    expect(relaySessions.has(session.relaySessionId)).toBe(true);
  });

  it("splits large provider audio into ordered 20 ms relay frames", async () => {
    const { session, captured, events } = await createEventRelay(
      makeRelayTransport({ outputAudioTargetMs: 250 }),
    );
    void transmitAudio(session, Buffer.from("audio").toString("base64"));
    const audio = Buffer.from(Array.from({ length: 960 * 33 + 137 }, (_, i) => i % 251));
    providerEvent(captured.request, "response.created", { responseId: "response-1" });
    providerEvent(captured.request, "response.output_audio.delta", {
      itemId: "item-1",
      responseId: "response-1",
    });
    captured.request?.onAudio(audio);
    const payloads = eventPayloads(events, "audio");
    const frames = payloads.map((p) => Buffer.from(String(p.audioBase64), "base64"));
    expect(frames).toHaveLength(34);
    expect(frames.every((frame) => frame.byteLength <= 960)).toBe(true);
    expect(frames.at(-1)?.byteLength).toBe(137);
    expect(Buffer.concat(frames)).toEqual(audio);
    for (const [i, payload] of payloads.entries()) {
      expect(payload).toMatchObject({
        outputAudioTargetMs: 250,
        itemId: "item-1",
        responseId: "response-1",
        talkEvent: {
          type: "output.audio.delta",
          turnId: "turn-1",
          seq: i + 3,
          payload: { byteLength: frames[i]?.byteLength },
        },
      });
    }
    expect(eventPayloads(events, "error")).toHaveLength(0);
    expect(eventPayloads(events, "close")).toHaveLength(0);
  });

  it.each([
    { phase: "idle", source: "provider" },
    { phase: "replacement transcript before audio", source: "provider" },
    { phase: "replacement audio", source: "provider" },
    { phase: "idle", source: "continuity reset" },
    { phase: "completed response", source: "continuity reset" },
    { phase: "replacement transcript before audio", source: "continuity reset" },
    { phase: "replacement audio", source: "continuity reset" },
  ])("clears the delivered audio owner during $phase ($source)", async ({ phase, source }) => {
    const bridge = makeRelayTransport();
    const { session, captured, broadcastToConnIds } = await createMockRelay(bridge);
    if (!captured.request) {
      throw new Error("expected realtime bridge request");
    }
    const relay = relaySessions.get(session.relaySessionId)!;
    let playbackTurnId: string | undefined;

    if (phase !== "idle") {
      providerEvent(captured.request, "response.created", { responseId: "response-a" });
      captured.request.onAudio(Buffer.alloc(960));
      playbackTurnId = relay.harness.talk.activeTurnId;
      captured.request.onMark?.("audio-1");
      captured.request.onResponseDone?.({ status: "completed", responseId: "response-a" });
      providerEvent(captured.request, "response.done", { responseId: "response-a" });
      expect(relay.harness.talk.activeTurnId).toBeUndefined();
      expect(bridge.acknowledgeMark).not.toHaveBeenCalled();
    }
    if (phase.startsWith("replacement")) {
      providerEvent(captured.request, "response.created", { responseId: "response-b" });
      if (phase === "replacement transcript before audio") {
        captured.request.onTranscript?.("assistant", "The next answer", false);
      } else if (phase === "replacement audio") {
        captured.request.onAudio(Buffer.alloc(960));
        playbackTurnId = relay.harness.talk.activeTurnId;
      }
    }
    const activeTurnId = relay.harness.talk.activeTurnId;
    const clearCount = mockEventPayloads(broadcastToConnIds, "clear").length;

    const resetting = source === "continuity reset";
    if (resetting) {
      resetContinuity(captured.request);
    } else {
      captured.request.onClearAudio("barge-in");
    }
    if (resetting && !activeTurnId) {
      expect(mockEventPayloads(broadcastToConnIds, "clear").at(-1)).toMatchObject({
        reason: "session.continuity.reset",
      });
    }
    const expectedClears: Array<{ turnId?: string; type: string; reason: string }> = [];
    if (!resetting || !activeTurnId || (playbackTurnId && playbackTurnId !== activeTurnId)) {
      expectedClears.push({
        turnId: playbackTurnId,
        type: "output.audio.done",
        reason: resetting ? "clear" : "barge-in",
      });
    }
    if (resetting && activeTurnId) {
      expectedClears.push({
        turnId: activeTurnId,
        type: "turn.cancelled",
        reason: "session.continuity.reset",
      });
    }
    expect(
      mockEventPayloads(broadcastToConnIds, "clear")
        .slice(clearCount)
        .map(({ talkEvent }) => talkEvent),
    ).toEqual(
      expectedClears.map(({ turnId, type, reason }) =>
        turnId
          ? expect.objectContaining({ type, turnId, payload: { reason }, final: true })
          : undefined,
      ),
    );
    expect(relay.harness.talk.activeTurnId).toBe(resetting ? undefined : activeTurnId);
    expect(bridge.acknowledgeMark).not.toHaveBeenCalled();

    captured.request.onClearAudio("barge-in");
    expect(mockEventPayloads(broadcastToConnIds, "clear").at(-1)).toEqual({
      relaySessionId: session.relaySessionId,
      type: "clear",
      reason: "barge-in",
    });

    if (resetting) {
      providerEvent(captured.request, "session.created");
    }
    if (resetting || phase === "idle" || phase === "completed response") {
      providerEvent(captured.request, "response.created", {
        responseId: resetting ? "response-c" : "response-b",
      });
    }
    captured.request.onAudio(Buffer.from([1, 2]));
    expect(mockEventPayloads(broadcastToConnIds, "audio").at(-1)).toMatchObject({
      responseId: resetting ? "response-c" : "response-b",
      audioBase64: "AQI=",
    });
    expect(relaySessions.get(session.relaySessionId)).toBe(relay);
    expect(bridge.close).not.toHaveBeenCalled();
  });

  it.each([
    { source: "turn", reason: "barge-in" },
    { source: "session", reason: undefined },
    { source: "abort", reason: "relay-closed" },
    { source: "detach", reason: undefined },
    { source: "provider", reason: undefined },
    { source: "disconnect", reason: undefined },
  ] as const)("settles linked agent runs on $source termination", async ({ source, reason }) => {
    const close = vi.fn();
    const {
      captured,
      abortController,
      broadcast,
      nodeSendToSession,
      removeChatRun,
      chatRunState,
      session,
    } = await createRunRelay({ close });
    if (source === "turn") {
      relaySessions.get(session.relaySessionId)?.harness.talk.startTurn({ turnId: "turn-1" });
      void cancelTurn(session, "turn-1", "barge-in");
      expect(removeChatRun).toHaveBeenCalledWith("run-1", "run-1", "agent:main:main");
    } else if (source === "session" || source === "abort" || source === "detach") {
      void stopRelay({
        ...relayTarget(session),
        ...(source !== "session" ? { disposition: source } : {}),
      });
    } else if (source === "provider") {
      captured.request?.onClose?.("error");
    } else {
      cleanupTalkConnection("conn-1", { warn: vi.fn() });
      expect(close).toHaveBeenCalledOnce();
      expect(relaySessions.has(session.relaySessionId)).toBe(false);
    }
    expect(abortController.signal.aborted).toBe(reason !== undefined);
    if (reason) {
      expect(chatRunState.runs.get("run-1")?.agentText).toBeUndefined();
      expectChatAbortPayload(broadcast, reason);
      expectNodeAbortPayload(nodeSendToSession);
    }
  });

  it.each(["stale", "idle"] as const)(
    "reports %s without mutating an unmatched relay turn",
    async (status) => {
      const { abortController, broadcast, session } = await createAbortableRelayRunFixture();
      const relay = relaySessions.get(session.relaySessionId);
      expect(relay).toBeDefined();
      if (status === "stale") {
        relay?.harness.talk.startTurn({ turnId: "turn-a" });
        relay?.harness.talk.startTurn({ turnId: "turn-b" });
      } else {
        relay?.harness.talk.clearActiveTurn();
      }
      await expect(cancelTurn(session, "turn-a", "barge-in")).resolves.toEqual({ status });
      expect(relay?.harness.talk.activeTurnId).toBe(status === "stale" ? "turn-b" : undefined);
      expect(abortController.signal.aborted).toBe(false);
      expect(broadcast).not.toHaveBeenCalled();
    },
  );

  it.each([
    { mode: "capability", fails: false },
    { mode: "continuous", fails: false },
    { mode: "continuous", fails: true },
  ])(
    "keeps automatic interruption provider-owned and finalizes explicit stop ($mode, failure=$fails)",
    async ({ mode, fails }) => {
      const finalization = createDeferred();
      const close = vi.fn(() => finalization.promise);
      const bridge = makeRelayTransport({
        close,
        ...(mode === "continuous" ? { outputAudioMode: "continuous" as const } : {}),
      });
      const captured = captureProvider(() => bridge);
      if (mode === "capability") {
        captured.provider.capabilities = {
          transports: ["gateway-relay"],
          inputAudioFormats: [],
          outputAudioFormats: [],
          supportsBargeIn: false,
        };
      }
      const { eventsOf, abortController, broadcastToConnIds, session } =
        await createAbortableRelayRunFixture(captured.provider);
      const turnId = ensureActiveRelayTurnId(session.relaySessionId);
      captured.request?.onAudio(Buffer.from([1, 2]));
      try {
        await expect(cancelTurn(session, "stale-turn", "user")).resolves.toEqual({
          status: "stale",
        });
        const eventCount = broadcastToConnIds.mock.calls.length;
        await expect(cancelTurn(session, turnId, "barge-in")).resolves.toEqual({ status: "idle" });
        expect(abortController.signal.aborted).toBe(false);
        expect(broadcastToConnIds).toHaveBeenCalledTimes(eventCount);
        await transmitAudio(session, "AQI=");
        expect(bridge.sendAudio).toHaveBeenCalledExactlyOnceWith(Buffer.from([1, 2]));
        const cancellation = cancelTurn(session, turnId, "user");
        void cancellation.catch(() => {});
        expect(close).toHaveBeenCalledExactlyOnceWith({ disposition: "abort" });
        expect(bridge.handleBargeIn).not.toHaveBeenCalled();
        expect(abortController.signal.aborted).toBe(true);
        expect(eventsOf("clear")).toMatchObject([
          { talkEvent: { type: "turn.cancelled", turnId } },
        ]);
        expect(() => transmitAudio(session, "AQI=")).toThrow("Unknown realtime relay session");
        const closedEventCount = broadcastToConnIds.mock.calls.length;
        captured.request?.onAudio(Buffer.from([3, 4]));
        expect(broadcastToConnIds).toHaveBeenCalledTimes(closedEventCount);
        const settled = vi.fn();
        void cancellation.then(settled, settled);
        await Promise.resolve();
        expect(settled).not.toHaveBeenCalled();
        const completion = fails
          ? expect(cancellation).rejects.toThrow("finalization failed")
          : expect(cancellation).resolves.toEqual({ status: "applied", turnId });
        if (fails) {
          finalization.reject(new Error("finalization failed"));
        } else {
          finalization.resolve();
        }
        await completion;
        expect(eventsOf("close")).toMatchObject([
          {
            reason: fails ? "error" : "completed",
            talkEvent: {
              type: "session.closed",
              payload: { reason: fails ? "error" : "output-cancelled" },
            },
          },
        ]);
      } finally {
        finalization.resolve();
      }
    },
  );

  it.each([false, true])(
    "cancels an interruptible relay voice change on explicit Stop (replacement ready=%s)",
    async (replacementReady) => {
      const { abortController, session } = await createAbortableRelayRunFixture(
        createIdleRelayProvider(),
        { voiceSelection: true },
      );
      const turnId = ensureActiveRelayTurnId(session.relaySessionId);
      const voiceChange = startRelayVoiceChange(session.relaySessionId, replacementReady);
      const target = relayTarget(session);
      try {
        await expect(cancelTurn(session, "stale-turn", "user")).resolves.toEqual({
          status: "stale",
        });
        expect(voiceChange.send).toHaveBeenCalledTimes(1);

        const cancellation = cancelTurn(session, turnId, "user");
        void cancellation.catch(() => {});
        expect(voiceChange.send).toHaveBeenLastCalledWith(
          expect.objectContaining({ phase: "cancelled" }),
        );
        await expect(voiceChange.changing).rejects.toThrow("stopped");
        expect(abortController.signal.aborted).toBe(true);
        void stopRelay(target);
        await cancellation;
        await expect(
          completeTalkVoiceChange({
            changeId: voiceChange.changeId,
            connId: "conn-1",
            voiceSessionId: voiceChange.replacementId,
            outcome: "ready",
          }),
        ).rejects.toThrow("not owned");
      } finally {
        await voiceChange.cleanup();
      }
    },
  );

  it("recovers an exact-response relay only after matching provider cancellation", async () => {
    vi.useFakeTimers();
    const handleBargeIn = vi.fn();
    const close = vi.fn();
    const sendAudio = vi.fn();
    const { cancel, captured, session } = await createRunRelay({
      handleBargeIn,
      close,
      sendAudio,
      submitToolResult: vi.fn(() => {
        throw new Error("provider rejected cancellation");
      }),
    });
    providerEvent(captured.request, "response.created", { responseId: "response-1" });

    let cancellationSettled = false;
    const cancellation = cancel();
    void cancellation.then(() => (cancellationSettled = true));
    await Promise.resolve();
    expect(handleBargeIn).toHaveBeenCalledWith({ audioPlaybackActive: true });
    expect(relaySessions.has(session.relaySessionId)).toBe(true);
    expect(cancellationSettled).toBe(false);

    const resumedAudio = transmitAudio(session, "AQI=");
    captured.request?.onResponseDone?.({ status: "completed", responseId: "response-other" });
    await Promise.resolve();
    expect(cancellationSettled).toBe(false);
    expect(sendAudio).not.toHaveBeenCalled();

    providerEvent(captured.request, "response.cancelled", { responseId: "response-1" });
    await expect(Promise.all([cancellation, resumedAudio])).resolves.toEqual([
      { status: "applied", turnId: expect.any(String) },
      undefined,
    ]);
    expect(sendAudio).toHaveBeenCalledWith(Buffer.from([1, 2]));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(relaySessions.has(session.relaySessionId)).toBe(true);
    expect(close).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "completed", pending: false },
    { reason: "error", pending: false },
    { reason: "completed", pending: true },
  ] as const)(
    "settles provider $reason close once (pending drain=$pending)",
    async ({ reason, pending }) => {
      vi.useFakeTimers();
      const accepted = createDeferred();
      const close = vi.fn();
      const { cancel, eventsOf, captured, session } = await createRunRelay({
        close,
        ...(pending ? { submitToolResult: vi.fn(() => accepted.promise) } : {}),
      });
      if (!pending) {
        providerEvent(captured.request, "response.created", { responseId: "response-1" });
      }
      const cancellation = cancel();
      const settled = vi.fn();
      void cancellation.then(settled);
      captured.request?.onClose?.(reason);
      captured.request?.onClose?.(reason);
      await expect(cancellation).resolves.toEqual({
        status: "applied",
        turnId: expect.any(String),
      });
      expect(settled).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(relaySessions.has(session.relaySessionId)).toBe(false);
      expect(eventsOf("close")).toMatchObject([{ reason }]);
      const successor = pending ? await createMockRelay() : undefined;
      accepted.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(eventsOf("close")).toHaveLength(1);
      if (successor) {
        expect(relaySessions.has(successor.session.relaySessionId)).toBe(true);
      }
    },
  );

  it("fails visibly when a replacement response starts before cancellation confirms", async () => {
    const close = vi.fn();
    const { cancel, eventsOf, captured, session } = await createRunRelay({ close });
    providerEvent(captured.request, "response.created", { responseId: "response-1" });
    const cancellation = cancel();

    providerEvent(captured.request, "response.created", { responseId: "response-2" });

    expect(relaySessions.get(session.relaySessionId)?.harness.talk.activeTurnId).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
    expect(relaySessions.has(session.relaySessionId)).toBe(false);
    await expect(cancellation).resolves.toEqual({ status: "applied", turnId: expect.any(String) });
    expect(eventsOf("error").length > 0).toBe(true);
    expect(eventsOf("responseStarted")).toHaveLength(1);
  });

  it.each([
    { kind: "automatic working", rejects: false },
    { kind: "client interims", rejects: false },
    { kind: "client interims", rejects: true },
    { kind: "final", rejects: false },
  ])(
    "serializes and coalesces accepted results after $kind (rejection=$rejects)",
    async ({ kind, rejects }) => {
      const first = createDeferred();
      const second = createDeferred();
      const submitToolResult = vi
        .fn<RealtimeVoiceBridge["submitToolResult"]>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(kind === "client interims" && !rejects ? second.promise : undefined)
        .mockReturnValue(undefined);
      const { submit, cancel, eventsOf, captured, abortController } = await createRunRelay({
        supportsToolResultContinuation: true,
        submitToolResult,
      });
      let initial: void | Promise<void> = undefined;
      let intermediate: void | Promise<void> = undefined;
      if (kind === "automatic working") {
        consultCall(captured.request, "item-1", "call-1", "check");
        expect(eventsOf("toolCall")).toHaveLength(1);
        expect(eventsOf("toolResult")).toHaveLength(0);
      } else if (kind === "client interims") {
        initial = submit({ phase: "first" }, { willContinue: true });
        if (!rejects) {
          intermediate = submit({ phase: "second" }, { willContinue: true });
          expect(submitToolResult).toHaveBeenCalledTimes(1);
          first.resolve();
          await initial;
          expect(submitToolResult).toHaveBeenCalledTimes(2);
        }
      }
      const final = submit({ answer: "done" });
      expect(submit({ answer: "duplicate" })).toBe(final);
      expect(submit({ status: "working" }, { willContinue: true })).toBe(final);
      if (kind !== "final") {
        expect(submitToolResult).not.toHaveBeenCalledWith("call-1", { answer: "done" }, undefined);
      }
      expect(eventsOf("toolResult")).toHaveLength(kind === "client interims" && !rejects ? 1 : 0);
      if (rejects) {
        first.reject(new Error("interim rejected"));
        await expect(initial).rejects.toThrow("interim rejected");
      } else {
        first.resolve();
        second.resolve();
        await intermediate;
      }
      await final;
      const results =
        kind === "final"
          ? [{ answer: "done" }]
          : kind === "automatic working"
            ? [expect.objectContaining({ status: "working" }), { answer: "done" }]
            : rejects
              ? [{ phase: "first" }, { answer: "done" }]
              : [{ phase: "first" }, { phase: "second" }, { answer: "done" }];
      expect(submitToolResult.mock.calls.map((call) => call[1])).toEqual(results);
      const delivered = eventsOf("toolResult");
      expect(delivered.at(-1)?.talkEvent).toMatchObject({ type: "tool.result", final: true });
      if (kind === "automatic working") {
        expect(delivered.map((p) => expectRecordFields(p.talkEvent, {}).type)).toEqual([
          "tool.progress",
          "tool.result",
        ]);
      }
      expect(submit({ answer: "already completed" })).toBeUndefined();
      expect(submitToolResult).toHaveBeenCalledTimes(results.length);
      void cancel("barge-in");
      expect(abortController.signal.aborted).toBe(false);
    },
  );

  it("supersedes queued interims and a stale final with canonical cancellation", async () => {
    const interimAccepted = createDeferred();
    const submitToolResult = vi
      .fn<RealtimeVoiceBridge["submitToolResult"]>()
      .mockReturnValueOnce(interimAccepted.promise)
      .mockReturnValueOnce(undefined);
    const { submit, cancel, eventsOf } = await createRunRelay({ submitToolResult });
    const firstInterim = submit({ phase: "first" }, { willContinue: true });
    const secondInterim = submit({ phase: "second" }, { willContinue: true });
    const final = submit({ answer: "stale" });
    void cancel("barge-in");
    const cancellation = submit({ error: "aborted" });

    interimAccepted.resolve();
    await Promise.all([firstInterim, secondInterim, final, cancellation]);
    expect(submitToolResult.mock.calls.map((call) => call[1])).toEqual([
      { phase: "first" },
      CANCELLED_RESULT,
    ]);
    expect(submitToolResult.mock.calls[1]?.[2]).toEqual({ suppressResponse: true });
    expect(eventsOf("toolResult").some(({ callId }) => callId === "call-1")).toBe(false);
  });

  it.each([false, true])(
    "terminally cancels a queued final without affecting a replacement (continuity reset: %s)",
    async (continuityReset) => {
      const workingAccepted = createDeferred();
      const cancellationAccepted = createDeferred();
      const submitToolResult = vi
        .fn<RealtimeVoiceBridge["submitToolResult"]>()
        .mockReturnValueOnce(workingAccepted.promise)
        .mockReturnValueOnce(cancellationAccepted.promise);
      const { submit, cancel, eventsOf, captured, session } = await createRunRelay({
        submitToolResult,
        supportsToolResultSuppression: false,
      });
      consultCall(captured.request, "original-item", "call-1", "status?");
      const working = submit({ status: "working" }, { willContinue: true });
      const final = submit({ answer: "stale" });

      const cancelled = cancel("barge-in");
      try {
        expect(relaySessions.has(session.relaySessionId)).toBe(true);
        workingAccepted.resolve();
        await working;
        await vi.waitFor(() => expect(submitToolResult).toHaveBeenCalledTimes(2));
        expect(submitToolResult.mock.calls.map((call) => call[1])).toEqual([
          { status: "working" },
          CANCELLED_RESULT,
        ]);
        expect(submitToolResult.mock.calls[1]?.[2]).toBeUndefined();
        providerEvent(captured.request, "response.cancelled");
        await cancelled;

        let replacementCallId: string | undefined;
        if (continuityReset) {
          resetContinuity(captured.request);
          captured.request?.onReady?.();
          providerEvent(captured.request, "response.created", {
            responseId: "replacement-response",
          });
          consultCall(captured.request, "replacement-item", "call-1", "replacement status?");
          const replacementCall = eventsOf("toolCall").at(-1);
          expect(replacementCall?.itemId).toBe("replacement-item");
          replacementCallId = String(replacementCall?.callId);
          expect(replacementCallId).not.toBe("call-1");
          await expect(
            registerRun(session, replacementCallId, "run-2", "agent:main:main"),
          ).resolves.toMatchObject({ run: { runId: "run-2" } });
        }

        cancellationAccepted.resolve();
        await final;
        await nextEventLoopTurn();
        expect(relaySessions.has(session.relaySessionId)).toBe(true);
        if (replacementCallId) {
          expect(
            relaySessions.get(session.relaySessionId)?.activeAgentToolCalls.get(replacementCallId)
              ?.run.runId,
          ).toBe("run-2");
          await submitResult(session, replacementCallId, { answer: "replacement" });
          expect(submitToolResult).toHaveBeenLastCalledWith(
            "call-1",
            { answer: "replacement" },
            undefined,
          );
        }
        expect(eventsOf("toolResult").some(({ callId }) => callId === "call-1")).toBe(false);
        expect(submitToolResult).toHaveBeenCalledTimes(continuityReset ? 3 : 2);
      } finally {
        workingAccepted.resolve();
        cancellationAccepted.resolve();
        providerEvent(captured.request, "response.cancelled");
        await Promise.allSettled([working, final, cancelled]);
        await nextEventLoopTurn();
      }
    },
  );

  it.each([false, true])(
    "supersedes a rejected final with canonical cancellation (forced: %s)",
    async (forced) => {
      const nativeSubmit = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
      const fixture = forced
        ? await createForcedConsultFixture(["native-call"])
        : {
            ...(await createRunRelay({ submitToolResult: nativeSubmit })),
            callId: "call-1",
            submitToolResult: nativeSubmit,
          };
      const rejectedFinal = createDeferred();
      const cancellationAccepted = createDeferred();
      fixture.submitToolResult
        .mockReturnValueOnce(rejectedFinal.promise)
        .mockReturnValueOnce(forced ? undefined : cancellationAccepted.promise);
      const staleFinal = fixture.submit({ answer: "stale" });
      void fixture.cancel("barge-in");
      const cancellation = fixture.submit(
        forced ? { status: "working" } : { error: "aborted" },
        forced ? { willContinue: true } : undefined,
      );
      const message = forced ? "forced final rejected" : "stale final rejected";
      rejectedFinal.reject(new Error(message));
      await expect(staleFinal).rejects.toThrow(message);
      if (forced) {
        await cancellation;
      } else {
        await vi.waitFor(() => expect(fixture.submitToolResult).toHaveBeenCalledTimes(2));
        const duplicate = fixture.submit({ error: "duplicate aborted" });
        expect(fixture.submitToolResult).toHaveBeenCalledTimes(2);
        cancellationAccepted.resolve();
        await Promise.all([cancellation, duplicate]);
      }
      expect(fixture.submitToolResult.mock.calls.map((call) => call[1])).toEqual([
        { answer: "stale" },
        CANCELLED_RESULT,
      ]);
    },
  );

  it.each(["cancel", "retry"] as const)(
    "preserves rejected tool results for %s",
    async (nextAction) => {
      const submitToolResult = vi
        .fn<RealtimeVoiceBridge["submitToolResult"]>()
        .mockRejectedValueOnce(new Error("provider rejected tool result"));
      if (nextAction === "cancel") {
        submitToolResult.mockRejectedValue(new Error("provider rejected cancellation"));
      }
      const { submit, cancel, eventsOf, abortController } = await createRunRelay({
        submitToolResult,
      });
      await expect(submit({ ok: nextAction === "cancel" })).rejects.toThrow(
        "provider rejected tool result",
      );
      expect(eventsOf("toolResult")).toHaveLength(0);
      if (nextAction === "cancel") {
        void cancel("barge-in");
        expect(abortController.signal.aborted).toBe(true);
      } else {
        expect(submit({ ok: true })).toBeUndefined();
        expect(submitToolResult).toHaveBeenCalledTimes(2);
        expect(eventsOf("toolResult")).toHaveLength(1);
      }
    },
  );

  it.each([
    [true, "replacement"],
    [false, "replacement"],
    [true, "idle"],
    [false, "idle"],
    [true, "disconnect"],
    [false, "disconnect"],
  ] as const)(
    "pins control admission before a %s native / %s transition",
    async (native, transition) => {
      const captured = captureControlProvider(transition !== "idle", native);
      const { provider, bridge } = captured;
      await createAbortableRelayRunFixture(provider);
      const request = captured.request;
      if (!request) {
        throw new Error("Missing relay fixture");
      }
      const controls = rpcSourceTesting;
      const original = controls.get("run-1");
      if (!original) {
        throw new Error("Missing original registration");
      }
      const queueMessage = vi.fn(async () => undefined);
      const abort = vi.fn();
      const backend = { ...embeddedBackend(abort), queueMessage };
      const originalAttachment = attachActiveEmbeddedRun(
        "run-1",
        backend,
        original.input.claim!.operation!.key,
        undefined,
        "main",
        original.input.claim!.operation!,
      );
      const replacementBackend = { ...backend };
      let replacementAttachment: ReturnType<typeof attachActiveEmbeddedRun>;
      try {
        if (transition === "idle") {
          controls.delete("run-1");
        }
        const respond = vi.fn();
        if (native) {
          expect(request.handleDelegationInput?.("cancel", respond)).toBe("control");
        } else {
          request.onTranscript?.("user", "cancel", true);
        }
        controls.set("run-1", { ...original });
        replacementAttachment = attachActiveEmbeddedRun(
          "run-1",
          replacementBackend,
          original.input.claim!.operation!.key,
          undefined,
          "main",
          original.input.claim!.operation!,
        );
        if (transition === "disconnect") {
          cleanupTalkConnection("conn-1", { warn: vi.fn() });
        }
        await nextEventLoopTurn();
        if (transition !== "disconnect") {
          await vi.waitFor(() =>
            expect(native ? respond : bridge.sendUserMessage).toHaveBeenCalledWith(
              expect.stringContaining("There is no active OpenClaw run to cancel."),
            ),
          );
        } else {
          expect(respond).not.toHaveBeenCalled();
        }
        expect(abort).not.toHaveBeenCalled();
        expect(queueMessage).not.toHaveBeenCalled();
      } finally {
        for (const attachment of [replacementAttachment, originalAttachment]) {
          if (attachment) {
            detachActiveEmbeddedRun(
              attachment.sessionId,
              attachment.handle,
              attachment.sessionKey,
              undefined,
              "run_completed",
              attachment,
            );
          }
        }
      }
    },
  );

  it("returns idle steering status, publishes progress, and rejects another session", async () => {
    const { session, events } = await createEventRelay();
    const steer = (sessionKey: string) =>
      steerTalkRealtimeRelayAgentRun({
        ...relayTarget(session),
        sessionKey,
        text: "status",
        mode: "status",
      });
    await expect(steer("agent:other:main")).rejects.toThrow(
      "Realtime relay steering session key does not match the relay session",
    );
    expect(await steer("agent:main:main")).toMatchObject({ ok: true, active: false });
    expect(findEventPayload(events, "toolProgress").talkEvent).toMatchObject({
      type: "tool.progress",
      final: true,
    });
  });

  it.each([
    {
      supportsSuppression: undefined,
      expectedOptions: { suppressResponse: true },
      expectedSuppress: false,
    },
    { supportsSuppression: false, expectedOptions: undefined, expectedSuppress: true },
  ])(
    "submits a final provider result when voice cancel aborts an active relay run ($supportsSuppression)",
    async ({ supportsSuppression, expectedOptions, expectedSuppress }) => {
      const abortEmbeddedRun = vi.fn();
      const backend = embeddedBackend(abortEmbeddedRun);
      const bridge = makeRelayTransport({
        supportsToolResultSuppression: supportsSuppression,
      });
      const provider: RealtimeVoiceProviderPlugin = createIdleRelayProvider(() => bridge);
      const { cancel, submit, abortController, broadcast, session } =
        await createAbortableRelayRunFixture(provider, { backend });

      const result = await steerCancel(session);
      void cancel("barge-in");

      expect(result).toMatchObject({
        ok: true,
        mode: "cancel",
        suppress: expectedSuppress,
        providerResult: { status: "cancelled", message: "Cancelled the active OpenClaw run." },
      });
      expect(abortEmbeddedRun).toHaveBeenCalledTimes(1);
      expect(bridge.submitToolResult).toHaveBeenCalledWith(
        "call-1",
        { status: "cancelled", message: "Cancelled the active OpenClaw run." },
        expectedOptions,
      );
      expect(abortController.signal.aborted).toBe(true);
      expect(broadcast).toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({ runId: "run-1", state: "aborted" }),
        expect.anything(),
      );

      void submit({ error: "aborted" });
      expect(bridge.submitToolResult).toHaveBeenCalledTimes(1);
    },
  );

  it("finalizes accepted cancel calls independently when another provider result rejects", async () => {
    const backend = embeddedBackend();
    const submitToolResult = vi
      .fn<RealtimeVoiceBridge["submitToolResult"]>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("second cancel rejected"));
    const { eventsOf, submit, session } = await createRunRelay({ submitToolResult }, { backend });
    await registerRun(session, "call-2", "run-1", "agent:main:main");

    await expect(steerCancel(session)).rejects.toThrow("second cancel rejected");

    expect(eventsOf("toolResult").filter(({ callId }) => callId === "call-1")).toHaveLength(1);
    expect(submit({ late: true })).toBeUndefined();
    expect(submitToolResult).toHaveBeenCalledTimes(2);

    await submitResult(session, "call-2", { retry: true });
    expect(submitToolResult.mock.calls.map((call) => call[0])).toEqual([
      "call-1",
      "call-2",
      "call-2",
    ]);
  });

  it("does not broadcast steering progress after the relay closes during provider acceptance", async () => {
    const backend = embeddedBackend();
    const accepted = createDeferred();
    const submitToolResult = vi.fn(() => accepted.promise);
    const { eventsOf, session } = await createRunRelay({ submitToolResult }, { backend });

    const steering = steerCancel(session);
    await vi.waitFor(() => expect(submitToolResult).toHaveBeenCalledTimes(1));
    void stopRelay(relayTarget(session));
    accepted.resolve();
    await steering;

    expect(eventsOf("toolProgress")).toHaveLength(0);
  });

  it.each([false, true])(
    "settles forced consult cancellation without losing delivery (native rejection: %s)",
    async (nativeRejects) => {
      vi.useFakeTimers();
      const abortEmbeddedRun = vi.fn();
      const backend = embeddedBackend(abortEmbeddedRun);
      let rejectNextSubmission = false;
      const fixture = await createRunRelay(
        {
          supportsToolResultContinuation: true,
          sendUserMessage: vi.fn(),
          submitToolResult: vi.fn(() => {
            if (!rejectNextSubmission) {
              return undefined;
            }
            rejectNextSubmission = false;
            return Promise.reject(new Error("provider cancellation rejected"));
          }),
        },
        { backend, register: false, forceAgentConsult: true },
      );
      const { bridge, captured, session, broadcastToConnIds } = fixture;
      captured.request?.onTranscript?.("user", "Can you check this?", true);
      await vi.advanceTimersByTimeAsync(250);
      const events = broadcastToConnIds.mock.calls.map(([, payload]) => ({ payload }));
      const forcedToolCall = findEventPayload(events, "toolCall", { forced: true });
      const callId = String(forcedToolCall.callId);
      if (nativeRejects) {
        consultCall(captured.request, "native-item", "native-call", "Can you check this?");
      }
      await registerRun(session, callId, "run-1", "agent:main:main");
      rejectNextSubmission = nativeRejects;
      const cancellation = steerCancel(session);
      if (nativeRejects) {
        await expect(cancellation).rejects.toThrow("provider cancellation rejected");
        await submitResult(session, callId, { result: "Here is the checked answer." });
        expect(bridge.submitToolResult).toHaveBeenLastCalledWith("native-call", DELIVERED_RESULT, {
          suppressResponse: true,
        });
        expect(bridge.sendUserMessage).toHaveBeenLastCalledWith(
          expect.stringContaining("Here is the checked answer."),
        );
      } else {
        expect(await cancellation).toMatchObject({
          ok: true,
          mode: "cancel",
          providerResult: { status: "cancelled", message: "Cancelled the active OpenClaw run." },
        });
        expect(abortEmbeddedRun).toHaveBeenCalledTimes(1);
        expect(bridge.submitToolResult).not.toHaveBeenCalled();
        const toolResult = findEventPayload(
          broadcastToConnIds.mock.calls.map(([, payload]) => ({ payload })),
          "toolResult",
          { callId },
        );
        expectRecordFields(toolResult, {
          relaySessionId: session.relaySessionId,
          type: "toolResult",
          callId,
        });
      }
    },
  );

  it.each(["late working", "queued final"] as const)(
    "terminally cancels forced %s",
    async (mode) => {
      const workingAccepted = createDeferred();
      const fixture = await createForcedConsultFixture(
        ["native-1"],
        mode === "queued final"
          ? { firstSubmission: workingAccepted.promise, supportsToolResultContinuation: true }
          : {},
      );
      const started = () =>
        fixture.events.filter(
          (entry) =>
            (entry.payload as { talkEvent?: { type?: string } }).talkEvent?.type === "turn.started",
        ).length;
      const final = mode === "queued final" ? fixture.submit({ answer: "stale" }) : undefined;
      void fixture.cancel("barge-in");
      const count = started();
      if (mode === "late working") {
        consultCall(fixture.bridgeRequest, "late-native-item", "native-2", "Can you check this?");
        await fixture.submit({ status: "working" }, { willContinue: true });
        expect(started()).toBe(count);
        expect(fixture.submitToolResult.mock.calls).toEqual([
          ["native-1", CANCELLED_RESULT, undefined],
        ]);
        expect(eventPayloads(fixture.events, "toolCall", "native-2")).toHaveLength(0);
        expect(
          findEventPayload(
            fixture.events,
            (p) =>
              p.type === "toolResult" &&
              p.callId === fixture.callId &&
              (p.talkEvent as { final?: boolean })?.final === true,
          ).talkEvent,
        ).toMatchObject({
          payload: { result: CANCELLED_RESULT, forced: true },
        });
      } else {
        workingAccepted.resolve();
        await final;
        expect(fixture.submitToolResult.mock.calls.map((call) => call[1])).toEqual([
          expect.objectContaining({ status: "working" }),
          CANCELLED_RESULT,
        ]);
        expect(fixture.submitToolResult.mock.calls[1]?.[2]).toBeUndefined();
        expect(eventPayloads(fixture.events, "toolResult", fixture.callId).length).toBeGreaterThan(
          0,
        );
      }
    },
  );

  it.each([
    ["status", false, false, "I'm not working on an active request right now."],
    ["status", true, false, undefined],
    ["cancel", false, true, "There is no active OpenClaw run to cancel."],
  ])(
    "routes idle %s (tools=%s, delegation=%s)",
    async (text, supportsToolCalls, handlesAgentConsult, reply) => {
      const captured = captureControlProvider(supportsToolCalls, handlesAgentConsult, true);
      const { provider, bridge } = captured;
      const session = await createRelay({
        context: { broadcastToConnIds: vi.fn() } as never,
        provider,
      });
      await registerRun(session, "call-1", "stale-run", "agent:main:main");

      const respond = vi.fn();
      expect(captured.request?.handleDelegationInput).toEqual(
        handlesAgentConsult ? expect.any(Function) : undefined,
      );
      if (handlesAgentConsult) {
        expect(captured.request?.handleDelegationInput?.("Check the weather.", respond)).toBe(
          "consult",
        );
        expect(captured.request?.handleDelegationInput?.(text, respond)).toBe("control");
      }
      captured.request?.onTranscript?.("user", text, true);

      await flushTalkRealtimeRelayVoiceWrites(relayTarget(session));
      await nextEventLoopTurn();
      if (reply) {
        expect(
          handlesAgentConsult ? respond : bridge.sendUserMessage,
        ).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reply));
      } else {
        expect(bridge.sendUserMessage).not.toHaveBeenCalled();
      }
      if (handlesAgentConsult) {
        expect(bridge.sendUserMessage).not.toHaveBeenCalled();
        const lateReply = vi.fn();
        const handleInput = captured.request?.handleDelegationInput;
        expect(handleInput?.(text, lateReply)).toBe("control");
        void stopRelay(relayTarget(session));
        expect(handleInput?.("Check another task.", lateReply)).toBe("control");
        await nextEventLoopTurn();
        expect(lateReply).not.toHaveBeenCalled();
      }
      expect(bridge.submitToolResult).not.toHaveBeenCalled();
    },
  );

  it.each(["client-stop", "provider-close", "provider-error", "explicit-abort"] as const)(
    "applies pending voice replacement policy when the relay ends via %s",
    async (ending) => {
      const close = vi.fn();
      const { captured, abortController, session } = await createRunRelay(
        { close },
        { voiceSelection: true },
      );
      const voiceChange = startRelayVoiceChange(session.relaySessionId);
      try {
        if (ending === "client-stop") {
          void stopRelay(relayTarget(session));
        } else if (ending === "explicit-abort") {
          const relay = relaySessions.get(session.relaySessionId);
          if (!relay) {
            throw new Error("Expected the active relay");
          }
          void closeRelaySession(relay, "completed", { disposition: "abort" });
        } else {
          if (ending === "provider-error") {
            captured.request?.onError?.(new Error("Provider connection failed"));
          }
          captured.request?.onClose?.(ending === "provider-error" ? "error" : "completed");
        }
        expect(close).toHaveBeenCalledExactlyOnceWith({
          disposition: ending === "explicit-abort" ? "abort" : "detach",
        });
        expect(abortController.signal.aborted).toBe(ending === "explicit-abort");
        expect(relaySessions.has(session.relaySessionId)).toBe(false);
        expect(() =>
          resolveTalkVoiceSession({
            kind: "client",
            connId: "conn-1",
            voiceSessionId: session.relaySessionId,
          }),
        ).toThrow("No active voice call");
        await voiceChange.completion;
        await expect(voiceChange.changing).resolves.toMatchObject({
          status: "applied",
          voice: "ember",
        });
      } finally {
        await voiceChange.cleanup();
      }
    },
  );

  it.each([
    {
      name: "expires",
      aborts: false,
      removes: true,
      close: (session: { relaySessionId: string }) => {
        const relay = relaySessions.get(session.relaySessionId);
        if (!relay) {
          throw new Error("expected active relay");
        }
        relay.expiresAtMs = Date.now() - 1;
        void transmitAudio(session, "AQI=");
      },
    },
    {
      name: "fails connection ownership",
      aborts: false,
      removes: false,
      close: (session: { relaySessionId: string }) => {
        void sendRelayAudio({
          ...relayTarget(session, "conn-other"),
          audioBase64: "AQI=",
        });
      },
    },
  ])(
    "settles relay control without crossing ownership when the relay $name",
    async ({ close, aborts, removes }) => {
      const fixture = await createAbortableRelayRunFixture();

      expect(() => close(fixture.session)).toThrow("Unknown realtime relay session");

      expect(fixture.abortController.signal.aborted).toBe(aborts);
      expect(fixture.broadcast).not.toHaveBeenCalled();
      expect(fixture.nodeSendToSession).not.toHaveBeenCalled();
      expect(relaySessions.has(fixture.session.relaySessionId)).toBe(!removes);
      if (!removes) {
        expect(() => transmitAudio(fixture.session, "AQI=")).not.toThrow();
        expect(fixture.abortController.signal.aborted).toBe(false);
      }
    },
  );

  it("fails closed when retained relay tool-call identities reach their hard cap", async () => {
    const close = vi.fn();
    const submitToolResult = vi.fn();
    const { session, captured, broadcastToConnIds } = await createMockRelay(
      makeRelayTransport({ submitToolResult, close }),
    );
    const retainedSession = relaySessions.get(session.relaySessionId);
    expect(retainedSession).toBeDefined();
    ensureActiveRelayTurnId(session.relaySessionId);
    const toolCallEventCount = () => mockEventPayloads(broadcastToConnIds, "toolCall").length;

    for (let index = 0; index < MAX_RELAY_TOOL_CALL_IDENTITIES; index += 1) {
      toolCall(captured.request, `item-${index}`, `call-${index}`, "lookup");
    }

    expect(relaySessions.has(session.relaySessionId)).toBe(true);
    expect(toolCallEventCount()).toBe(MAX_RELAY_TOOL_CALL_IDENTITIES);

    toolCall(captured.request, "item-overflow", "call-overflow", "lookup");

    expect(close).toHaveBeenCalledOnce();
    expect(relaySessions.has(session.relaySessionId)).toBe(false);
    expect(retainedSession?.toolCalls.has("call-overflow")).toBe(false);
    expect(toolCallEventCount()).toBe(MAX_RELAY_TOOL_CALL_IDENTITIES);
    expect(submitToolResult).not.toHaveBeenCalled();
    expect(mockEventPayloads(broadcastToConnIds, "error")).toHaveLength(1);

    toolCall(captured.request, "item-late", "call-late", "lookup");
    expect(close).toHaveBeenCalledOnce();

    expect(retainedSession?.toolCalls.has("call-late")).toBe(false);
    expect(toolCallEventCount()).toBe(MAX_RELAY_TOOL_CALL_IDENTITIES);
    expect(submitToolResult).not.toHaveBeenCalled();
    await expectDefined(retainedSession?.closing, "relay close").completion;
    expect(mockEventPayloads(broadcastToConnIds, "close")).toHaveLength(1);
  });

  it("does not emit continuity events after tool-call overflow closes the relay", async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const { session, captured, broadcastToConnIds } = await createMockRelay(
      makeRelayTransport({ close }),
      { forceAgentConsultOnFinalTranscript: true },
    );
    const retainedSession = relaySessions.get(session.relaySessionId);
    expect(
      retainedSession?.toolCalls.tryAdmit(
        Array.from({ length: MAX_RELAY_TOOL_CALL_IDENTITIES }, (_, index) => `call-${index}`),
      ),
    ).toBe(true);
    captured.request?.onTranscript?.("user", "check this", true);

    resetContinuity(captured.request);

    expect(close).toHaveBeenCalledOnce();
    expect(relaySessions.has(session.relaySessionId)).toBe(false);
    await expectDefined(retainedSession?.closing, "relay close").completion;
    const terminalTypes = broadcastToConnIds.mock.calls
      .map(([, payload]) =>
        typeof payload === "object" && payload !== null
          ? (payload as { type?: string }).type
          : undefined,
      )
      .filter((type) => type === "error" || type === "close" || type === "clear");
    expect(terminalTypes).toEqual(["error", "close"]);
  });
});
