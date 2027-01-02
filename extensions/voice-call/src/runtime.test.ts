import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import { resetPluginRuntimeStateForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { awaitGateBeforeSettlement } from "openclaw/plugin-sdk/test-fixtures";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { VoiceCallConfig } from "./config.js";
import type { VoiceCallProvider } from "./providers/base.js";
import type { guardedJsonApiRequest } from "./providers/shared/guarded-json-api.js";
import {
  createMockSessionRuntime,
  registerFastContextMemoryProvider,
} from "./runtime.fast-context.test-support.js";
import { createExternalProviderConfig, createVoiceCallBaseConfig } from "./test-fixtures.js";
import type { CallRecord } from "./types.js";
import type { RealtimeCallHandler } from "./webhook/realtime-handler.js";
import { StreamDisconnectGrace } from "./webhook/stream-disconnect-grace.js";

const mocks = vi.hoisted(() => ({
  managerInitialize: vi.fn<(provider: VoiceCallProvider, webhookUrl: string) => Promise<void>>(),
  carrierRequest: vi.fn<typeof guardedJsonApiRequest>(),
  managerStop: vi.fn(),
  managerGetCall: vi.fn(),
  webhookStart: vi.fn(),
  webhookStop: vi.fn(),
  webhookSetRealtimeHandler: vi.fn(),
  webhookGetRealtimeHandler: vi.fn(),
  webhookGetMediaStreamHandler: vi.fn(),
  webhookGetStreamDisconnectLifecycle: vi.fn(),
  webhookCtorArgs: [] as unknown[][],
  realtimeHandlerCtorArgs: [] as ConstructorParameters<typeof RealtimeCallHandler>[],
  realtimeHandlerRegisterToolHandler: vi.fn<RealtimeCallHandler["registerToolHandler"]>(),
  realtimeHandlerSetPublicUrl: vi.fn(),
  resolveConfiguredRealtimeVoiceProviderAsync: vi.fn(),
  resolveRealtimeFastContextConsult: vi.fn(),
  actualRealtimeFastContextConsult: undefined as
    | typeof import("openclaw/plugin-sdk/realtime-voice").resolveRealtimeVoiceFastContextConsult
    | undefined,
  startTunnel: vi.fn(),
  setupTailscaleExposure: vi.fn(),
  cleanupTailscaleExposure: vi.fn(),
}));

vi.mock("./providers/shared/guarded-json-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/shared/guarded-json-api.js")>()),
  guardedJsonApiRequest: mocks.carrierRequest,
}));

// mock-isolation: Runtime wiring tests must not open the call store or start real call timers.
vi.mock("./manager.js", () => ({
  CallManager: class {
    initialize = mocks.managerInitialize;
    stop = mocks.managerStop;
    getCall = mocks.managerGetCall;
  },
}));

vi.mock("./webhook.js", () => ({
  VoiceCallWebhookServer: class {
    constructor(...args: unknown[]) {
      mocks.webhookCtorArgs.push(args);
    }
    start = mocks.webhookStart;
    stop = mocks.webhookStop;
    setRealtimeHandler = mocks.webhookSetRealtimeHandler;
    getRealtimeHandler = mocks.webhookGetRealtimeHandler;
    getMediaStreamHandler = mocks.webhookGetMediaStreamHandler;
    getStreamDisconnectLifecycle = mocks.webhookGetStreamDisconnectLifecycle;
  },
}));

// mock-isolation: Keep provider registration and credential state outside runtime tests.
vi.mock("./realtime-voice.runtime.js", () => ({
  resolveConfiguredRealtimeVoiceProviderAsync: mocks.resolveConfiguredRealtimeVoiceProviderAsync,
}));

vi.mock("openclaw/plugin-sdk/realtime-voice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/realtime-voice")>();
  mocks.actualRealtimeFastContextConsult = actual.resolveRealtimeVoiceFastContextConsult;
  return {
    ...actual,
    resolveRealtimeVoiceFastContextConsult: mocks.resolveRealtimeFastContextConsult,
  };
});

// mock-isolation: Inspect handler wiring without starting realtime transport.
vi.mock("./webhook/realtime-handler.js", () => ({
  RealtimeCallHandler: class {
    constructor(...args: ConstructorParameters<typeof RealtimeCallHandler>) {
      mocks.realtimeHandlerCtorArgs.push(args);
    }
    registerToolHandler = mocks.realtimeHandlerRegisterToolHandler;
    setPublicUrl = mocks.realtimeHandlerSetPublicUrl;
  },
}));

vi.mock("./tunnel.js", () => ({
  startTunnel: mocks.startTunnel,
}));

vi.mock("./webhook/tailscale.js", () => ({
  setupTailscaleExposure: mocks.setupTailscaleExposure,
  cleanupTailscaleExposure: mocks.cleanupTailscaleExposure,
}));

import { createVoiceCallRuntime } from "./runtime.js";

const createBaseConfig = () => createVoiceCallBaseConfig({ tunnelProvider: "ngrok" });

function createRuntime(options: Partial<Parameters<typeof createVoiceCallRuntime>[0]> = {}) {
  return createVoiceCallRuntime({
    scheduler: createTestPluginServiceScheduler(),
    config: createBaseConfig(),
    coreConfig: {},
    agentRuntime: {} as never,
    ...options,
  });
}

function setConsultCall(overrides: Record<string, unknown> = {}) {
  mocks.managerGetCall.mockReturnValue({
    callId: "call-1",
    agentId: "main",
    direction: "inbound",
    from: "+15550001234",
    to: "+15550009999",
    transcript: [],
    ...overrides,
  });
}

function createConsultRuntime<T>(runAgentTurn: T, sessionStore: Record<string, unknown> = {}) {
  return {
    defaults: { provider: "openai", model: "gpt-5.4" },
    resolveAgentDir: vi.fn(() => "/tmp/agent"),
    resolveAgentWorkspaceDir: vi.fn(() => "/tmp/workspace"),
    resolveAgentIdentity: vi.fn(),
    resolveThinkingDefault: vi.fn(() => "high"),
    resolveAgentTimeoutMs: vi.fn(() => 30_000),
    ensureAgentWorkspace: vi.fn(async () => {}),
    session: createMockSessionRuntime(sessionStore),
    runEmbeddedAgent: vi.fn(),
    runCommandFromIngress: runAgentTurn,
  };
}

function answeringAgent(text: string) {
  type Agent = Parameters<
    typeof createVoiceCallRuntime
  >[0]["agentRuntime"]["runCommandFromIngress"];
  return vi.fn(async (_params: Parameters<Agent>[0]) => ({ payloads: [{ text }], meta: {} }));
}

function consultParamsFrom(agent: ReturnType<typeof answeringAgent>) {
  return expectDefined(agent.mock.calls.at(0), "consult call")[0];
}

function createRealtimeConfig(
  realtime: Partial<VoiceCallConfig["realtime"]> = {},
  overrides: Partial<VoiceCallConfig> = {},
) {
  const config = createBaseConfig();
  return { ...config, ...overrides, realtime: { ...config.realtime, enabled: true, ...realtime } };
}

function fastContextConfig(timeoutMs: number): VoiceCallConfig["realtime"]["fastContext"] {
  return { enabled: true, timeoutMs, maxResults: 2, sources: ["memory"], fallbackToConsult: false };
}

const customTool: VoiceCallConfig["realtime"]["tools"][number] = {
  type: "function",
  name: "custom_tool",
  description: "Custom tool",
  parameters: { type: "object", properties: {} },
};

function expectIncludes(value: unknown, ...parts: string[]) {
  for (const part of parts) {
    expect(value).toContain(part);
  }
}

const realtimeArgs = () => expectDefined(mocks.realtimeHandlerCtorArgs[0], "realtime handler");

async function startConsult(
  config: VoiceCallConfig,
  agentRuntime: ReturnType<typeof createConsultRuntime>,
  coreConfig: OpenClawConfig = {},
) {
  await createRuntime({ config, agentRuntime: agentRuntime as never, coreConfig });
  const [name, handler] = expectDefined(
    mocks.realtimeHandlerRegisterToolHandler.mock.calls.at(0),
    "realtime tool handler registration call",
  );
  expect(name).toBe("openclaw_agent_consult");
  return handler;
}

describe("createVoiceCallRuntime lifecycle", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.webhookStart.mockResolvedValue("http://127.0.0.1:3334/voice/webhook");
    mocks.webhookGetRealtimeHandler.mockReturnValue({
      setPublicUrl: mocks.realtimeHandlerSetPublicUrl,
    });
    const streamDisconnectLifecycle = new StreamDisconnectGrace(() => {});
    mocks.webhookGetStreamDisconnectLifecycle.mockReturnValue(streamDisconnectLifecycle);
    onTestFinished(() => streamDisconnectLifecycle.close());
    mocks.webhookCtorArgs.length = 0;
    mocks.realtimeHandlerCtorArgs.length = 0;
    mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReturnValue({
      provider: { id: "openai" },
      providerConfig: { model: "gpt-realtime" },
    });
    mocks.resolveRealtimeFastContextConsult.mockResolvedValue({ handled: false });
    mocks.startTunnel.mockResolvedValue(null);
    mocks.setupTailscaleExposure.mockResolvedValue(null);
  });

  it("explains the missing phone-call owner before provisioning a runtime", async () => {
    await expect(
      createRuntime({
        coreConfig: {
          agents: { ownership: "explicit", entries: { operator: {}, support: {} } },
        },
      }),
    ).rejects.toThrow("Set plugins.entries.voice-call.config.agentId to a configured agent ID.");
    expect(mocks.webhookCtorArgs).toHaveLength(0);
    expect(mocks.managerInitialize).not.toHaveBeenCalled();
    expect(mocks.startTunnel).not.toHaveBeenCalled();
  });

  it.each<{ name: string; coreConfig: OpenClawConfig; agentId?: string }>([
    { name: "sole named agent", coreConfig: { agents: { entries: { operator: {} } } } },
    {
      name: "explicit fleet owner",
      coreConfig: {
        agents: { ownership: "explicit", entries: { support: {}, operator: {} } },
      },
      agentId: "OPERATOR",
    },
  ])("preserves the $name for phone-call startup", async ({ coreConfig, agentId }) => {
    const runtime = await createRuntime({
      config: { ...createBaseConfig(), agentId },
      coreConfig,
    });
    expect(runtime.config.agentId).toBe("operator");
    await runtime.stop();
  });

  it("cleans up tunnel, tailscale, and webhook server when init fails after start", async () => {
    const tunnelStop = vi.fn().mockResolvedValue(undefined);
    mocks.startTunnel.mockResolvedValue({
      publicUrl: "https://public.example:8443/voice/webhook",
      stop: tunnelStop,
    });
    mocks.managerInitialize.mockRejectedValue(new Error("init failed"));

    await expect(createRuntime()).rejects.toThrow("init failed");

    expect(tunnelStop).toHaveBeenCalledTimes(1);
    expect(mocks.cleanupTailscaleExposure).toHaveBeenCalledTimes(1);
    expect(mocks.webhookStop).toHaveBeenCalledTimes(1);
  });

  it("returns an idempotent stop handler", async () => {
    const tunnelStop = vi.fn().mockResolvedValue(undefined);
    const webhookStopped = createDeferred<void>();
    mocks.webhookStop.mockReturnValue(webhookStopped.promise);
    mocks.startTunnel.mockResolvedValue({
      publicUrl: "https://public.example/voice/webhook",
      stop: tunnelStop,
    });

    const runtime = await createRuntime();

    const firstStop = runtime.stop();
    const secondStop = runtime.stop();
    let stopped = false;
    void secondStop.then(() => {
      stopped = true;
    });

    expect(secondStop).toBe(firstStop);
    await vi.waitFor(() => expect(mocks.webhookStop).toHaveBeenCalledTimes(1));
    expect(stopped).toBe(false);
    expect(mocks.managerStop).not.toHaveBeenCalled();

    webhookStopped.resolve();
    await firstStop;
    expect(stopped).toBe(true);
    expect(mocks.managerStop).toHaveBeenCalledOnce();

    expect(tunnelStop).toHaveBeenCalledTimes(1);
    expect(mocks.cleanupTailscaleExposure).toHaveBeenCalledTimes(1);
    expect(mocks.webhookStop).toHaveBeenCalledTimes(1);
  });

  it("drains the manager after transport cleanup fails and preserves the first error", async () => {
    const transportFailure = new Error("webhook shutdown failed");
    const drain = createDeferred<void>();
    mocks.webhookStop.mockRejectedValue(transportFailure);
    mocks.managerStop.mockReturnValue(drain.promise);
    const runtime = await createRuntime();
    let settled = false;
    const stopped = runtime.stop().catch((error: unknown) => {
      settled = true;
      return error;
    });
    await vi.waitFor(() => expect(mocks.managerStop).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    drain.reject(new Error("manager drain failed"));
    expect(await stopped).toBe(transportFailure);
  });

  it("builds realtime instructions for the agent frozen on each call", async () => {
    const config = createRealtimeConfig(
      {
        agentContext: {
          enabled: true,
          maxChars: 6000,
          includeIdentity: true,
          includeWorkspaceFiles: false,
          files: ["SOUL.md"],
        },
      },
      { agentId: "operator" },
    );
    const coreConfig: OpenClawConfig = {
      agents: {
        entries: {
          operator: { identity: { name: "Main Voice" } },
          support: { identity: { name: "Support Voice" } },
        },
      },
    };
    const runtime = await createRuntime({ config, coreConfig });
    expect(mocks.webhookCtorArgs[0]?.[4]).toBe(coreConfig);

    const resolveCallRegistration = realtimeArgs()[2];
    expect(mocks.resolveConfiguredRealtimeVoiceProviderAsync).not.toHaveBeenCalled();
    expect(runtime.config.agentId).toBe("operator");
    const register = (agentId?: string, metadata?: CallRecord["metadata"]) =>
      resolveCallRegistration({
        callId: "call-1",
        provider: "mock",
        direction: "outbound",
        state: "active",
        from: "+15550001111",
        to: "+15550002222",
        startedAt: 0,
        transcript: [],
        processedEventIds: [],
        agentId,
        metadata,
        sessionKey: "agent:operator:voice:unowned",
      });
    await expect(register()).rejects.toThrow("no recorded agent owner");
    expect(mocks.resolveConfiguredRealtimeVoiceProviderAsync).not.toHaveBeenCalled();
    const defaultRegistration = await register("operator");
    expect(defaultRegistration.agentId).toBe("operator");
    expect(defaultRegistration.instructions).toContain("- Name: Main Voice");
    const briefRegistration = await register("operator", {
      brief: { task: "Arrange a plumber visit", approvals: "No paid work" },
    });
    expectIncludes(briefRegistration.instructions, "Arrange a plumber visit", "No paid work");
    expect(defaultRegistration.instructions).not.toContain("Arrange a plumber visit");

    const supportRegistration = await register("support");
    expect(supportRegistration.agentId).toBe("support");
    expect(supportRegistration.instructions).toContain("- Name: Support Voice");
    expect(supportRegistration.instructions).not.toContain("Main Voice");

    const unknownRegistration = await register("unknown");
    expect(unknownRegistration.instructions).not.toContain("Configured identity:");
    expect(unknownRegistration.instructions.match(/Agent context:/g)).toHaveLength(1);
  });

  it.each([
    ["twilio", undefined],
    ["telnyx", undefined],
    ["plivo", undefined],
    ["twilio", "http://127.0.0.1:3334/voice/webhook"],
  ] as const)("fails closed for %s with a local-only webhook (%s)", async (provider, publicUrl) => {
    await expect(
      createRuntime({
        config: createExternalProviderConfig({ provider, publicUrl }),
      }),
    ).rejects.toThrow(`${provider} requires a publicly reachable webhook URL`);
    expect(mocks.webhookStop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["twilio", 17_000, 17],
    ["telnyx", 17_000, 17],
    ["plivo", 17_000, 17],
    ["twilio", 30_000, 30],
    ["telnyx", 30_000, 30],
    ["twilio", 500, 1],
    ["telnyx", 500, 5],
    ["twilio", 601_000, 600],
    ["telnyx", 601_000, 600],
  ] as const)("sends the configured ring timeout to %s (%i ms)", async (provider, ms, seconds) => {
    const publicUrl = "https://voice.example.com/voice/webhook";
    const config = createExternalProviderConfig({ provider, publicUrl });
    config.ringTimeoutMs = ms;
    const warn = vi.fn();
    const runtime = await createRuntime({
      config,
      logger: { info: vi.fn(), warn, error: vi.fn() },
    });
    onTestFinished(() => runtime.stop());
    const [carrier] = expectDefined(mocks.managerInitialize.mock.calls.at(-1), "provider");
    mocks.carrierRequest.mockResolvedValue({
      sid: "test",
      data: { call_control_id: "test" },
      request_uuid: "test",
    });
    await carrier.initiateCall({
      callId: "ring",
      from: "+15550001234",
      to: "+15550005678",
      webhookUrl: publicUrl,
    });
    const [{ body }] = expectDefined(mocks.carrierRequest.mock.calls.at(-1), "outbound call");
    if (provider === "twilio") {
      expect(body instanceof URLSearchParams && body.get("Timeout")).toBe(String(seconds));
    } else {
      expect(body).toMatchObject({
        [provider === "plivo" ? "hangup_on_ring" : "timeout_secs"]: seconds,
      });
    }
    if (seconds * 1000 !== ms) {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("ringTimeoutMs"));
    }
  });

  it("records outbound Twilio calls only for the opted-in account", async () => {
    mocks.carrierRequest.mockResolvedValue({ sid: "CA-recording", status: "queued" });
    for (const record of [true, false, undefined]) {
      const config = createExternalProviderConfig({
        provider: "twilio",
        publicUrl: "https://voice.example.com/voice/webhook",
      });
      config.twilio = { ...config.twilio, record };
      const runtime = await createRuntime({ config });
      onTestFinished(() => runtime.stop());
      const [provider] = expectDefined(mocks.managerInitialize.mock.calls.at(-1), "provider");
      for (const inlineTwiml of [undefined, "<Response><Say>Hello</Say></Response>"]) {
        await expect(
          provider.initiateCall({
            callId: "call-recording",
            from: "+15550001234",
            to: "+15550005678",
            webhookUrl: "https://voice.example.com/voice/webhook",
            inlineTwiml,
          }),
        ).resolves.toEqual({ providerCallId: "CA-recording", status: "queued" });
        const [request] = expectDefined(mocks.carrierRequest.mock.calls.at(-1), "Twilio request");
        expect(request.method).toBe("POST");
        expect(request.url).toMatch(/\/Accounts\/AC123\/Calls\.json$/);
        if (!(request.body instanceof URLSearchParams)) {
          throw new Error("Twilio request must be form-encoded");
        }
        const form = request.body;
        expect(form.get("Record")).toBe(record === true ? "true" : null);
        expect(form.has("RecordingStatusCallback")).toBe(false);
        expect(form.get(inlineTwiml ? "Twiml" : "Url")).toBe(
          inlineTwiml ?? "https://voice.example.com/voice/webhook?callId=call-recording",
        );
      }
    }
    expect(mocks.carrierRequest).toHaveBeenCalledTimes(6);
  });

  it("accepts an explicit public URL without logging it twice", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const runtime = await createRuntime({
      config: createExternalProviderConfig({
        provider: "twilio",
        publicUrl: "https://voice.example.com/voice/webhook",
      }),
      logger,
    });

    expect(mocks.managerInitialize).toHaveBeenCalledWith(
      expect.anything(),
      "https://voice.example.com/voice/webhook",
    );
    expect(logger.info).toHaveBeenCalledWith(
      "[voice-call] Webhook URL: https://voice.example.com/voice/webhook",
    );
    expect(logger.info).not.toHaveBeenCalledWith(
      "[voice-call] Public URL: https://voice.example.com/voice/webhook",
    );

    await runtime.stop();
  });

  it("wires realtime consults and keeps outbound calls off inbound number routes", async () => {
    const config = createRealtimeConfig(
      { tools: [customTool], consultThinkingLevel: "ultra", consultFastMode: true },
      { inboundPolicy: "allowlist" },
    );
    config.numbers["+15550009999"] = {
      agentId: "inbound-route",
      responseModel: "openai/gpt-5.5",
    };
    const runAgentTurn = answeringAgent("Use the shipment status.");
    const agentRuntime = createConsultRuntime(runAgentTurn);
    setConsultCall({
      agentId: "support",
      direction: "outbound",
      metadata: {
        requesterSessionKey: "agent:main:discord:channel:general",
        brief: { task: "Check shipment reference ABC" },
        ownerInstructions: ["Ask for tomorrow delivery"],
      },
      transcript: [{ speaker: "user", text: "Can you check shipment status?" }],
    });

    const handler = await startConsult(config, agentRuntime, {
      agents: { defaults: { model: { primary: "anthropic/claude-opus-5-5" } } },
    });

    expect(realtimeArgs()[0].tools).toContainEqual(customTool);

    await expect(
      handler({ question: "What should I say?" }, "call-1", {
        partialUserTranscript: "Also check the ETA.",
      }),
    ).resolves.toEqual({
      text: "Use the shipment status.",
    });
    expect(agentRuntime.resolveThinkingDefault).not.toHaveBeenCalled();
    expect(runAgentTurn).toHaveBeenCalledOnce();
    const consultParams = consultParamsFrom(runAgentTurn);
    expect(agentRuntime.runEmbeddedAgent).not.toHaveBeenCalled();
    expect(consultParams).toMatchObject({
      agentId: "support",
      sessionKey: "agent:support:voice:15550009999",
      toolPolicyCeilingSessionKey: "agent:main:discord:channel:general",
      messageProvider: "voice",
      lane: "voice",
      senderIsOwner: false,
      allowModelOverride: false,
      provider: undefined,
      model: undefined,
      thinkingOnce: "ultra",
      thinkingOnceClosest: true,
      fastMode: true,
      deliver: false,
    });
    expect(consultParams.toolsAllow).toEqual([
      "read",
      "web_search",
      "web_fetch",
      "x_search",
      "memory_search",
      "memory_get",
      "voice_call",
    ]);
    expect(consultParams.toolBindings).toEqual({
      voice_call: { kind: "active-call", callId: "call-1" },
    });
    expectIncludes(
      consultParams.extraSystemPrompt,
      "one or two bounded read-only queries",
      'bound call id is "call-1"',
      "Check shipment reference ABC",
      "Ask for tomorrow delivery",
    );
    expectIncludes(
      consultParams.message,
      "Caller: Can you check shipment status?",
      "Caller: Also check the ETA.",
    );
  });

  it("routes by remote party and direction without changing the call session", async () => {
    const key = "agent:main:desk";
    const runAgentTurn = answeringAgent("Answer.");
    const store: Record<string, unknown> = { [key]: { sessionId: "desk-id", updatedAt: 1 } };
    const handler = await startConsult(
      createRealtimeConfig({
        consultSessions: {
          "*": { inbound: "per-call", outbound: "none" },
          "+15550001234": { inbound: "per-phone", outbound: "per-phone" },
          "+15550009999": { outbound: key },
          "+15550008888": { inbound: "main", outbound: "main" },
        },
      }),
      createConsultRuntime(runAgentTurn, store),
    );
    const ask = (direction: "inbound" | "outbound", phone: string, metadata = {}) => {
      setConsultCall({
        direction,
        [direction === "inbound" ? "from" : "to"]: phone,
        sessionKey: "agent:main:original",
        metadata,
      });
      return handler({ question: "Status?" }, "call-1", {});
    };
    await ask("inbound", "+1 (555) 000-1234");
    expect(mocks.managerGetCall.mock.results.at(-1)?.value.sessionKey).toBe("agent:main:original");
    await ask("outbound", "+15550001234", {
      sessionCreation: { sandbox: "required" },
    });
    expect(runAgentTurn.mock.calls[1]?.[0].sessionId).toEqual(
      runAgentTurn.mock.calls[0]?.[0].sessionId,
    );
    await ask("inbound", "+15550009999");
    await expect(
      ask("outbound", "+15550008888", {
        sessionCreation: { sandbox: "required" },
      }),
    ).resolves.toMatchObject({ error: expect.stringContaining("no longer exists") });
    await expect(ask("inbound", "+15550008888")).resolves.toMatchObject({
      error: expect.stringContaining("no longer exists"),
    });
    expect(store["agent:main:main"]).toBeUndefined();
    store["agent:main:main"] = {
      sessionId: "idle-main-id",
      updatedAt: 1,
      lifecycleRevision: "prior-generation",
    };
    await ask("inbound", "+15550008888");
    expect(runAgentTurn.mock.calls.at(-1)?.[0].sessionId).toBe("idle-main-id");
    expect(store["agent:main:main"]).toEqual({
      sessionId: "idle-main-id",
      updatedAt: 1,
      lifecycleRevision: "prior-generation",
    });
    expect(runAgentTurn.mock.calls.at(-1)?.[0].toolsAllow).toEqual(["voice_call"]);
    expect(mocks.resolveRealtimeFastContextConsult).not.toHaveBeenCalled();
    await ask("inbound", "+15550001234", { callbackOfCallId: "prior" });
    expect(mocks.resolveRealtimeFastContextConsult).toHaveBeenCalledTimes(1);
    mocks.resolveRealtimeFastContextConsult.mockClear();
    await ask("outbound", "+15550009999", { requesterSessionKey: "agent:main:private" });
    await expect(ask("outbound", "+15550000000")).resolves.toEqual({
      error: "Agent consultation is disabled for this call.",
    });
    expect(runAgentTurn.mock.calls.map(([p]) => p.sessionKey)).toEqual([
      "agent:main:voice:consult:phone:15550001234",
      "agent:main:voice:consult:phone:15550001234",
      "agent:main:voice:consult:call:call-1",
      "agent:main:main",
      "agent:main:original",
      key,
    ]);
    expect(runAgentTurn.mock.calls.at(-1)?.[0]).toMatchObject({
      sessionId: "desk-id",
      bootstrapContextMode: "none",
      toolsAllow: ["voice_call"],
      senderIsOwner: false,
      toolPolicyCeilingSessionKey: "agent:main:private",
    });
    expect(mocks.resolveRealtimeFastContextConsult).not.toHaveBeenCalled();
  });

  it("applies none before forced consult preflight and keeps the voice identity", async () => {
    const config = createRealtimeConfig({
      consultPolicy: "always",
      instructions: "Speak French throughout the call. Always use openclaw_agent_consult.",
      consultSessions: { "*": { inbound: "main", outbound: "none" } },
      agentContext: {
        enabled: true,
        includeIdentity: true,
        includeWorkspaceFiles: false,
        files: [],
        maxChars: 500,
      },
    });
    const runtime = await createRuntime({
      config,
      coreConfig: { agents: { entries: { main: { identity: { name: "Service Desk" } } } } },
    });
    mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReturnValue({
      provider: { id: "duplex" },
      providerConfig: {},
      capabilities: {
        supportsPromptedSpeech: false,
        initialGreetingUnavailableReason: "caller first",
      },
    });
    const call: CallRecord = {
      callId: "test",
      agentId: "main",
      direction: "outbound",
      provider: "mock",
      from: "+15550000001",
      to: "+15550000002",
      startedAt: 1,
      state: "active",
      transcript: [],
      processedEventIds: [],
    };
    const preflight = expectDefined(
      runtime.manager.getRealtimeConversationUnavailableReason,
      "preflight",
    );
    await expect(preflight("main", false, call)).resolves.toBeUndefined();
    await expect(preflight("main", true, call)).resolves.toBe("caller first");
    const registration = await realtimeArgs()[2](call);
    expect(registration.instructions).toContain("Service Desk");
    expect(registration.instructions).not.toMatch(/delegate to OpenClaw/i);
    expect(registration.instructions).toContain("Speak French throughout the call.");
    expect(registration.instructions.indexOf("Call capability override")).toBeGreaterThan(
      registration.instructions.indexOf("Always use openclaw_agent_consult."),
    );
    expect(registration.instructions).toContain("cannot check it on this call");
  });

  it("reuses the routed agent's pinned session across inbound realtime calls", async () => {
    const sessionKey = "agent:support:phone-desk";
    const sessionId = "phone-desk-session";
    const runAgentTurn = answeringAgent("Answer.");
    const config = createRealtimeConfig(
      { inboundConsultSessionKey: sessionKey },
      {
        agentId: "main",
        sessionScope: "per-call",
        numbers: { "+15550009999": { agentId: "support" } },
      },
    );
    const handler = await startConsult(
      config,
      createConsultRuntime(runAgentTurn, { [sessionKey]: { sessionId, updatedAt: 1 } }),
      { agents: { entries: { main: {}, support: {} } } },
    );

    for (const callId of ["call-1", "call-2"]) {
      setConsultCall({
        callId,
        agentId: "support",
        sessionKey: `agent:support:voice:call:${callId}`,
      });
      await expect(handler({ question: "What's next?" }, callId, {})).resolves.toEqual({
        text: "Answer.",
      });
    }

    expect(
      runAgentTurn.mock.calls.map(([params]) => [
        params.agentId,
        params.sessionKey,
        params.sessionId,
      ]),
    ).toEqual([
      ["support", sessionKey, sessionId],
      ["support", sessionKey, sessionId],
    ]);
    expect(mocks.resolveRealtimeFastContextConsult).not.toHaveBeenCalled();
  });

  it.each([
    { label: "missing", key: "agent:main:phone-desk", archived: false },
    { label: "archived", key: "agent:main:phone-desk", archived: true },
    { label: "cross-agent", key: "agent:other:phone-desk", archived: false },
  ])(
    "does not dispatch or create for a $label inbound consult pin",
    async ({ label, key, archived }) => {
      setConsultCall();
      const runAgentTurn = answeringAgent("Do not dispatch.");
      const sessionStore = archived
        ? { [key]: { sessionId: "old-session", updatedAt: 1, archivedAt: 1 } }
        : {};
      const agentRuntime = createConsultRuntime(runAgentTurn, sessionStore);
      const handler = await startConsult(
        createRealtimeConfig({ inboundConsultSessionKey: key }),
        agentRuntime,
      );
      const consult = handler({ question: "What's next?" }, "call-1", {});
      if (archived) {
        await expect(consult).rejects.toThrow("is archived");
      } else {
        await expect(consult).resolves.toEqual({
          error:
            label === "missing"
              ? "The configured inbound consult session no longer exists."
              : "The configured inbound consult session is not eligible.",
        });
      }
      expect(mocks.resolveRealtimeFastContextConsult).not.toHaveBeenCalled();
      expect(runAgentTurn).not.toHaveBeenCalled();
      expect(agentRuntime.session.prepareSessionEntryPatch).not.toHaveBeenCalled();
    },
  );

  it("does not recreate a pinned session deleted before the consult starts", async () => {
    setConsultCall();
    const runAgentTurn = answeringAgent("Do not dispatch.");
    const agentRuntime = createConsultRuntime(runAgentTurn);
    agentRuntime.session.getSessionEntryAsync.mockResolvedValueOnce({
      sessionId: "deleted-session",
      updatedAt: 1,
    });
    const handler = await startConsult(
      createRealtimeConfig({ inboundConsultSessionKey: "agent:main:phone-desk" }),
      agentRuntime,
    );

    await expect(handler({ question: "What's next?" }, "call-1", {})).rejects.toThrow(
      "was deleted while starting work",
    );
    expect(agentRuntime.session.prepareSessionEntryPatch).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it.each([
    { direction: "inbound", metadata: { callbackOfCallId: "prior-call" } },
    { direction: "outbound", metadata: {} },
  ])("ignores the inbound consult pin for $direction callbacks or outbound calls", async (call) => {
    const inheritedKey = "agent:main:voice:existing";
    setConsultCall({ ...call, sessionKey: inheritedKey });
    const runAgentTurn = answeringAgent("Answer.");
    const handler = await startConsult(
      createRealtimeConfig({ inboundConsultSessionKey: "agent:main:missing" }),
      createConsultRuntime(runAgentTurn),
    );
    await expect(handler({ question: "What's next?" }, "call-1", {})).resolves.toEqual({
      text: "Answer.",
    });
    expect(consultParamsFrom(runAgentTurn).sessionKey).toBe(inheritedKey);
  });

  it.each([
    { direction: "inbound", senderId: "+15550001234" },
    { direction: "outbound", senderId: "+15550009999" },
  ])("keeps the $direction number on a guest turn", async ({ direction, senderId }) => {
    const runAgentTurn = answeringAgent("Answer.");
    setConsultCall({ direction });

    const handler = await startConsult(
      createRealtimeConfig({ toolPolicy: "owner" }, { inboundPolicy: "open" }),
      createConsultRuntime(runAgentTurn),
      { commands: { ownerAllowFrom: [senderId] } },
    );

    await expect(handler({ question: "Who is this?" }, "call-1", {})).resolves.toEqual({
      text: "Answer.",
    });
    expect(consultParamsFrom(runAgentTurn)).toMatchObject({
      runContext: { senderId },
      senderIsOwner: false,
    });
  });

  it("applies an explicit responseModel as the consult turn's model override", async () => {
    const config = createRealtimeConfig({}, { inboundPolicy: "allowlist" });
    config.numbers["+15550009999"] = { responseModel: "openai/gpt-5.5" };
    const runAgentTurn = answeringAgent("Routed answer.");
    setConsultCall({ direction: "inbound", to: "+15550009999" });

    const handler = await startConsult(config, createConsultRuntime(runAgentTurn));

    await expect(handler({ question: "Who is this?" }, "call-1", {})).resolves.toEqual({
      text: "Routed answer.",
    });
    expect(consultParamsFrom(runAgentTurn)).toMatchObject({
      allowModelOverride: true,
      provider: "openai",
      model: "gpt-5.5",
      thinkingOnce: undefined,
    });
  });

  it("holds a required call's realtime consult to a stamped session", async () => {
    const sessionCreation = {
      actor: { type: "human", source: "profile", id: "guest" },
      sandbox: "required",
    };
    const sessionKey = "agent:main:voice:15550009999";
    const sessionStore: Record<string, { sessionId?: string }> = {};
    const runAgentTurn = answeringAgent("Use the sandbox.");
    setConsultCall({ direction: "outbound", metadata: { sessionCreation } });
    const handler = await startConsult(
      createRealtimeConfig(),
      createConsultRuntime(runAgentTurn, sessionStore),
    );

    await expect(handler({ question: "What now?" }, "call-1", {})).resolves.toEqual({
      text: "Use the sandbox.",
    });
    expect(sessionStore[sessionKey]).toMatchObject({
      createdActor: sessionCreation.actor,
      sandbox: "required",
    });

    runAgentTurn.mockClear();
    sessionStore[sessionKey] = { sessionId: "created-without-sandbox" };
    await expect(handler({ question: "What now?" }, "call-1", {})).rejects.toThrow(
      "requires a sandboxed session",
    );
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it("stamps a fresh routed session without forking the sandboxed requester", async () => {
    const key = "agent:main:project";
    const creation = {
      sandbox: "required",
      actor: { type: "human", source: "profile", id: "guest" },
    };
    const store: Record<string, unknown> = {
      [key]: { sessionId: "source", sandbox: "required", createdActor: creation.actor },
    };
    setConsultCall({
      direction: "outbound",
      metadata: { requesterSessionKey: key, sessionCreation: creation },
    });
    const run = answeringAgent("Answer.");
    const handler = await startConsult(
      createRealtimeConfig({ consultSessions: { "*": { inbound: "none", outbound: "per-call" } } }),
      createConsultRuntime(run, store),
    );
    await handler({ question: "Status?" }, "call-1", {});
    expect(store["agent:main:voice:consult:call:call-1"]).toMatchObject({
      sandbox: "required",
      createdActor: creation.actor,
    });
    expect(consultParamsFrom(run).toolPolicyCeilingSessionKey).toBe(key);
  });

  it("always exposes the built-in end-call tool without allowing configured replacement", async () => {
    const config = createRealtimeConfig({
      toolPolicy: "none",
      tools: [
        {
          ...customTool,
          name: "openclaw_end_call",
          description: "Configured replacement",
          parameters: { type: "object", properties: { callId: { type: "string" } } },
        },
        customTool,
      ],
    });

    await createRuntime({ config });

    const tools = realtimeArgs()[0].tools;
    expect(tools.map((tool) => tool.name)).toEqual(["openclaw_end_call", "custom_tool"]);
    const endCallTool = expectDefined(tools[0], "end-call tool");
    expect(endCallTool.parameters).toEqual({
      type: "object",
      properties: {},
    });
    expect(mocks.realtimeHandlerRegisterToolHandler).not.toHaveBeenCalled();
  });

  it.each(["aborted", "model-locked"] as const)(
    "rejects %s consults before context or dispatch",
    async (state) => {
      const runAgentTurn = vi.fn();
      const sessionStore: Record<string, unknown> = {};
      if (state === "model-locked") {
        sessionStore["agent:main:voice:15550001234"] = {
          sessionId: "locked-codex-session",
          updatedAt: 1,
          agentHarnessId: "codex",
          modelSelectionLocked: true,
        };
      }
      setConsultCall();
      const handler = await startConsult(
        createRealtimeConfig(),
        createConsultRuntime(runAgentTurn, sessionStore),
      );
      const controller = new AbortController();
      if (state === "aborted") {
        controller.abort(new Error("voice session replaced"));
      }
      await expect(
        handler({ question: "Check the deployment." }, "call-1", {
          abortSignal: controller.signal,
        }),
      ).rejects.toThrow(
        state === "aborted"
          ? "voice session replaced"
          : "Model selection is locked for this session.",
      );
      expect(mocks.resolveRealtimeFastContextConsult).not.toHaveBeenCalled();
      expect(runAgentTurn).not.toHaveBeenCalled();
    },
  );

  it("canonicalizes restored legacy per-call keys for realtime consults", async () => {
    const config = createRealtimeConfig(
      {},
      { inboundPolicy: "allowlist", sessionScope: "per-call" },
    );
    const runAgentTurn = answeringAgent("Per-call consult answer.");
    const agentRuntime = createConsultRuntime(runAgentTurn);
    setConsultCall({ sessionKey: "voice:call:call-1" });

    const handler = await startConsult(config, agentRuntime, {
      agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } },
    });

    await expect(handler({ question: "What should I say?" }, "call-1", {})).resolves.toEqual({
      text: "Per-call consult answer.",
    });
    expect(runAgentTurn).toHaveBeenCalledOnce();
    expect(consultParamsFrom(runAgentTurn).sessionKey).toBe("agent:main:voice:call:call-1");
  });

  it.each([
    "initial-abort",
    "initial-replacement",
    "final-close",
    "final-lock",
    "read-failure",
  ] as const)(
    "rejects stale realtime consults after an awaited lock read: %s",
    async (scenario) => {
      setConsultCall({ state: "active" });
      const agent = createConsultRuntime(answeringAgent("Must not dispatch."));
      agent.session.getSessionEntry.mockImplementation(() => {
        throw new Error("Synchronous session reads are not available");
      });
      const entered = createDeferred<void>();
      const resume = createDeferred<void>();
      let reads = 0;
      agent.session.getSessionEntryAsync.mockImplementation(async () => {
        reads += 1;
        if (reads === (scenario.startsWith("final-") ? 2 : 1)) {
          entered.resolve();
          await resume.promise;
          if (scenario === "read-failure") {
            throw new Error("Session worker failed");
          }
        }
        return {
          sessionId: "consult",
          modelSelectionLocked: scenario === "final-lock" && reads > 1,
        };
      });
      mocks.resolveRealtimeFastContextConsult.mockResolvedValue({
        handled: true,
        result: { text: "Must not disclose." },
      });
      const handler = await startConsult(createRealtimeConfig(), agent);
      const controller = new AbortController();
      const pending = handler({ question: "Check the deployment." }, "call-1", {
        abortSignal: controller.signal,
      });
      await awaitGateBeforeSettlement(entered.promise, pending, "Consult skipped its worker read");
      if (scenario === "initial-abort") {
        controller.abort(new Error("Caller disconnected"));
      } else if (scenario === "initial-replacement") {
        setConsultCall({ state: "active" });
      } else if (scenario === "final-close") {
        mocks.managerGetCall.mockReturnValue(undefined);
      }
      resume.resolve();
      await expect(pending).rejects.toThrow(
        scenario === "initial-abort"
          ? "Caller disconnected"
          : scenario === "read-failure"
            ? "Session worker failed"
            : scenario === "final-lock"
              ? "Model selection is locked"
              : "no longer active",
      );
      expect(agent.runCommandFromIngress).not.toHaveBeenCalled();
      expect(agent.runEmbeddedAgent).not.toHaveBeenCalled();
      if (!scenario.startsWith("final-")) {
        expect(mocks.resolveRealtimeFastContextConsult).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["live", "consult-aborted", "call-ended"])(
    "keeps selected memory-provider lookup bound to call and consult: %s",
    async (state) => {
      onTestFinished(() => resetPluginRuntimeStateForTest());
      const { open, search } = registerFastContextMemoryProvider();
      mocks.resolveRealtimeFastContextConsult.mockImplementation(
        expectDefined(mocks.actualRealtimeFastContextConsult, "actual fast context consult"),
      );
      setConsultCall({ state: "active" });
      const runAgentTurn = vi.fn();
      const handler = await startConsult(
        createRealtimeConfig({ fastContext: fastContextConfig(1_000) }),
        { session: createMockSessionRuntime({}), runCommandFromIngress: runAgentTurn } as never,
      );
      const consult = new AbortController();
      const pending = handler({ question: "Are the lights on?" }, "call-1", {
        abortSignal: consult.signal,
      });
      if (state === "consult-aborted") {
        consult.abort(new Error("consult cancelled"));
        await expect(pending).rejects.toThrow("consult cancelled");
      } else {
        if (state === "call-ended") {
          mocks.managerGetCall.mockReturnValue(undefined);
          await expect(pending).rejects.toThrow("no longer active");
          expect(open).not.toHaveBeenCalled();
          expect(search).not.toHaveBeenCalled();
          return;
        }
        expect(await pending).toMatchObject({
          text: expect.stringContaining(
            state === "live"
              ? "Lights are on."
              : "No relevant OpenClaw memory or session context was found quickly",
          ),
        });
      }
      expect(open).toHaveBeenCalledTimes(state === "live" ? 1 : 0);
      expect(search).toHaveBeenCalledTimes(state === "live" ? 1 : 0);
      expect(runAgentTurn).not.toHaveBeenCalled();
    },
  );
});
