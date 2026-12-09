import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import { resetPluginRuntimeStateForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { awaitGateBeforeSettlement } from "openclaw/plugin-sdk/test-fixtures";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createVoiceCallAcceptedWorkForTest,
  createVoiceCallLocalAcceptedWorkForTest,
} from "./accepted-call-work.test-support.js";
import type { VoiceCallConfig } from "./config.js";
import type { CallManager } from "./manager.js";
import {
  createTestStorePath,
  createVoiceCallStateRuntimeForTests,
  finalizeTestManagerCalls,
  installVoiceCallStateRuntimeForTests,
  makePersistedCall,
  writeCallsToStore,
} from "./manager.test-harness.js";
import type { VoiceCallProvider } from "./providers/base.js";
import type { guardedJsonApiRequest } from "./providers/shared/guarded-json-api.js";
import {
  createMockSessionRuntime,
  registerFastContextMemoryProvider,
} from "./runtime.fast-context.test-support.js";
import { createExternalProviderConfig, createVoiceCallBaseConfig } from "./test-fixtures.js";
import { CallRecordSchema, type CallRecord } from "./types.js";
import type { RealtimeCallHandler } from "./webhook/realtime-handler.js";
import { StreamDisconnectGrace } from "./webhook/stream-disconnect-grace.js";

const mocks = vi.hoisted(() => ({
  managerInitialize: vi.fn<(provider: VoiceCallProvider, webhookUrl: string) => Promise<void>>(),
  carrierRequest: vi.fn<typeof guardedJsonApiRequest>(),
  managerStop: vi.fn(),
  managerGetCall: vi.fn(),
  actualManager: undefined as CallManager | undefined,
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

vi.mock("./manager.js", async (importOriginal) => {
  function MockCallManager() {
    return (
      mocks.actualManager ?? {
        initialize: mocks.managerInitialize,
        stop: mocks.managerStop,
        getCall: mocks.managerGetCall,
      }
    );
  }
  return {
    ...(await importOriginal<typeof import("./manager.js")>()),
    CallManager: MockCallManager,
  };
});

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

async function createRuntime(options: Partial<Parameters<typeof createVoiceCallRuntime>[0]> = {}) {
  const acceptedCalls =
    options.acceptedCalls ??
    (await createVoiceCallAcceptedWorkForTest(options.coreConfig)).acceptedCalls;
  return createVoiceCallRuntime({
    acceptedCalls,
    scheduler: createTestPluginServiceScheduler(),
    config: createBaseConfig(),
    coreConfig: {},
    agentRuntime: {} as never,
    ...options,
  });
}

type ConsultSpec = Omit<Partial<CallRecord>, "transcript"> & {
  transcript?: Array<
    Pick<CallRecord["transcript"][number], "speaker" | "text"> & { timestamp?: number }
  >;
};
let consultSpec: ConsultSpec;
let consultCallId = "call-1";
let consultRegistry: Awaited<
  ReturnType<typeof createVoiceCallLocalAcceptedWorkForTest>
>["registry"];
let consultGateway: Awaited<ReturnType<typeof createVoiceCallLocalAcceptedWorkForTest>>["gateway"];
let stopConsultManager: () => Promise<void>;

function setConsultCall(overrides: ConsultSpec = {}) {
  consultSpec = {
    callId: "call-1",
    agentId: "main",
    direction: "inbound",
    from: "+15550001234",
    to: "+15550009999",
    transcript: [],
    ...overrides,
  };
  mocks.managerGetCall.mockReturnValue(consultSpec);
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
  legacyCall?: CallRecord,
) {
  const desired = consultSpec;
  const agentId = desired.agentId ?? "main";
  const entries: NonNullable<NonNullable<OpenClawConfig["agents"]>["entries"]> = {
    main: {},
    ...coreConfig.agents?.entries,
    [agentId]: {},
  };
  for (const route of Object.values(config.numbers)) {
    if (route.agentId) {
      entries[route.agentId] ??= {};
    }
  }
  const cfg: OpenClawConfig = {
    ...coreConfig,
    agents: { ...coreConfig.agents, ownership: "explicit", entries },
  };
  const state = await createOpenClawTestState({
    label: "voice-runtime-consult",
    layout: "state-only",
  });
  onTestFinished(() => state.cleanup());
  const local = await createVoiceCallLocalAcceptedWorkForTest(cfg, state);
  consultRegistry = local.registry;
  consultGateway = local.gateway;
  const serviceContext = local.run(() => AsyncLocalStorage.snapshot());
  const authToken = "runtime-consult-token";
  const callConfig: VoiceCallConfig = {
    ...config,
    provider: "twilio",
    agentId,
    twilio: { accountSid: "AC11111111111111111111111111111111", authToken },
    publicUrl: "https://voice.example.test/voice/webhook",
    tunnel: { ...config.tunnel, provider: "none" },
    inboundPolicy: "open",
    staleCallReaperSeconds: 0,
  };
  const { CallManager: ActualCallManager } =
    await vi.importActual<typeof import("./manager.js")>("./manager.js");
  const storePath = createTestStorePath();
  if (legacyCall) {
    installVoiceCallStateRuntimeForTests();
    await writeCallsToStore(storePath, [legacyCall]);
  }
  const manager = new ActualCallManager(
    callConfig,
    storePath,
    undefined,
    createVoiceCallStateRuntimeForTests(),
  );
  let managerStopped = false;
  const stopManager = () => {
    managerStopped = true;
    return manager.stop();
  };
  stopConsultManager = stopManager;
  onTestFinished(async () => {
    try {
      if (!managerStopped) {
        await finalizeTestManagerCalls(manager);
      }
    } finally {
      await stopManager();
    }
  });
  mocks.actualManager = manager;
  mocks.carrierRequest.mockResolvedValue({ sid: "CA-consult-outbound", status: "queued" });
  await local.run(() =>
    createRuntime({
      config: callConfig,
      agentRuntime: agentRuntime as never,
      coreConfig: cfg,
      acceptedCalls: local.acceptedCalls,
      runInServiceContext: (run) => serviceContext(run),
    }),
  );
  if (legacyCall) {
    consultCallId = legacyCall.callId;
  } else if (desired.direction === "outbound") {
    const result = await local.run(() =>
      local.acceptedCalls.preparePlacement((acceptedPlacement) =>
        manager.initiateCall(desired.to ?? "+15550009999", desired.sessionKey, {
          acceptedPlacement,
          mode: "conversation",
          agentId,
          requesterSessionKey:
            typeof desired.metadata?.requesterSessionKey === "string"
              ? desired.metadata.requesterSessionKey
              : undefined,
        }),
      ),
    );
    consultCallId = result.callId;
  } else {
    const providerCallId = `CA${crypto.randomUUID().replaceAll("-", "")}`;
    const body = new URLSearchParams({
      AccountSid: callConfig.twilio!.accountSid!,
      CallSid: providerCallId,
      CallStatus: "ringing",
      Direction: "inbound",
      From: desired.from ?? "+15550001234",
      To: desired.to ?? "+15550009999",
    });
    const material =
      callConfig.publicUrl! +
      [...body]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => key + value)
        .join("");
    await local.run(() =>
      manager.providerAdmission!.withRequest(
        {
          method: "POST",
          url: callConfig.publicUrl!,
          rawBody: body.toString(),
          headers: {
            "x-twilio-signature": crypto
              .createHmac("sha1", authToken)
              .update(material)
              .digest("base64"),
          },
        },
        async (request) => {
          expect(request.verification.authenticated).toBe(true);
          expect(request.verification.isReplay).not.toBe(true);
          for (const event of request.parse().events) {
            await manager.processEvent(event);
          }
        },
      ),
    );
    consultCallId = expectDefined(
      manager.getCallByProviderCallId(providerCallId),
      "admitted inbound call",
    ).callId;
  }
  const call = expectDefined(manager.getCall(consultCallId), "accepted consult call");
  if (desired.metadata) {
    await manager.updateCallMetadata(call, (metadata) => ({ ...metadata, ...desired.metadata }), {
      persist: true,
    });
  }
  for (const [index, entry] of (desired.transcript ?? []).entries()) {
    await manager.processEvent({
      id: `consult-history-${index}`,
      type: entry.speaker === "user" ? "call.speech" : "call.assistant-speech",
      callId: consultCallId,
      timestamp: entry.timestamp ?? Date.now(),
      transcript: entry.text,
      isFinal: true,
    });
  }
  const [name, handler] = expectDefined(
    mocks.realtimeHandlerRegisterToolHandler.mock.calls.at(0),
    "realtime tool handler registration call",
  );
  expect(name).toBe("openclaw_agent_consult");
  return (...args: Parameters<typeof handler>) => local.run(() => handler(...args));
}

async function endConsultCall() {
  await expectDefined(mocks.actualManager, "consult manager").processEvent({
    id: crypto.randomUUID(),
    callId: consultCallId,
    timestamp: Date.now(),
    type: "call.ended",
    reason: "hangup-user",
  });
}

describe("createVoiceCallRuntime lifecycle", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.actualManager = undefined;
    consultCallId = "call-1";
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

  it("keeps accepted-call target authority through the saved service context", async () => {
    setConsultCall();
    const runAgentTurn = vi.fn(async () => {
      await expect(
        consultGateway.request("tools.invoke", {
          name: "__ocf687_unregistered_tool__",
          agentId: "main",
          sessionKey: "agent:main:another-conversation",
        }),
      ).rejects.toThrow("Accepted service work cannot target another conversation");
      return { payloads: [{ text: "Bound consult." }], meta: {} };
    });
    const handler = await startConsult(createRealtimeConfig(), createConsultRuntime(runAgentTurn));
    await expect(handler({ question: "Continue" }, consultCallId, {})).resolves.toEqual({
      text: "Bound consult.",
    });
    expect(runAgentTurn).toHaveBeenCalledOnce();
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
      handler({ question: "What should I say?" }, consultCallId, {
        partialUserTranscript: "Also check the ETA.",
      }),
    ).resolves.toEqual({
      text: "Use the shipment status.",
    });
    expect(agentRuntime.resolveThinkingDefault).not.toHaveBeenCalled();
    expect(runAgentTurn).toHaveBeenCalledOnce();
    const consultParams = consultParamsFrom(runAgentTurn);
    expect(agentRuntime.runEmbeddedAgent).not.toHaveBeenCalled();
    // The consult is a turn of the call session: no responseModel applies to this outbound
    // call, so the agent's own model selection (and its runtime) decides.
    expect(consultParams).toMatchObject({
      agentId: "support",
      sessionKey: "agent:support:voice:15550009999",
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
      voice_call: { kind: "active-call", callId: consultCallId },
    });
    expectIncludes(
      consultParams.extraSystemPrompt,
      "one or two bounded read-only queries",
      `bound call id is "${consultCallId}"`,
      "Check shipment reference ABC",
      "Ask for tomorrow delivery",
    );
    expectIncludes(
      consultParams.message,
      "Caller: Can you check shipment status?",
      "Caller: Also check the ETA.",
    );
  });

  it.each<{ direction: "inbound" | "outbound"; senderId: string }>([
    { direction: "inbound", senderId: "+15550001234" },
    { direction: "outbound", senderId: "+15550009999" },
  ])("runs a $direction consult as the remote party's turn", async ({ direction, senderId }) => {
    const runAgentTurn = answeringAgent("Answer.");
    setConsultCall({ direction });

    const handler = await startConsult(createRealtimeConfig(), createConsultRuntime(runAgentTurn));

    await expect(handler({ question: "Who is this?" }, consultCallId, {})).resolves.toEqual({
      text: "Answer.",
    });
    // toolsBySender rules (including "*") see the caller, not an anonymous turn.
    expect(consultParamsFrom(runAgentTurn).runContext).toMatchObject({ senderId });
  });

  it("applies an explicit responseModel as the consult turn's model override", async () => {
    const config = createRealtimeConfig({}, { inboundPolicy: "allowlist" });
    config.numbers["+15550009999"] = { responseModel: "openai/gpt-5.5" };
    const runAgentTurn = answeringAgent("Routed answer.");
    setConsultCall({ direction: "inbound", to: "+15550009999" });

    const handler = await startConsult(config, createConsultRuntime(runAgentTurn));

    await expect(handler({ question: "Who is this?" }, consultCallId, {})).resolves.toEqual({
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

    await expect(handler({ question: "What now?" }, consultCallId, {})).resolves.toEqual({
      text: "Use the sandbox.",
    });
    expect(sessionStore[sessionKey]).toMatchObject({
      createdActor: sessionCreation.actor,
      sandbox: "required",
    });

    runAgentTurn.mockClear();
    sessionStore[sessionKey] = { sessionId: "created-without-sandbox" };
    await expect(handler({ question: "What now?" }, consultCallId, {})).rejects.toThrow(
      "requires a sandboxed session",
    );
    expect(runAgentTurn).not.toHaveBeenCalled();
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
        handler({ question: "Check the deployment." }, consultCallId, {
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

  it("preserves missing-custody legacy per-call work without starting a consult", async () => {
    const config = createRealtimeConfig(
      {},
      { inboundPolicy: "allowlist", sessionScope: "per-call" },
    );
    const runAgentTurn = answeringAgent("Per-call consult answer.");
    const agentRuntime = createConsultRuntime(runAgentTurn);
    setConsultCall({ sessionKey: "voice:call:call-1" });
    const legacy = CallRecordSchema.parse(
      makePersistedCall({
        callId: "legacy-call",
        provider: "twilio",
        providerCallId: "CA-legacy",
        sessionKey: "voice:call:call-1",
      }),
    );

    const handler = await startConsult(
      config,
      agentRuntime,
      {
        agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } },
      },
      legacy,
    );

    await expect(handler({ question: "What should I say?" }, consultCallId, {})).rejects.toThrow(
      "no recoverable requester custody",
    );
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(await mocks.actualManager?.getCallFromMemoryOrStore(legacy.callId)).toMatchObject({
      sessionKey: legacy.sessionKey,
    });
  });

  it.each(["initial-abort", "initial-stop", "final-close", "final-lock", "read-failure"] as const)(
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
      const pending = handler({ question: "Check the deployment." }, consultCallId, {
        abortSignal: controller.signal,
      });
      await awaitGateBeforeSettlement(entered.promise, pending, "Consult skipped its worker read");
      if (scenario === "initial-abort") {
        controller.abort(new Error("Caller disconnected"));
      } else if (scenario === "initial-stop") {
        await stopConsultManager();
      } else if (scenario === "final-close") {
        await endConsultCall();
      }
      resume.resolve();
      await expect(pending).rejects.toThrow(
        scenario === "initial-abort"
          ? "Caller disconnected"
          : scenario === "initial-stop"
            ? "Voice Call manager stopped"
            : scenario === "final-close"
              ? "Voice call ended"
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
      mocks.resolveRealtimeFastContextConsult.mockImplementation(
        expectDefined(mocks.actualRealtimeFastContextConsult, "actual fast context consult"),
      );
      setConsultCall({ state: "active" });
      const runAgentTurn = vi.fn();
      const handler = await startConsult(
        createRealtimeConfig({ fastContext: fastContextConfig(1_000) }),
        { session: createMockSessionRuntime({}), runCommandFromIngress: runAgentTurn } as never,
      );
      const { open, search } = registerFastContextMemoryProvider(consultRegistry);
      const consult = new AbortController();
      const pending = handler({ question: "Are the lights on?" }, consultCallId, {
        abortSignal: consult.signal,
      });
      if (state === "consult-aborted") {
        consult.abort(new Error("consult cancelled"));
        await expect(pending).rejects.toThrow("consult cancelled");
      } else {
        if (state === "call-ended") {
          await endConsultCall();
          await expect(pending).rejects.toThrow("no longer live");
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
