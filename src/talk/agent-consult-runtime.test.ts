import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { RunEmbeddedAgentParams } from "../agents/embedded-agent-runner/run/params.js";
import { setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  emitTrustedDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import {
  GatewayDrainingError,
  getActiveGatewayRootWorkCount,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { MODEL_SELECTION_LOCKED_MESSAGE } from "../sessions/model-overrides.js";
import { runSessionMutation } from "../sessions/session-controller.lifecycle.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import {
  consultRealtimeVoiceAgent,
  consultRealtimeVoiceAgentInSessionRuntime,
} from "./agent-consult-runtime.js";
import {
  createOrResumeClientVoiceSession,
  registerClientVoiceConsultRun,
  resolveClientVoiceRunBinding,
} from "./client-voice-session.js";
import { clientVoiceSessionTesting } from "./client-voice-session.test-support.js";

type ForkSessionEntryFromParent =
  typeof import("../auto-reply/reply/session-fork.js").forkSessionEntryFromParent;

const forkSessionEntryFromParent = vi.hoisted(() => vi.fn<ForkSessionEntryFromParent>());

vi.mock("../auto-reply/reply/session-fork.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auto-reply/reply/session-fork.js")>();
  return {
    ...actual,
    forkSessionEntryFromParent,
  };
});

let state: OpenClawTestState;

async function setupConsultTestState() {
  const actual = await vi.importActual<typeof import("../auto-reply/reply/session-fork.js")>(
    "../auto-reply/reply/session-fork.js",
  );
  forkSessionEntryFromParent.mockImplementation(actual.forkSessionEntryFromParent);
  state = await createOpenClawTestState({ label: "talk-consult", layout: "state-only" });
}

async function teardownConsultTestState() {
  forkSessionEntryFromParent.mockReset();
  clientVoiceSessionTesting.reset();
  await state.cleanup();
}

function createAgentRuntime(payloads: unknown[] = [{ text: "Speak this." }]) {
  const sessionStore: Record<string, SessionEntry> = {};
  const runEmbeddedAgent = vi.fn(async (_params: RunEmbeddedAgentParams) => ({
    payloads,
    meta: {},
  }));
  const runCommandFromIngress = vi.fn<ConsultParams["agentRuntime"]["runCommandFromIngress"]>(
    async () => ({ payloads, meta: {} }) as never,
  );
  const prepareSessionEntryPatch = vi.fn<
    ConsultParams["agentRuntime"]["session"]["prepareSessionEntryPatch"]
  >(async (params) => {
    const existing = sessionStore[params.sessionKey] ?? params.fallbackEntry;
    if (!existing) {
      return null;
    }
    const patch = await params.prepare(
      { ...existing },
      { existingEntry: sessionStore[params.sessionKey] },
    );
    if (params.authority?.kind !== "host") {
      throw new Error("Expected host session authority");
    }
    params.authority.assertCurrent();
    if (!patch) {
      return existing;
    }
    const next = { ...existing, ...patch };
    sessionStore[params.sessionKey] = next;
    return next;
  });
  return {
    runtime: {
      resolveAgentDir: vi.fn(() => state.statePath("agent")),
      resolveAgentWorkspaceDir: vi.fn(() => state.statePath("workspace")),
      ensureAgentWorkspace: vi.fn(async () => {}),
      resolveAgentTimeoutMs: vi.fn(() => 30_000),
      session: {
        resolveStorePath: vi.fn(() => state.statePath("sessions.json")),
        getSessionEntry: ({ sessionKey }: { sessionKey: string }) => sessionStore[sessionKey],
        getSessionEntryAsync: async ({ sessionKey }: { sessionKey: string }) =>
          sessionStore[sessionKey],
        prepareSessionEntryPatch,
      },
      runEmbeddedAgent,
      runCommandFromIngress,
    },
    runEmbeddedAgent,
    runCommandFromIngress,
    sessionStore,
  };
}

type ConsultParams = Parameters<typeof consultRealtimeVoiceAgent>[0];
type TestRuntime = ReturnType<typeof createAgentRuntime>["runtime"];

function runConsult(
  runtime: TestRuntime,
  params: Partial<ConsultParams> = {},
  sessionRuntime = false,
  receipts: Parameters<typeof consultRealtimeVoiceAgentInSessionRuntime>[1] = {},
) {
  const consult = sessionRuntime
    ? (consultParams: ConsultParams) =>
        consultRealtimeVoiceAgentInSessionRuntime(consultParams, receipts)
    : consultRealtimeVoiceAgent;
  return consult({
    agentRuntime: runtime as never,
    cfg: {},
    logger: { warn: vi.fn() },
    messageProvider: "voice",
    lane: "voice",
    transcript: [],
    surface: "a live phone call",
    userLabel: "Caller",
    sessionKey: "voice:consult",
    runIdPrefix: "voice-consult",
    args: { question: "What should I say?" },
    ...params,
  });
}

function expectNoDispatch(runtime: TestRuntime) {
  expect(runtime.ensureAgentWorkspace).not.toHaveBeenCalled();
  expect(runtime.session.prepareSessionEntryPatch).not.toHaveBeenCalled();
  expect(runtime.runEmbeddedAgent).not.toHaveBeenCalled();
}

const requesterSessionKey = "agent:main:main";
const forkSessionKey = "agent:main:subagent:google-meet:meet-1";
const lockedEntry = { updatedAt: 1, agentHarnessId: "codex", modelSelectionLocked: true };
const forkConsult = (runtime: TestRuntime, params: Partial<ConsultParams> = {}) =>
  runConsult(runtime, {
    sessionKey: forkSessionKey,
    spawnedBy: requesterSessionKey,
    contextMode: "fork",
    messageProvider: "google-meet",
    lane: "google-meet",
    surface: "a private Google Meet",
    userLabel: "Participant",
    ...params,
  });

function requireEmbeddedAgentCall(
  runEmbeddedAgent: ReturnType<typeof createAgentRuntime>["runEmbeddedAgent"],
): RunEmbeddedAgentParams {
  return expectDefined(runEmbeddedAgent.mock.calls[0]?.[0], "embedded OpenClaw agent call");
}

function expectForkTarget(call: RunEmbeddedAgentParams, sessionId = call.sessionId) {
  expect(call.sessionFile).toBeUndefined();
  expect(call.spawnedBy).toBe(requesterSessionKey);
  expect(call.sessionTarget).toMatchObject({
    agentId: "main",
    sessionId,
    sessionKey: forkSessionKey,
    storePath: state.statePath("sessions.json"),
  });
}

describe("realtime voice agent consult runtime", () => {
  beforeEach(setupConsultTestState);
  afterEach(teardownConsultTestState);

  it("does not start a consult after its caller has closed", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    const controller = new AbortController();
    controller.abort(new Error("voice session closed"));

    await expect(runConsult(runtime, { abortSignal: controller.signal })).rejects.toThrow(
      "voice session closed",
    );
    expect(runEmbeddedAgent).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "waits for run registration and releases it after cancellation=%s",
    async (cancelled) => {
      const { runtime, runEmbeddedAgent } = createAgentRuntime();
      const entered = createDeferred();
      const release = createDeferred();
      const controller = new AbortController();
      const cleanup = vi.fn();
      const consult = runConsult(runtime, {
        abortSignal: controller.signal,
        onRunStarted: async () => {
          entered.resolve();
          await release.promise;
          return { cleanup };
        },
      });
      await entered.promise;
      expect(runEmbeddedAgent).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      if (cancelled) {
        controller.abort(new Error("voice session closed during registration"));
      }
      release.resolve();
      if (cancelled) {
        await expect(consult).rejects.toThrow("voice session closed during registration");
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
      } else {
        await expect(consult).resolves.toEqual({ text: "Speak this." });
        expect(runEmbeddedAgent).toHaveBeenCalledOnce();
      }
      expect(cleanup).toHaveBeenCalledOnce();
    },
  );

  it("retains the voice binding until delegated run completion", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    const started = createDeferred();
    const release = createDeferred();
    const voiceSessionId = await createOrResumeClientVoiceSession({
      agentId: "main",
      sessionKey: "agent:main:main",
      origin: "client",
      transcriptCapable: true,
      voiceSessionId: "voice-gpt-live",
    });
    let runId: string | undefined;
    runEmbeddedAgent.mockImplementationOnce(async (params) => {
      const binding = resolveClientVoiceRunBinding(params.runId);
      expect(binding).toMatchObject({
        agentId: "main",
        sessionKey: "agent:main:main",
        voiceSessionId,
      });
      started.resolve();
      await release.promise;
      emitTrustedDiagnosticEvent({
        type: "run.completed",
        runId: params.runId,
        durationMs: 5,
        outcome: "completed",
      });
      return { payloads: [{ text: "Done." }], meta: {} };
    });

    const consult = runConsult(runtime, {
      agentId: "main",
      sessionKey: "agent:main:main",
      messageProvider: "webchat",
      lane: "talk",
      onRunStarted: async (startedRun) => {
        runId = startedRun.runId;
        await registerClientVoiceConsultRun({
          agentId: "main",
          sessionKey: "agent:main:main",
          voiceSessionId,
          runId: startedRun.runId,
        });
      },
    });

    await started.promise;
    expect(runId).toEqual(expect.any(String));
    release.resolve();
    await expect(consult).resolves.toEqual({ text: "Done." });
    await waitForDiagnosticEventsDrained();
    expect(resolveClientVoiceRunBinding(runId)).toBeUndefined();
  });

  it("runs an embedded agent using the shared session and prompt contract", async () => {
    const { runtime, runEmbeddedAgent, sessionStore } = createAgentRuntime([
      setReplyPayloadMetadata({ text: "Earlier answer." }, { precedingInputAnswer: true }),
      { text: "Speak this." },
      { text: "Then this." },
    ]);

    const runOptions = {
      senderId: "+15550001234",
      senderIsOwner: true,
      toolsAllow: ["read"],
      toolBindings: { voice_call: { kind: "active-call", callId: "call-1" } },
      provider: "openai",
      model: "gpt-5.4",
      thinkLevel: "high",
      fastMode: true,
      timeoutMs: 10_000,
    } satisfies Partial<ConsultParams>;
    const result = await runConsult(runtime, {
      ...runOptions,
      cfg: { agents: { entries: { operator: {} } } },
      sessionKey: "voice:15550001234",
      runIdPrefix: "voice-realtime-consult:call-1",
      args: { question: "What should I say?", context: "Caller asked about PR #123." },
      transcript: [
        { role: "user", text: "Can you check this?" },
        { role: "assistant", text: "I'll verify." },
      ],
      assistantLabel: "Agent",
      questionSourceLabel: "caller",
    });

    expect(result).toEqual({ text: "Speak this.\n\nThen this." });
    const voiceSession = expectDefined(sessionStore["voice:15550001234"], "voice session");
    expect(voiceSession).toStrictEqual({
      createdAt: expect.any(Number),
      createdVia: "talk",
      sessionId: expect.any(String),
      updatedAt: expect.any(Number),
    });
    expect(voiceSession.createdAt).toBeGreaterThan(0);
    expect(voiceSession.sessionId).toMatch(/\S/u);
    expect(voiceSession.updatedAt).toBeGreaterThan(0);
    const call = requireEmbeddedAgentCall(runEmbeddedAgent);
    expect(call).toMatchObject({
      ...runOptions,
      sessionId: voiceSession.sessionId,
      sessionKey: "voice:15550001234",
      sandboxSessionKey: "agent:operator:voice:15550001234",
      agentId: "operator",
      messageProvider: "voice",
      lane: "voice",
    });
    expect(call.toolsAllow).toStrictEqual(runOptions.toolsAllow);
    expect(call.toolBindings).toStrictEqual(runOptions.toolBindings);
    expect(call.prompt).toBe(
      [
        "Live voice request from the caller during a live phone call.",
        "Act as the configured OpenClaw agent on behalf of this user. Use available tools when the request asks you to do work.",
        "When finished, return only the concise result the realtime voice agent should speak back.",
        "Report a security or approval block only when an actual tool result says so. Distinguish tool errors from permission denials; do not invent a blocked attempt. If a read-only call fails, correct the tool or arguments and continue when possible.",
        "Do not include markdown, tool logs, or private reasoning. Include citations only when the spoken answer needs them.",
        "Recent voice transcript for context:\nCaller: Can you check this?\nAgent: I'll verify.",
        "Additional realtime context:\nCaller asked about PR #123.",
        "User request:\nWhat should I say?",
      ].join("\n\n"),
    );
    expect(call.extraSystemPrompt).toBe(
      "You are the configured OpenClaw agent receiving delegated requests from a live voice bridge. Act on behalf of the user, use available tools when appropriate, and return a brief speakable result.",
    );
  });

  it("runs an agent-turn consult as a turn of the prepared consult session", async () => {
    const { runtime, runEmbeddedAgent, runCommandFromIngress, sessionStore } = createAgentRuntime([
      { text: "Passed it on." },
      { text: "Tool failed.", isError: true },
    ]);
    const toolBindings = { voice_call: { kind: "active-call", callId: "call-1" } };

    const result = await runConsult(runtime, {
      runner: "agent-turn",
      agentId: "estimator",
      sessionKey: "agent:estimator:voice:15550001234",
      senderId: "+15550001234",
      toolsAllow: ["read", "voice_call"],
      toolBindings,
      toolPolicyCeilingSessionKey: "agent:main:telegram:group:-100500",
      fastMode: true,
      timeoutMs: 9_500,
      args: { question: "Tell the engineer the slab is poured." },
    });

    expect(result).toEqual({ text: "Passed it on." });
    expect(runEmbeddedAgent).not.toHaveBeenCalled();
    expect(runtime.ensureAgentWorkspace).not.toHaveBeenCalled();
    const voiceSession = expectDefined(
      sessionStore["agent:estimator:voice:15550001234"],
      "voice session",
    );
    expect(voiceSession.sessionId).toMatch(/\S/u);
    const [turn, commandRuntime] = expectDefined(runCommandFromIngress.mock.calls[0], "agent turn");
    expect(turn).toStrictEqual({
      message: expect.stringContaining("User request:\nTell the engineer the slab is poured."),
      agentId: "estimator",
      sessionKey: "agent:estimator:voice:15550001234",
      messageProvider: "voice",
      runContext: {
        senderId: "+15550001234",
        accountId: undefined,
        currentChannelId: undefined,
        currentThreadTs: undefined,
      },
      workspaceDir: state.statePath("workspace"),
      senderIsOwner: false,
      allowModelOverride: false,
      provider: undefined,
      model: undefined,
      thinkingOnce: undefined,
      thinkingOnceClosest: true,
      fastMode: true,
      verboseOnce: "off",
      timeout: "10",
      runId: expect.stringMatching(/^voice-consult-/u),
      lane: "voice",
      extraSystemPrompt: expect.stringContaining("live voice bridge"),
      toolsAllow: ["read", "voice_call"],
      toolBindings,
      toolPolicyCeilingSessionKey: "agent:main:telegram:group:-100500",
      deliver: false,
      abortSignal: expect.any(AbortSignal),
    });
    expect(commandRuntime.exit).toEqual(expect.any(Function));
  });

  it("runs an agent-turn consult in its session's workspace and reply target, undelivered", async () => {
    const { runtime, runCommandFromIngress, sessionStore } = createAgentRuntime();
    sessionStore["voice:google-meet:meet-1"] = {
      sessionId: "call-session",
      spawnedBy: "agent:main:discord:channel:123",
      spawnedWorkspaceDir: "/work/project-b",
      delivery: normalizeSessionDeliveryState({
        context: {
          channel: "discord",
          to: "channel:123",
          accountId: "work",
          threadId: "thread-456",
        },
      }),
      updatedAt: 1,
    };

    await runConsult(runtime, { runner: "agent-turn", sessionKey: "voice:google-meet:meet-1" });

    const [turn] = expectDefined(runCommandFromIngress.mock.calls[0], "agent turn");
    expect(turn).toMatchObject({
      messageProvider: "discord",
      runContext: {
        accountId: "work",
        currentChannelId: "channel:123",
        currentThreadTs: "thread-456",
      },
      workspaceDir: "/work/project-b",
      verboseOnce: "off",
      deliver: false,
    });
    expect(turn).not.toHaveProperty("verbose");
  });

  it("cancels a running agent-turn consult when the caller hangs up", async () => {
    const { runtime, runCommandFromIngress } = createAgentRuntime();
    const started = createDeferred<AbortSignal>();
    runCommandFromIngress.mockImplementationOnce(async (opts) => {
      const signal = expectDefined(opts.abortSignal, "turn abort signal");
      started.resolve(signal);
      return await new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("turn aborted")), { once: true });
      });
    });
    const hangup = new AbortController();

    const consult = runConsult(runtime, { runner: "agent-turn", abortSignal: hangup.signal });
    const turnSignal = await started.promise;
    hangup.abort(new Error("call ended"));

    await expect(consult).rejects.toMatchObject({ name: "AbortError" });
    expect(turnSignal.aborted).toBe(true);
  });

  it("refuses embedded tool context adaptation on an agent-turn consult", async () => {
    const { runtime, runCommandFromIngress } = createAgentRuntime();

    await expect(
      runConsult(runtime, { runner: "agent-turn", prepareToolContext: () => ({}) }),
    ).rejects.toThrow("An agent-turn consult cannot adapt embedded tool context.");
    expect(runCommandFromIngress).not.toHaveBeenCalled();
  });

  it.each(["consult", "requester"])(
    "fails closed before forking or dispatching from a locked %s session",
    async (lockedSession) => {
      const { runtime, sessionStore } = createAgentRuntime();
      const requester = lockedSession === "requester";
      sessionStore[requester ? requesterSessionKey : "voice:locked"] = {
        ...lockedEntry,
        sessionId: requester ? "locked-requester" : "locked-session",
      };
      const consult = requester
        ? forkConsult(runtime, {
            sessionKey: "agent:main:subagent:google-meet:meet-locked",
          })
        : runConsult(runtime, { sessionKey: "voice:locked", provider: "openai", model: "gpt-5.4" });
      await expect(consult).rejects.toThrow(MODEL_SELECTION_LOCKED_MESSAGE);
      expect(forkSessionEntryFromParent).not.toHaveBeenCalled();
      expectNoDispatch(runtime);
    },
  );

  it("allows an independent consult when only the requester session is locked", async () => {
    const { runtime, runEmbeddedAgent, sessionStore } = createAgentRuntime();
    sessionStore[requesterSessionKey] = { ...lockedEntry, sessionId: "locked-requester" };

    await expect(
      forkConsult(runtime, {
        agentId: "meet-consult",
        sessionKey: "agent:meet-consult:subagent:google-meet:meet-independent",
      }),
    ).resolves.toEqual({ text: "Speak this." });
    expect(forkSessionEntryFromParent).not.toHaveBeenCalled();
    expect(requireEmbeddedAgentCall(runEmbeddedAgent).agentId).toBe("meet-consult");
  });

  it("fresh-checks archive state after a queued lifecycle mutation", async () => {
    const { runtime, runEmbeddedAgent, sessionStore } = createAgentRuntime();
    const sessionKey = "voice:archive-race";
    sessionStore[sessionKey] = { sessionId: "active-session", updatedAt: 1 };
    const mutationStarted = createDeferred();
    const releaseMutation = createDeferred();
    const mutation = runSessionMutation({
      scope: state.statePath("sessions.json"),
      identities: [sessionKey, "active-session"],
      run: async () => {
        mutationStarted.resolve();
        await releaseMutation.promise;
        const entry = sessionStore[sessionKey];
        if (entry) {
          entry.archivedAt = 2;
        }
      },
    });
    await mutationStarted.promise;

    const consult = runConsult(runtime, { sessionKey });
    await Promise.resolve();
    expect(runEmbeddedAgent).not.toHaveBeenCalled();

    releaseMutation.resolve();
    await mutation;
    await expect(consult).rejects.toThrow(
      'Session "voice:archive-race" is archived. Restore it before starting new work.',
    );
    expectNoDispatch(runtime);
  });

  it.each([
    { label: "cancellation", meta: { aborted: true }, errorName: "AbortError" },
    {
      label: "timeout",
      meta: {
        aborted: true,
        stopReason: "timeout",
        timeoutPhase: "provider",
        providerStarted: true,
      },
      errorName: "TimeoutError",
    },
  ])("preserves $label instead of speaking a partial result", async ({ meta, errorName }) => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    const cleanup = vi.fn();
    runEmbeddedAgent.mockResolvedValueOnce({ payloads: [{ text: "Partial answer." }], meta });

    const chatMediaDelivery = vi.fn();
    await expect(
      runConsult(runtime, { onRunStarted: () => ({ cleanup }) }, true, { chatMediaDelivery }),
    ).rejects.toMatchObject({
      name: errorName,
    });
    expect(chatMediaDelivery).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("returns a speakable fallback when the embedded agent has no visible text", async () => {
    const warn = vi.fn();
    const { runtime } = createAgentRuntime([
      setReplyPayloadMetadata({ text: "Earlier answer." }, { precedingInputAnswer: true }),
      { text: "hidden", isReasoning: true },
    ]);

    const result = await runConsult(runtime, {
      logger: { warn },
      fallbackText: "Let me verify that first.",
    });

    expect(result).toEqual({ text: "Let me verify that first." });
    expect(warn).toHaveBeenCalledWith(
      "[talk] agent consult produced no answer: agent returned no speakable text",
    );
  });

  const link = "[Open the report](file:///tmp/report.html)";
  const directive = "MEDIA:/tmp/chart.png";
  it.each([
    ["file link", link, link],
    ["padded", `  ${link}  `, link],
    ["directive", directive, directive],
    ["caption", `Chart\n${directive}`, `Chart\n${directive}`],
    ["plain", "Done", "Done"],
    ["omitted", undefined, "Fallback"],
    ["empty", "", "Fallback"],
    ["blank", "   ", "Fallback"],
  ])("preserves the ACP text projection without final media (%s)", async (_, text, expected) => {
    const { runtime } = createAgentRuntime([text === undefined ? {} : { text }]);
    await expect(
      runConsult(runtime, { fallbackText: "Fallback" }, true, {
        chatMediaDelivery: () => undefined,
      }),
    ).resolves.toEqual({ text: expected });
  });

  it("keeps hidden payloads out of an unfinalized reply with a receipt for another run", async () => {
    const { runtime } = createAgentRuntime([
      { text: "error", isError: true },
      { text: "reasoning", isReasoning: true },
      { text: "commentary", isCommentary: true },
      setReplyPayloadMetadata({ text: "Earlier" }, { precedingInputAnswer: true }),
      { text: link },
    ]);
    await expect(
      runConsult(runtime, {}, true, {
        chatMediaDelivery: (runId) => (runId === "earlier" ? "complete" : undefined),
      }),
    ).resolves.toEqual({ text: link });
  });

  it("returns the yield before reading a media receipt", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    runEmbeddedAgent.mockResolvedValueOnce({
      payloads: [{ text: link }],
      meta: { yielded: true, yieldAcknowledgment: "Working" },
    });
    const chatMediaDelivery = vi.fn();
    await expect(runConsult(runtime, {}, true, { chatMediaDelivery })).resolves.toEqual({
      text: "Working",
      yielded: true,
    });
    expect(chatMediaDelivery).not.toHaveBeenCalled();
  });

  it("speaks the caption without the media directive", async () => {
    const { runtime } = createAgentRuntime([{ text: "Here is the chart.\nMEDIA:/tmp/chart.png" }]);
    await expect(
      runConsult(runtime, {}, true, { chatMediaDelivery: () => "none" }),
    ).resolves.toEqual({ text: "Here is the chart." });
  });

  it("returns standalone consult replies unchanged", async () => {
    for (const text of ["[Open the report](file:///tmp/report.html)", "MEDIA:/tmp/chart.png"]) {
      const warn = vi.fn();
      const { runtime } = createAgentRuntime([{ text }]);
      await expect(runConsult(runtime, { logger: { warn } })).resolves.toEqual({ text });
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it("acknowledges a media-only Talk reply only when the chat attachment was delivered", async () => {
    const warn = vi.fn();
    const delivered = createAgentRuntime([{ text: "MEDIA:/tmp/chart.png" }]);
    const deliveredRuns: string[] = [];
    delivered.runtime.runEmbeddedAgent.mockImplementationOnce(async (runParams) => {
      deliveredRuns.push(runParams.runId);
      return { payloads: [{ text: "", mediaUrls: ["/tmp/chart.png"] }], meta: { durationMs: 0 } };
    });
    await expect(
      runConsult(delivered.runtime, { logger: { warn } }, true, {
        chatMediaDelivery: (runId) => (deliveredRuns.includes(runId) ? "complete" : undefined),
      }),
    ).resolves.toEqual({ text: "I've put it in the chat." });
    expect(warn).not.toHaveBeenCalled();

    const partial = createAgentRuntime([{ text: "MEDIA:/tmp/a.png\nMEDIA:/tmp/b.png" }]);
    await expect(
      runConsult(partial.runtime, { logger: { warn } }, true, {
        chatMediaDelivery: () => "partial",
      }),
    ).resolves.toEqual({
      text: "I've put part of it in the chat, but some of it couldn't be attached.",
    });
    expect(warn).not.toHaveBeenCalled();

    const failed = createAgentRuntime([{ text: "MEDIA:/tmp/missing.png" }]);
    await expect(
      runConsult(failed.runtime, { logger: { warn } }, true, {
        chatMediaDelivery: () => "none",
      }),
    ).resolves.toEqual({
      text: "I couldn't find an answer to that.",
    });
    expect(warn).toHaveBeenCalledWith(
      "[talk] agent consult produced no answer: agent returned no speakable text",
    );
  });

  it("tells the caller there is no answer when no fallback is configured", async () => {
    const { runtime } = createAgentRuntime([{ text: "hidden", isReasoning: true }]);

    await expect(runConsult(runtime, { logger: { warn: vi.fn() } })).resolves.toEqual({
      text: "I couldn't find an answer to that.",
    });
  });

  it("returns a yielded acknowledgement immediately without waiting for a visible final", async () => {
    const warn = vi.fn();
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    runEmbeddedAgent.mockResolvedValueOnce({
      payloads: [],
      meta: { yielded: true, yieldAcknowledgment: "  Working on it.   I will report back.  " },
    });

    const result = await runConsult(runtime, { logger: { warn } });

    expect(result).toEqual({ text: "Working on it. I will report back.", yielded: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it("forks requester context and inherits its required creator isolation", async () => {
    const { runtime, runEmbeddedAgent, sessionStore } = createAgentRuntime();
    const parentEntry: SessionEntry = {
      sessionId: "parent-session",
      createdActor: { type: "human", source: "profile", id: "profile-required" },
      sandbox: "required",
      updatedAt: 1,
    };
    sessionStore[requesterSessionKey] = parentEntry;
    forkSessionEntryFromParent.mockImplementation(async (params) => {
      const fork = { sessionId: "forked-session", sessionFile: state.statePath("forked.jsonl") };
      const sessionEntry: SessionEntry = {
        ...(params.fallbackEntry ?? { sessionId: "", updatedAt: Date.now() }),
        ...params.entryPatch?.forked,
        sessionId: fork.sessionId,
        forkedFromParent: true,
      };
      sessionStore[params.sessionKey] = sessionEntry;
      return {
        status: "forked" as const,
        fork,
        parentEntry,
        sessionEntry,
        decision: { status: "fork", maxTokens: 100_000 },
      };
    });

    await forkConsult(runtime);

    const forkedEntry = expectDefined(sessionStore[forkSessionKey], "forked voice session");
    expect(forkedEntry).toStrictEqual({
      sessionId: "forked-session",
      spawnedBy: "agent:main:main",
      spawnedBySessionId: "parent-session",
      parentSessionLifecycleRevision: undefined,
      spawnedBySenderIsOwner: false,
      forkedFromParent: true,
      createdVia: "talk",
      createdActor: { type: "human", source: "profile", id: "profile-required" },
      sandbox: "required",
      createdAt: forkedEntry.createdAt,
      updatedAt: forkedEntry.updatedAt,
    });
    expect(forkedEntry.updatedAt).toEqual(expect.any(Number));
    expect(forkedEntry.updatedAt).toBeGreaterThan(0);
    const call = requireEmbeddedAgentCall(runEmbeddedAgent);
    expect(call.sessionId).toBe("forked-session");
    expectForkTarget(call, "forked-session");
  });

  it("falls back to a fresh isolated consult session when requester context is too large", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    const warn = vi.fn();
    forkSessionEntryFromParent.mockImplementation(async (params) => ({
      status: "skipped",
      reason: "decision-skip",
      sessionEntry: { ...params.fallbackEntry, sessionId: "", updatedAt: Date.now() },
      decision: {
        status: "skip",
        reason: "parent-too-large",
        maxTokens: 100_000,
        parentTokens: 150_000,
        message:
          "Parent context is too large to fork (150000/100000 tokens); starting with isolated context instead.",
      },
    }));

    await forkConsult(runtime, { logger: { warn } });

    expect(warn).toHaveBeenCalledWith(
      "[talk] Parent context is too large to fork (150000/100000 tokens); starting with isolated context instead.",
    );
    const call = requireEmbeddedAgentCall(runEmbeddedAgent);
    expect(call.sessionId).toMatch(/\S/u);
    expectForkTarget(call);
  });

  it("reuses current call permissions and delivery without enabling owner trace", async () => {
    const { runtime, runEmbeddedAgent, sessionStore } = createAgentRuntime();
    sessionStore["voice:google-meet:meet-1"] = {
      sessionId: "call-session",
      permissionMode: "workspace",
      toolOverrides: { webSearch: false },
      delivery: normalizeSessionDeliveryState({
        context: {
          channel: "discord",
          to: "channel:123",
          accountId: "default",
          threadId: "thread-456",
        },
      }),
      updatedAt: 1,
    };

    await runConsult(runtime, { sessionKey: "voice:google-meet:meet-1", senderIsOwner: true });

    const call = requireEmbeddedAgentCall(runEmbeddedAgent);
    expect(call).toMatchObject({
      sessionId: "call-session",
      sessionKey: "voice:google-meet:meet-1",
      messageProvider: "discord",
      agentAccountId: "default",
      messageTo: "channel:123",
      messageThreadId: "thread-456",
      currentChannelId: "channel:123",
      currentThreadTs: "thread-456",
      permissionMode: "workspace",
      toolOverrides: { webSearch: false },
      traceAuthorized: false,
    });
  });

  it("keeps the high voice default for plugin bridges even when the parent chat sets thinking", async () => {
    const bridge = createAgentRuntime();
    const sessionKey = "agent:main:bridge-thinking";
    bridge.sessionStore[sessionKey] = {
      sessionId: "bridge-thinking",
      updatedAt: 1,
      thinkingLevel: "low",
    };
    await runConsult(bridge.runtime, { agentId: "main", sessionKey });
    expect(requireEmbeddedAgentCall(bridge.runEmbeddedAgent).thinkLevel).toBe("high");
  });

  it("leaves the lock to the session runtime while preserving the high voice default", async () => {
    const sessionKey = "agent:main:session-runtime";
    const bridge = createAgentRuntime();
    bridge.sessionStore[sessionKey] = { ...lockedEntry, sessionId: "locked-bridge" };
    const legacyOptions = { dispatchesInSessionRuntime: true, agentId: "main", sessionKey };
    await expect(runConsult(bridge.runtime, legacyOptions)).rejects.toThrow(/locked/i);
    expect(bridge.runEmbeddedAgent).not.toHaveBeenCalled();

    const session = createAgentRuntime();
    session.sessionStore[sessionKey] = { ...lockedEntry, sessionId: "locked-session" };
    await expect(
      runConsult(
        session.runtime,
        {
          agentId: "main",
          sessionKey,
        },
        true,
      ),
    ).resolves.toEqual({ text: "Speak this." });
    expect(requireEmbeddedAgentCall(session.runEmbeddedAgent).thinkLevel).toBe("high");

    const plain = createAgentRuntime();
    await runConsult(plain.runtime, { agentId: "main", sessionKey: "agent:main:bridge" });
    expect(requireEmbeddedAgentCall(plain.runEmbeddedAgent).thinkLevel).toBe("high");

    await expect(
      runConsult(
        createAgentRuntime().runtime,
        {
          agentId: "main",
          sessionKey: "agent:main:override",
          provider: "openai",
        },
        true,
      ),
    ).rejects.toThrow("Session-runtime consults use the session's own model selection");
  });

  it.each([
    ["a caller listed in commands.ownerAllowFrom", "facetime:owner@example.com", true],
    ["an allowed caller not listed there", "facetime:guest@example.com", false],
  ])("decides owner from the sender for %s", async (_name, senderId, owner) => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();

    await runConsult(runtime, {
      cfg: { commands: { ownerAllowFrom: ["facetime:owner@example.com", "+15550001111"] } },
      senderId,
    });

    expect(requireEmbeddedAgentCall(runEmbeddedAgent)).toMatchObject({
      senderId,
      senderIsOwner: owner,
    });
  });
});

describe("realtime voice agent consult root admission", () => {
  beforeEach(async () => {
    await setupConsultTestState();
    resetGatewayWorkAdmission();
  });
  afterEach(async () => {
    resetGatewayWorkAdmission();
    await teardownConsultTestState();
  });

  it("consults under a fresh root after the calling bridge's root released", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    const bridgeRoot = tryBeginGatewayRootWorkAdmission("facetime:plugin-service");
    expect(bridgeRoot).not.toBeNull();
    const start = createDeferred();
    let consult: ReturnType<typeof runConsult> | undefined;
    await bridgeRoot!.run(async () => {
      consult = (async () => {
        await start.promise;
        return runConsult(runtime);
      })();
    });
    bridgeRoot!.release();
    start.resolve();

    await expect(consult).resolves.toEqual({ text: "Speak this." });
    expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it("counts once under a live caller root", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    const started = createDeferred();
    const release = createDeferred();
    runEmbeddedAgent.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return { payloads: [{ text: "Done." }], meta: {} };
    });
    const talkRoot = tryBeginGatewayRootWorkAdmission("talk-agent-consult");
    expect(talkRoot).not.toBeNull();
    let consult: ReturnType<typeof runConsult> | undefined;
    await talkRoot!.run(async () => {
      consult = runConsult(runtime);
      await started.promise;
      expect(getActiveGatewayRootWorkCount()).toBe(1);
    });
    release.resolve();
    await expect(consult).resolves.toEqual({ text: "Done." });
    talkRoot!.release();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it("refuses a consult while the gateway is genuinely draining", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    markGatewayRestartDraining();
    try {
      await expect(runConsult(runtime)).rejects.toThrowError(GatewayDrainingError);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
    } finally {
      resetGatewayWorkAdmission();
    }
    expect(runEmbeddedAgent).not.toHaveBeenCalled();
  });

  it("releases the consultation root after a failed run", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    runEmbeddedAgent.mockImplementationOnce(async () => {
      throw new Error("provider exploded");
    });
    await expect(runConsult(runtime)).rejects.toThrow("provider exploded");
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it("releases the consultation root after cancellation", async () => {
    const { runtime } = createAgentRuntime();
    const controller = new AbortController();
    const entered = createDeferred();
    const release = createDeferred();
    const consult = runConsult(runtime, {
      abortSignal: controller.signal,
      onRunStarted: async () => {
        entered.resolve();
        await release.promise;
        return { cleanup: () => {} };
      },
    });
    await entered.promise;
    controller.abort(new Error("voice session closed"));
    release.resolve();
    await expect(consult).rejects.toThrow("voice session closed");
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });
});
