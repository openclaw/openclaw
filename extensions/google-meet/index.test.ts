import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createContext, Script } from "node:vm";
import { Command } from "commander";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import * as gatewayRuntime from "openclaw/plugin-sdk/gateway-runtime";
import {
  convertMeetingTtsAudioForBridge,
  createMeetingRealtimeEngineBindings,
  startMeetingAgentRealtimeEngine,
  startMeetingRealtimeEngine,
} from "openclaw/plugin-sdk/meeting-runtime";
import type { RealtimeTranscriptionProviderPlugin } from "openclaw/plugin-sdk/realtime-transcription";
import type { RealtimeVoiceProviderPlugin } from "openclaw/plugin-sdk/realtime-voice";
import { sleep } from "openclaw/plugin-sdk/runtime-env";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createRequireRecord, useMeetingTestState } from "openclaw/plugin-sdk/test-fixtures";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { registerGoogleMeetCli } from "./src/cli.js";
import { resolveGoogleMeetConfig } from "./src/config.js";
import { normalizeMeetUrl } from "./src/meet-url.js";
import { buildGoogleMeetPreflightReport, fetchGoogleMeetArtifacts } from "./src/meet.js";
import { registerCalendarActionTests } from "./src/test-support/calendar-action.test-helpers.js";
import {
  createTestMeetRealtimeAudioTransport,
  meetAudioBridge,
  meetLaunchedTab,
  meetBrowserState,
  meetRuntime,
  meetSession,
  MEET_URL,
  MEET_URL_EN,
  stubMeetArtifactsApi,
} from "./src/test-support/fixtures.test-helpers.js";
import {
  captureStdout,
  createGoogleMeetToolGatewayForTest,
  getMeetTool,
  invokeGoogleMeetGatewayMethodForTest,
  noopLogger,
  setupGoogleMeetPlugin,
  withPlatform,
} from "./src/test-support/plugin-harness.js";
import * as chromeTransport from "./src/transports/chrome.js";
import { GOOGLE_MEET_PLATFORM_ADAPTER } from "./src/transports/google-meet-platform-adapter.js";
import {
  buildMeetDtmfSequence,
  normalizeDialInNumber,
  prefixDtmfWait,
} from "./src/transports/twilio.js";

type GoogleMeetJoinResult = Awaited<ReturnType<ReturnType<typeof meetRuntime>["join"]>>;

let meetingTestState: ReturnType<typeof useMeetingTestState>;

vi.mock("./src/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./src/runtime.js")>();
  return {
    ...actual,
    GoogleMeetRuntime: class extends actual.GoogleMeetRuntime {
      constructor(...args: ConstructorParameters<typeof actual.GoogleMeetRuntime>) {
        super(...args);
        meetingTestState.track(this, {
          readWarnings: () => vi.mocked(args[0].logger.warn).mock.calls,
        });
      }
    },
  };
});

const testTempDirs = new Set<string>();

function createIsolatedTestDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  testTempDirs.add(dir);
  return dir;
}

type TestMeetVoiceBridgeRequest = Parameters<RealtimeVoiceProviderPlugin["createBridge"]>[0];

function createTestMeetVoiceProvider() {
  let request: TestMeetVoiceBridgeRequest | undefined;
  const bridge = {
    connect: vi.fn(async () => {}),
    sendAudio: vi.fn(),
    sendUserMessage: vi.fn(),
    setMediaTimestamp: vi.fn(),
    submitToolResult: vi.fn(),
    acknowledgeMark: vi.fn(),
    close: vi.fn(),
    triggerGreeting: vi.fn(),
    isConnected: vi.fn(() => true),
  };
  const provider: RealtimeVoiceProviderPlugin = {
    id: "openai",
    label: "OpenAI",
    autoSelectOrder: 1,
    resolveConfig: ({ rawConfig }) => rawConfig,
    isConfigured: () => true,
    createBridge: (nextRequest) => {
      request = nextRequest;
      return bridge;
    },
  };
  return {
    provider,
    requireRequest: () => {
      if (!request) {
        throw new Error("Expected realtime bridge callbacks");
      }
      return request;
    },
  };
}

const voiceCallMocks = vi.hoisted(() => ({
  joinMeetViaVoiceCallGateway: vi.fn(async () => ({
    callId: "call-1",
    dtmfSent: true,
    introSent: true,
  })),
  endMeetingVoiceCallGatewayCall: vi.fn(async () => {}),
  getMeetingVoiceCallGatewayCall: vi.fn(
    async (): Promise<{
      found: boolean;
      call?: { callId: string; state?: string; endedAt?: number; endReason?: string };
    }> => ({
      found: true,
      call: { callId: "call-1" },
    }),
  ),
  isMeetingVoiceCallMissingError: vi.fn((error: unknown) =>
    String(error).includes("Call not found"),
  ),
  speakMeetingViaVoiceCallGateway: vi.fn(async () => {}),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: vi.fn(async (params: { url: string; init?: RequestInit }) => ({
    response: await fetch(params.url, params.init),
    release: vi.fn(async () => {}),
  })),
}));

function requestUrl(input: RequestInfo | URL): URL {
  if (typeof input === "string") {
    return new URL(input);
  }
  if (input instanceof URL) {
    return input;
  }
  return new URL(input.url);
}

vi.mock("./src/voice-call-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/voice-call-gateway.js")>()),
  joinMeetViaVoiceCallGateway: voiceCallMocks.joinMeetViaVoiceCallGateway,
}));

vi.mock("openclaw/plugin-sdk/meeting-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/meeting-runtime")>();
  return {
    ...actual,
    endMeetingVoiceCallGatewayCall: voiceCallMocks.endMeetingVoiceCallGatewayCall,
    getMeetingVoiceCallGatewayCall: voiceCallMocks.getMeetingVoiceCallGatewayCall,
    isMeetingVoiceCallMissingError: voiceCallMocks.isMeetingVoiceCallMissingError,
    speakMeetingViaVoiceCallGateway: voiceCallMocks.speakMeetingViaVoiceCallGateway,
  };
});

let localBrowserGatewayRequestHandler: NonNullable<
  Parameters<typeof setupGoogleMeetPlugin>[2]
>["gatewayRequestHandler"];

function setup(
  config?: Parameters<typeof setupGoogleMeetPlugin>[1],
  options?: Parameters<typeof setupGoogleMeetPlugin>[2],
) {
  const harness = setupGoogleMeetPlugin(plugin, config, {
    ...options,
    ...(localBrowserGatewayRequestHandler
      ? {
          gatewayAvailable: true,
          gatewayRequestHandler: localBrowserGatewayRequestHandler,
        }
      : {}),
  });
  vi.spyOn(gatewayRuntime, "callGatewayFromCli").mockImplementation(
    createGoogleMeetToolGatewayForTest(harness.methods),
  );
  return harness;
}

type GoogleMeetSetupOptions = NonNullable<Parameters<typeof setupGoogleMeetPlugin>[2]>;
type NodeInvokeHandler = NonNullable<GoogleMeetSetupOptions["nodesInvokeHandler"]>;
type NodeBrowserRequest = {
  path?: string;
  body?: { targetId?: string; url?: string };
};
type NodeBrowserTab = {
  targetId: string;
  title: string;
  url: string;
};

function createNodeBrowserScenario(params: {
  tabs: NodeBrowserTab[] | (() => NodeBrowserTab[]);
  targetId?: string;
  open?: (request: NodeBrowserRequest) => NodeBrowserTab;
  focus?: boolean;
  grantPermissions?: boolean;
  navigate?: (request: NodeBrowserRequest) => Record<string, unknown>;
  inspect?: (request: NodeBrowserRequest) => Record<string, unknown>;
  nodeCommand?: (command: string, request: NodeBrowserRequest) => unknown;
}): NodeInvokeHandler {
  return async ({ command, params: rawParams }) => {
    const request = rawParams as NodeBrowserRequest;
    if (command !== "browser.proxy") {
      if (!params.nodeCommand) {
        throw new Error(`unexpected command ${command}`);
      }
      return params.nodeCommand(command, request);
    }
    if (request.path === "/tabs") {
      const tabs = typeof params.tabs === "function" ? params.tabs() : params.tabs;
      return { payload: { result: { running: true, tabs } } };
    }
    if (request.path === "/tabs/open" && params.open) {
      return { payload: { result: params.open(request) } };
    }
    if (request.path === "/tabs/focus" && params.focus) {
      return { payload: { result: { ok: true } } };
    }
    if (request.path === "/permissions/grant" && params.grantPermissions) {
      return { payload: { result: { ok: true } } };
    }
    if (request.path === "/navigate" && params.navigate) {
      return { payload: { result: params.navigate(request) } };
    }
    if (request.path === "/act" && params.inspect) {
      return browserProxyPayload({
        ok: true,
        targetId: request.body?.targetId ?? params.targetId,
        result: JSON.stringify(params.inspect(request)),
      });
    }
    throw new Error(`unexpected browser proxy path ${request.path}`);
  };
}

function requireNodeInvocation(
  nodesInvoke: { mock: { calls: unknown[][] } },
  match: { command?: string; path: string },
): Record<string, unknown> {
  const call = nodesInvoke.mock.calls
    .map(([raw]) => requireRecord(raw, "node invoke"))
    .find(
      (entry) =>
        (match.command === undefined || entry.command === match.command) &&
        requireRecord(entry.params, "node invoke params").path === match.path,
    );
  if (!call) {
    throw new Error(`Expected node invoke ${JSON.stringify(match)}`);
  }
  return call;
}

function createChromeLifecycleRuntime(config: Record<string, unknown> = {}) {
  return meetRuntime(
    {
      defaultTransport: "chrome",
      defaultMode: "agent",
      realtime: { introMessage: "" },
      ...config,
    },
    noopLogger,
  );
}

function twilioJoinRequest() {
  return {
    action: "join" as const,
    url: MEET_URL,
    dialInNumber: "+15551234567",
    pin: "123456",
  };
}

const requireRecord = createRequireRecord("record", "expected-label-object-capitalized");

function requireSetupCheck(checks: unknown[] | undefined, id: string): Record<string, unknown> {
  const check = checks
    ?.map((item) => requireRecord(item, "setup check"))
    .find((item) => item.id === id);
  if (!check) {
    throw new Error(`Expected setup check ${id}`);
  }
  return check;
}

type TwilioSetupCredentials = {
  accountSid: string;
  authToken: string;
  fromNumber: string;
};

type TwilioVoiceCallEntry = {
  enabled: boolean;
  config?: {
    provider?: string;
    publicUrl?: string;
    fromNumber?: string;
    twilio?: { accountSid?: string; authToken?: string };
  };
};

async function runTwilioSetupStatus(params: {
  env?: TwilioSetupCredentials;
  googleMeetConfig?: NonNullable<Parameters<typeof setup>[0]>;
  includeVoiceCallInAllowlist?: boolean;
  voiceCallEntry?: TwilioVoiceCallEntry | null;
  request?: Record<string, unknown>;
}) {
  const env = params.env ?? {
    accountSid: "AC123",
    authToken: "secret",
    fromNumber: "+15550001234",
  };
  vi.stubEnv("TWILIO_ACCOUNT_SID", env.accountSid);
  vi.stubEnv("TWILIO_AUTH_TOKEN", env.authToken);
  vi.stubEnv("TWILIO_FROM_NUMBER", env.fromNumber);
  const voiceCallEntry =
    params.voiceCallEntry === undefined
      ? {
          enabled: true,
          config: {
            provider: "twilio",
            publicUrl: "https://voice.example.com/voice/webhook",
          },
        }
      : params.voiceCallEntry;
  const { tools } = setup(params.googleMeetConfig ?? { defaultTransport: "chrome" }, {
    fullConfig: {
      plugins: {
        allow: [
          "google-meet",
          ...(params.includeVoiceCallInAllowlist === false ? [] : ["voice-call"]),
        ],
        entries: voiceCallEntry ? { "voice-call": voiceCallEntry } : {},
      },
    },
  });
  return await getMeetTool({ tools }).execute("id", {
    action: "setup_status",
    ...params.request,
  });
}

async function getTwilioVoiceCallCredentialsCheck(params: {
  env: TwilioSetupCredentials;
  configured?: Partial<TwilioSetupCredentials>;
}): Promise<Record<string, unknown>> {
  const result = await runTwilioSetupStatus({
    env: params.env,
    googleMeetConfig: {
      defaultTransport: "chrome-node",
      chromeNode: { node: "parallels-macos" },
    },
    voiceCallEntry: {
      enabled: true,
      config: {
        provider: "twilio",
        publicUrl: "https://voice.example.com/voice/webhook",
        fromNumber: params.configured?.fromNumber,
        twilio: {
          accountSid: params.configured?.accountSid,
          authToken: params.configured?.authToken,
        },
      },
    },
  });
  return requireSetupCheck(result.details.checks, "twilio-voice-call-credentials");
}

function createCapturedBrowserRuntime(
  request: (params: Record<string, unknown>) => Promise<unknown>,
) {
  return {
    gateway: {
      isAvailable: async () => true,
      request: async (_method: string, params: Record<string, unknown>) => await request(params),
      async readSessionFacts() {
        throw new Error("Unexpected session facts request");
      },
    },
    system: {
      runCommandWithTimeout: async () => ({ code: 0, stdout: "BlackHole 2ch", stderr: "" }),
    },
  } as never;
}

function meetButton(label: string, disabled = false) {
  return {
    disabled,
    innerText: "",
    textContent: "",
    click: vi.fn(),
    getAttribute: vi.fn((name: string) => (name === "aria-label" ? label : null)),
  };
}

function createCaptionPageContext(buttons: () => unknown[], window: Record<string, unknown> = {}) {
  return createContext({
    Date,
    JSON,
    String,
    crypto: { randomUUID: () => "caption-epoch" },
    document: {
      body: { innerText: "", textContent: "" },
      title: "Meet",
      querySelector: vi.fn(() => null),
      querySelectorAll: vi.fn((selector: string) => (selector === "button" ? buttons() : [])),
    },
    location: { href: MEET_URL, hostname: "meet.google.com" },
    MutationObserver: class {
      observe = vi.fn();
    },
    window,
  });
}

async function captureMeetStatusScript(params: {
  autoJoin: boolean;
  captionSessionId?: string;
  mode: "agent" | "transcribe";
}) {
  let script: string | undefined;
  const baseConfig = resolveGoogleMeetConfig({});
  const config = {
    ...baseConfig,
    chrome: {
      ...baseConfig.chrome,
      autoJoin: params.autoJoin,
      reuseExistingTab: false,
      waitForInCallMs: 0,
    },
  };
  const runtime = createCapturedBrowserRuntime(async (request) => {
    if (request.path === "/tabs" || request.path === "/tabs/open") {
      const tab = {
        targetId: "local-meet-tab",
        title: "Meet",
        url: MEET_URL_EN,
      };
      return request.path === "/tabs" ? { tabs: [tab] } : tab;
    }
    if (request.path === "/tabs/focus" || request.path === "/permissions/grant") {
      return { ok: true };
    }
    if (request.path === "/act") {
      script = requireRecord(request.body, "Meet status request body").fn as string;
      return {
        result: JSON.stringify({
          manualAction: {
            reason: "meet-admission-required",
            message: "Waiting for admission",
          },
        }),
      };
    }
    throw new Error(`unexpected browser request path ${String(request.path)}`);
  });
  if (params.mode === "agent") {
    await chromeTransport.recoverCurrentMeetTab({
      runtime,
      config,
      mode: "agent",
      readOnly: false,
      url: MEET_URL,
    });
  } else {
    await chromeTransport.launchChromeMeet({
      runtime,
      config,
      fullConfig: {},
      meetingSessionId: params.captionSessionId ?? "session-1",
      mode: params.mode,
      url: MEET_URL,
      logger: noopLogger,
    });
  }
  if (!script) {
    throw new Error("Google Meet status script was not sent through browser control");
  }
  return script;
}

async function captureMeetLeaveScript() {
  let script: string | undefined;
  const config = resolveGoogleMeetConfig({});
  await chromeTransport.leaveChromeMeet({
    runtime: createCapturedBrowserRuntime(async (request) => {
      if (request.path === "/tabs") {
        return {
          tabs: [
            {
              targetId: "local-meet-tab",
              title: "Meet",
              url: MEET_URL_EN,
            },
          ],
        };
      }
      if (request.path === "/act") {
        script = requireRecord(request.body, "Meet leave request body").fn as string;
        return { result: JSON.stringify({ departed: true, urlMatched: true }) };
      }
      throw new Error(`unexpected browser request path ${String(request.path)}`);
    }),
    config,
    meetingSessionId: "session-1",
    meetingUrl: MEET_URL,
    tab: { targetId: "local-meet-tab", openedByPlugin: false },
  });
  if (!script) {
    throw new Error("Google Meet leave script was not sent through browser control");
  }
  return script;
}

function browserProxyPayload(result: unknown) {
  return { payload: { result } };
}

function setupCreate(config?: Parameters<typeof setup>[0], options?: Parameters<typeof setup>[1]) {
  return setup(
    { defaultTransport: "chrome-node", chromeNode: { node: "parallels-macos" }, ...config },
    options,
  );
}

type BrowserProxyBody = {
  timeoutMs?: number;
  fn?: string;
  targetId?: string;
  url?: string;
};

type BrowserProxyTab = {
  targetId: string;
  title?: string;
  url?: string;
};

function browserCreateResult(meetingUri: string) {
  return { meetingUri, browserUrl: meetingUri, browserTitle: "Meet" };
}

function createBrowserProxyHandler(options: {
  act: (body: BrowserProxyBody) => unknown;
  handleChromeStart?: boolean;
  navigateTo?: BrowserProxyTab;
  openedTargetId?: string | ((url: string | undefined) => string);
  tabs?: BrowserProxyTab[];
}) {
  return async (params: { command: string; params?: unknown }) => {
    if (params.command === "googlemeet.chrome" && options.handleChromeStart) {
      return { payload: { launched: true } };
    }
    if (params.command !== "browser.proxy") {
      throw new Error(`unexpected node command ${params.command}`);
    }
    const proxy = params.params as { path?: string; body?: BrowserProxyBody };
    switch (proxy.path) {
      case "/tabs":
        return browserProxyPayload({ tabs: options.tabs ?? [] });
      case "/tabs/open": {
        const targetId =
          typeof options.openedTargetId === "function"
            ? options.openedTargetId(proxy.body?.url)
            : (options.openedTargetId ?? "tab-1");
        return browserProxyPayload({
          targetId,
          title: "Meet",
          url: proxy.body?.url,
        });
      }
      case "/tabs/focus":
      case "/permissions/grant":
        return browserProxyPayload({ ok: true });
      case "/navigate":
        if (options.navigateTo) {
          return browserProxyPayload(options.navigateTo);
        }
        break;
      case "/act":
        return browserProxyPayload({
          ok: true,
          targetId: proxy.body?.targetId,
          result: await options.act(proxy.body ?? {}),
        });
      case undefined:
        break;
    }
    throw new Error(`unexpected browser proxy path ${proxy.path}`);
  };
}

function expectBrowserProxyCall(
  nodesInvoke: ReturnType<typeof setup>["nodesInvoke"],
  proxyPath: string,
  body: BrowserProxyBody,
) {
  expect(nodesInvoke).toHaveBeenCalledWith(
    expect.objectContaining({
      command: "browser.proxy",
      params: expect.objectContaining({ path: proxyPath, body: expect.objectContaining(body) }),
    }),
  );
}

describe("google-meet plugin", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const mock of Object.values(voiceCallMocks)) {
      mock.mockReset();
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    localBrowserGatewayRequestHandler = undefined;
    vi.restoreAllMocks();
    for (const dir of testTempDirs) {
      rmSync(dir, { force: true, recursive: true });
    }
    testTempDirs.clear();
  });

  afterAll(() => {
    vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
    vi.doUnmock("openclaw/plugin-sdk/meeting-runtime");
    vi.doUnmock("./src/voice-call-gateway.js");
    vi.resetModules();
  });

  meetingTestState = useMeetingTestState(createOpenClawTestState);

  it("uses voiceProvider for bidi and transcriptionProvider for agent mode resolution", async () => {
    const voice = createTestMeetVoiceProvider();
    const voiceProviders: RealtimeVoiceProviderPlugin[] = [
      {
        id: "openai",
        label: "OpenAI",
        autoSelectOrder: 1,
        isConfigured: () => true,
        createBridge: () => {
          throw new Error("unused");
        },
      },
      {
        ...voice.provider,
        id: "google",
        label: "Google",
        autoSelectOrder: 2,
      },
    ];
    const createSession = vi.fn(() => ({
      connect: vi.fn(async () => {}),
      sendAudio: vi.fn(),
      close: vi.fn(),
      isConnected: vi.fn(() => true),
    }));
    const transcriptionProviders: RealtimeTranscriptionProviderPlugin[] = [
      {
        id: "openai",
        label: "OpenAI",
        autoSelectOrder: 1,
        isConfigured: () => true,
        createSession,
      },
    ];
    const config = resolveGoogleMeetConfig({
      realtime: {
        provider: "openai",
        transcriptionProvider: "openai",
        voiceProvider: "google",
        model: "gemini-2.5-flash-native-audio-preview-12-2025",
      },
    });

    const engineParams = { config, fullConfig: {}, runtime: {} as never, logger: noopLogger };
    const bindings = createMeetingRealtimeEngineBindings({
      platform: GOOGLE_MEET_PLATFORM_ADAPTER,
      ...engineParams,
    });
    const voiceTransport = createTestMeetRealtimeAudioTransport();
    const voiceHandle = await startMeetingRealtimeEngine({
      ...engineParams,
      ...bindings,
      meetingSessionId: "provider-resolution-voice",
      providers: voiceProviders,
      transport: voiceTransport.transport,
    });
    expect(voiceHandle.providerId).toBe("google");
    expect(voice.requireRequest().providerConfig).toEqual({
      model: "gemini-2.5-flash-native-audio-preview-12-2025",
    });
    await voiceHandle.stop();

    const transcriptionTransport = createTestMeetRealtimeAudioTransport();
    const transcriptionHandle = await startMeetingAgentRealtimeEngine({
      ...engineParams,
      ...bindings,
      meetingSessionId: "provider-resolution-transcription",
      providers: transcriptionProviders,
      transport: transcriptionTransport.transport,
    });
    expect(transcriptionHandle.providerId).toBe("openai");
    expect(createSession).toHaveBeenCalledOnce();
    await transcriptionHandle.stop();
  });

  it("requires explicit Meet URLs", () => {
    expect(normalizeMeetUrl(MEET_URL)).toBe(MEET_URL);
    expect(normalizeMeetUrl("https://meet.google.com/meet/abc-defg-hij?authuser=1&hl=en")).toBe(
      "https://meet.google.com/abc-defg-hij?authuser=1&hl=en",
    );
    expect(() => normalizeMeetUrl("https://example.com/abc-defg-hij")).toThrow("meet.google.com");
    expect(() => normalizeMeetUrl("https://user@meet.google.com/abc-defg-hij")).toThrow(
      "meet.google.com",
    );
    expect(() => normalizeMeetUrl("https://meet.google.com:444/abc-defg-hij")).toThrow(
      "meet.google.com",
    );
  });

  it("registers the node-host command used by chrome-node transport", () => {
    const { nodeHostCommands, nodeInvokePolicies } = setup();

    const command = nodeHostCommands.find(
      (entry): entry is Record<string, unknown> =>
        isRecord(entry) && entry.command === "googlemeet.chrome",
    );
    if (!command) {
      throw new Error("expected googlemeet.chrome node host command");
    }
    expect(command.cap).toBe("google-meet");
    expect(command.dangerous).toBe(true);
    expect(typeof command.handle).toBe("function");
    expect(nodeInvokePolicies).toHaveLength(1);
    expect(nodeInvokePolicies[0]).toMatchObject({
      commands: ["googlemeet.chrome"],
      dangerous: true,
    });
  });

  it("keeps local Chrome talk-back available on Linux and blocks unsupported hosts", async () => {
    const { cliRegistrations, methods, tools } = setup(undefined, { registerPlatform: "linux" });
    const tool = getMeetTool({ tools });
    const callGatewayFromCli = vi.fn(async () => ({ ok: true }));
    vi.spyOn(gatewayRuntime, "callGatewayFromCli").mockImplementation(callGatewayFromCli);

    expect(tools).toHaveLength(1);
    expect(cliRegistrations).toHaveLength(1);
    expect(methods.has("googlemeet.setup")).toBe(true);

    const joined = await withPlatform("linux", () =>
      tool.execute("linux-agent", { action: "join" }),
    );
    expect(joined.details).toEqual({ ok: true });
    expect(callGatewayFromCli).toHaveBeenCalledOnce();
    expect(callGatewayFromCli).toHaveBeenNthCalledWith(
      1,
      "googlemeet.join",
      expect.any(Object),
      { action: "join" },
      { progress: false, scopes: ["operator.admin"] },
    );

    const transcribed = await tool.execute("linux-transcribe", {
      action: "join",
      mode: "transcribe",
    });
    expect(transcribed.details).toEqual({ ok: true });
    expect(callGatewayFromCli).toHaveBeenCalledTimes(2);
    expect(callGatewayFromCli).toHaveBeenNthCalledWith(
      2,
      "googlemeet.join",
      expect.any(Object),
      { action: "join", mode: "transcribe" },
      { progress: false, scopes: ["operator.admin"] },
    );

    const blocked = await withPlatform("win32", () =>
      tool.execute("windows-agent", { action: "join" }),
    );
    expect(blocked.details).toEqual({
      error:
        "Google Meet local Chrome talk-back audio requires macOS with BlackHole 2ch or Linux with PipeWire-Pulse. On this host, use mode: transcribe, transport: twilio, or a supported chrome-node.",
    });
    expect(callGatewayFromCli).toHaveBeenCalledTimes(2);

    const remote = await tool.execute("linux-chrome-node", {
      action: "join",
      transport: "chrome-node",
    });
    expect(remote.details).toEqual({ ok: true });
    expect(callGatewayFromCli).toHaveBeenCalledTimes(3);
    expect(callGatewayFromCli).toHaveBeenNthCalledWith(
      3,
      "googlemeet.join",
      expect.any(Object),
      { action: "join", transport: "chrome-node" },
      { progress: false, scopes: ["operator.admin"] },
    );
  });

  it("keeps all conference records available when requested", async () => {
    const fetchMock = stubMeetArtifactsApi();

    await fetchGoogleMeetArtifacts({
      accessToken: "token",
      meeting: "abc-defg-hij",
      pageSize: 2,
      allConferenceRecords: true,
    });

    const listCall = fetchMock.mock.calls.find(([input]) => {
      const url = requestUrl(input);
      return url.pathname === "/v2/conferenceRecords";
    });
    if (!listCall) {
      throw new Error("Expected conferenceRecords.list fetch call");
    }
    const listUrl = requestUrl(listCall[0]);
    expect(listUrl.searchParams.get("pageSize")).toBe("2");
    expect(listUrl.searchParams.get("filter")).toBe('space.name = "spaces/abc-defg-hij"');
  });

  it("surfaces Developer Preview acknowledgment blockers in preflight reports", () => {
    const report = buildGoogleMeetPreflightReport({
      input: "abc-defg-hij",
      space: { name: "spaces/abc-defg-hij" },
      previewAcknowledged: false,
      tokenSource: "cached-access-token",
    });
    expect(report.resolvedSpaceName).toBe("spaces/abc-defg-hij");
    expect(report.previewAcknowledged).toBe(false);
    expect(report.blockers).toHaveLength(1);
    expect(report.blockers[0]).toContain("Developer Preview Program");
  });

  it("builds Twilio dial plans from a PIN", () => {
    expect(normalizeDialInNumber("+1 (555) 123-4567")).toBe("+15551234567");
    expect(buildMeetDtmfSequence({ pin: "123 456" })).toBe("123456#");
    expect(buildMeetDtmfSequence({ dtmfSequence: "ww123#" })).toBe("ww123#");
    expect(prefixDtmfWait("123456#", 12000)).toBe("wwwwwwwwwwwwwwwwwwwwwwww123456#");
  });

  it.each([
    {
      label: "the invoking session key",
      config: { defaultTransport: "twilio" },
      options: {
        gatewayAvailable: true,
        toolContext: { sessionKey: "agent:support:pr103522-live" },
      },
      request: {
        dialInNumber: "+15551234567",
        agentId: "spoofed",
        requesterSessionKey: "agent:main:wrong",
      },
      trusted: true,
    },
    {
      label: "unsupported standalone agent routing",
      config: {},
      options: { toolContext: { agentId: "support", sessionKey: "agent:support:main" } },
      request: {},
      trusted: false,
    },
  ])("enforces join ownership from $label", async ({ config, options, request, trusted }) => {
    const { tools, gatewayRequest } = setup(config, options);
    const result = await getMeetTool({ tools }).execute("id", {
      action: "join",
      url: MEET_URL,
      ...request,
    });
    if (!request.dialInNumber) {
      expect(result.details.error).toContain("requires a Gateway-hosted agent run");
      return;
    }
    if (trusted) {
      expect(gatewayRequest).toHaveBeenCalledWith(
        "googlemeet.join",
        expect.objectContaining({
          agentId: "support",
          requesterSessionKey: "agent:support:pr103522-live",
        }),
        { timeoutMs: 60_000, scopes: ["operator.admin"] },
      );
    }
    expect(voiceCallMocks.joinMeetViaVoiceCallGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "support",
        sessionKey: `agent:support:google-meet:${result.details.session.id}`,
      }),
    );
  });

  it("keeps test-listen probes on the agent that invoked the tool", async () => {
    const { tools, gatewayRequest } = setup(
      { defaultTransport: "chrome-node" },
      {
        gatewayAvailable: true,
        toolContext: { agentId: "Support", sessionKey: "agent:support:main" },
        browserActResult: {
          inCall: true,
          captioning: true,
          transcriptLines: 1,
          lastCaptionText: "hello from the meeting",
          title: "Meet call",
          url: MEET_URL,
        },
      },
    );
    const tool = getMeetTool({ tools });

    const result = await tool.execute("id", {
      action: "test_listen",
      url: MEET_URL,
      timeoutMs: "100",
    });

    expect(gatewayRequest).toHaveBeenCalledWith(
      "googlemeet.testListen",
      expect.objectContaining({
        agentId: "support",
        requesterSessionKey: "agent:support:main",
      }),
      { timeoutMs: 60_000, scopes: ["operator.admin"] },
    );
    expect(result.details.session.agentId).toBe("support");
    expect(result.details.listenVerified).toBe(true);
  });

  it("does not accept agent routing from an external gateway caller", async () => {
    const { methods } = setup({ defaultTransport: "twilio" });

    await invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.join", {
      url: MEET_URL,
      dialInNumber: "+15551234567",
      agentId: "spoofed",
    });

    expect(voiceCallMocks.joinMeetViaVoiceCallGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: undefined,
        sessionKey: expect.stringMatching(/^voice:google-meet:meet_/),
      }),
    );
  });

  it("explains that Twilio joins need dial-in details", async () => {
    const tool = getMeetTool(setup({ defaultTransport: "twilio" }));

    const result = await tool.execute("id", {
      action: "join",
      url: MEET_URL,
    });

    expect(result.details.error).toContain("Twilio transport requires a Meet dial-in phone number");
    expect(result.details.error).toContain("Google Meet URLs do not include dial-in details");
  });

  it.each([
    {
      label: "an authoritative end reason",
      status: {
        found: true,
        call: { callId: "call-1", state: "completed", endReason: "completed" },
      },
      redial: true,
    },
    {
      label: "a temporary status failure",
      status: new Error("temporary voice gateway failure"),
      redial: false,
    },
  ])("reconciles Twilio reuse after $label", async ({ status, redial }) => {
    if (status instanceof Error) {
      voiceCallMocks.getMeetingVoiceCallGatewayCall.mockRejectedValueOnce(status);
    } else {
      voiceCallMocks.getMeetingVoiceCallGatewayCall.mockResolvedValueOnce(status);
    }
    const tool = getMeetTool(setup({ defaultTransport: "twilio" }));
    const request = twilioJoinRequest();
    const first = await tool.execute("first", request);
    const second = await tool.execute("second", request);

    expect(first.details.session.state).toBe(redial ? "ended" : "active");
    expect(voiceCallMocks.joinMeetViaVoiceCallGateway).toHaveBeenCalledTimes(redial ? 2 : 1);
    if (redial) {
      expect(first.details.session.notes).toContain("Voice Call is no longer active.");
      expect(second.details.session.id).not.toBe(first.details.session.id);
    } else {
      expect(second.details.session.id).toBe(first.details.session.id);
    }
  });

  it("serializes concurrent identical Twilio joins", async () => {
    const dialing = createDeferred<{ callId: string; dtmfSent: boolean; introSent: boolean }>();
    voiceCallMocks.joinMeetViaVoiceCallGateway.mockReturnValueOnce(dialing.promise);
    const runtime = meetRuntime({ defaultTransport: "twilio" }, noopLogger);
    const request = {
      url: MEET_URL,
      dialInNumber: "+15551234567",
      pin: "123456",
    };

    const firstJoin = runtime.join(request);
    await vi.waitFor(() => {
      expect(voiceCallMocks.joinMeetViaVoiceCallGateway).toHaveBeenCalledOnce();
    });
    const secondJoin = runtime.join(request);
    await Promise.resolve();
    expect(voiceCallMocks.joinMeetViaVoiceCallGateway).toHaveBeenCalledOnce();

    dialing.resolve({ callId: "call-1", dtmfSent: true, introSent: true });
    const [first, second] = await Promise.all([firstJoin, secondJoin]);

    expect(second.session.id).toBe(first.session.id);
    expect(voiceCallMocks.joinMeetViaVoiceCallGateway).toHaveBeenCalledOnce();
  });

  it("does not delegate Twilio speech after leave", async () => {
    const tool = getMeetTool(setup({ defaultTransport: "twilio" }));
    const joined = await tool.execute("id", twilioJoinRequest());
    const sessionId = requireRecord(joined.details.session, "joined Twilio session").id;
    await tool.execute("id", { action: "leave", sessionId });
    expect(voiceCallMocks.endMeetingVoiceCallGatewayCall).toHaveBeenCalledWith({
      gateway: expect.any(Object),
      callId: "call-1",
    });
    voiceCallMocks.speakMeetingViaVoiceCallGateway.mockClear();
    const spoken = await tool.execute("id", {
      action: "speak",
      sessionId,
      message: "Do not send this.",
    });
    expect(requireRecord(spoken.details, "spoken details").spoken).toBe(false);
    expect(spoken.details.found).toBe(true);
    expect(voiceCallMocks.speakMeetingViaVoiceCallGateway).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "agent-mode external bridge",
      config: {
        defaultMode: "agent",
        defaultTransport: "chrome",
        chrome: {
          audioBridgeCommand: ["bridge", "start"],
          audioInputCommand: ["capture-meet"],
          audioOutputCommand: ["play-meet"],
        },
      },
      checkId: "audio-bridge",
      message: "chrome.audioBridgeCommand is bidi-only",
      contains: true,
      failingCommand: undefined,
      observe: false,
    },
    {
      label: "missing virtual audio device",
      config: { defaultTransport: "chrome" },
      checkId: "chrome-local-audio-device",
      message: "BlackHole 2ch audio device not found",
      contains: true,
      failingCommand: "system_profiler",
      observe: false,
    },
    {
      label: "missing capture command",
      config: {
        defaultTransport: "chrome",
        chrome: { bargeInInputCommand: ["missing-barge-capture"] },
      },
      checkId: "chrome-local-audio-commands",
      message: "Chrome audio command missing: missing-barge-capture",
      contains: false,
      failingCommand: "missing-barge-capture",
      observe: false,
    },
    {
      label: "observe-only mode",
      config: { defaultMode: "transcribe", defaultTransport: "chrome" },
      checkId: "audio-bridge",
      message: "Chrome observe-only mode does not require a realtime audio bridge",
      contains: false,
      failingCommand: undefined,
      observe: true,
    },
  ])(
    "checks Chrome audio setup for $label",
    async ({ config, checkId, message, contains, failingCommand, observe }) => {
      await withPlatform("darwin", async () => {
        const { tools, runCommandWithTimeout } = setup(config, {
          runCommandWithTimeoutHandler: async (argv) => {
            if (observe) {
              return { code: 1, stdout: "Built-in Output", stderr: "" };
            }
            if (argv[0]?.endsWith("system_profiler")) {
              return {
                code: 0,
                stdout: failingCommand === "system_profiler" ? "Built-in Output" : "BlackHole 2ch",
                stderr: "",
              };
            }
            return {
              code: argv[0] === "/bin/sh" && argv.at(-1) === failingCommand ? 1 : 0,
              stdout: "",
              stderr: "",
            };
          },
        });
        const result = await getMeetTool({ tools }).execute("id", {
          action: "setup_status",
          transport: "chrome",
          ...(observe ? { mode: "transcribe" } : {}),
        });
        expect(result.details.ok).toBe(observe);
        const check = requireSetupCheck(result.details.checks, checkId);
        expect(check.ok).toBe(observe);
        if (contains) {
          expect(check.message).toContain(message);
        } else {
          expect(check.message).toBe(message);
        }
        if (observe) {
          expect(
            result.details.checks?.filter((item) => item.id === "chrome-local-audio-device"),
          ).toStrictEqual([]);
          expect(runCommandWithTimeout).not.toHaveBeenCalled();
        }
      });
    },
  );

  it("exports artifact bundles through the tool", async () => {
    stubMeetArtifactsApi();
    const outputDir = path.join(
      createIsolatedTestDir("openclaw-google-meet-export-"),
      process.platform === "win32" ? "bundle" : "bundle ",
    );
    const result = await getMeetTool(setup()).execute("id", {
      action: "export",
      accessToken: "token",
      expiresAt: Date.now() + 120_000,
      outputDir,
      meeting: "abc-defg-hij",
      includeDocumentBodies: true,
      zip: true,
    });
    const manifest = requireRecord(
      JSON.parse(readFileSync(path.join(outputDir, "manifest.json"), "utf8")),
      "export manifest",
    );
    expect(manifest?.files).toEqual([
      "summary.md",
      "attendance.csv",
      "transcript.md",
      "artifacts.json",
      "attendance.json",
      "manifest.json",
    ]);
    expect(result.details.files).toContain(path.join(outputDir, "manifest.json"));
    expect(result.details.zipFile).toBe(`${outputDir}.zip`);
    expect(manifest?.request).toEqual({
      meeting: "abc-defg-hij",
      includeDocumentBodies: true,
      includeTranscriptEntries: true,
      allConferenceRecords: false,
      mergeDuplicateParticipants: true,
    });
    expect(manifest?.counts).toEqual({
      conferenceRecords: 1,
      artifacts: 1,
      recordings: 1,
      transcripts: 1,
      transcriptEntries: 1,
      smartNotes: 1,
      attendanceRows: 1,
      warnings: 0,
    });
  });

  registerCalendarActionTests(() => getMeetTool(setup()));

  it("fails setup status when the configured Chrome node is not connected", async () => {
    const { tools } = setup(
      {
        defaultTransport: "chrome-node",
        chromeNode: { node: "parallels-macos" },
      },
      {
        nodesListResult: {
          nodes: [
            {
              nodeId: "node-1",
              displayName: "parallels-macos",
              connected: false,
              caps: [],
              commands: [],
              remoteIp: "192.168.0.25",
            },
          ],
        },
      },
    );
    const tool = getMeetTool({ tools });

    const result = await tool.execute("id", { action: "setup_status" });

    expect(result.details.ok).toBe(false);
    const check = requireSetupCheck(result.details.checks, "chrome-node-connected");
    expect(check.ok).toBe(false);
    expect(check.message).toContain("parallels-macos");
    expect(check.message).toContain("offline");
    expect(check.message).toContain("missing googlemeet.chrome");
    expect(check.message).toContain("missing browser.proxy/browser capability");
  });

  it("reports a blank environment from number as missing", async () => {
    const check = await getTwilioVoiceCallCredentialsCheck({
      env: { accountSid: "AC123", authToken: "test-auth-token", fromNumber: "   " },
    });
    expect(check.ok).toBe(false);
  });

  it.each([
    {
      label: "missing plugin entry",
      params: { voiceCallEntry: null, request: { transport: "twilio" } },
      ok: false,
      checks: ["twilio-voice-call-plugin"],
    },
    {
      label: "request-provided dial-in",
      params: { request: { transport: "twilio", dialInNumber: "+15551234567" } },
      ok: true,
      checks: ["twilio-dial-plan"],
    },
    {
      label: "a private webhook",
      params: {
        googleMeetConfig: { defaultTransport: "twilio" },
        voiceCallEntry: {
          enabled: true,
          config: { provider: "twilio", publicUrl: "http://[fd00::1]/voice/webhook" },
        },
      },
      ok: false,
      checks: ["twilio-voice-call-webhook"],
    },
  ])("reports Twilio setup with $label", async ({ params, ok, checks }) => {
    const result = await runTwilioSetupStatus(params);
    expect(result.details.ok).toBe(ok);
    for (const id of checks) {
      const check = requireSetupCheck(result.details.checks, id);
      expect(check.ok).toBe(ok);
      if (id === "twilio-dial-plan") {
        expect(check.message).toContain("request includes");
      }
    }
  });

  function mockLocalMeetBrowserRequestWithTabState(options?: {
    reused?: boolean;
    tabUrlAfterJoin?: string;
    nonFinalTranscriptGate?: Promise<void>;
    onNonFinalTranscriptRead?: () => void;
    shouldGateNonFinalTranscriptRead?: () => boolean;
    finalTranscript?: {
      droppedLines?: number;
      epoch?: string;
      lines: Array<{ at?: string; speaker?: string; text: string }>;
    };
    transcript?: {
      droppedLines?: number;
      epoch?: string;
      lines: Array<{ at?: string; speaker?: string; text: string }>;
    };
  }) {
    let joined = false;
    let leaveStep = 0;
    let openedTabUrl = options?.reused ? MEET_URL_EN : undefined;
    const callGatewayFromCli = vi.fn(
      async (
        _method: string,
        _opts: unknown,
        params?: unknown,
        _extra?: unknown,
      ): Promise<Record<string, unknown>> => {
        const request = params as {
          method?: string;
          path?: string;
          body?: { fn?: string; targetId?: string; url?: string };
        };
        if (request.path === "/tabs") {
          const currentTabUrl = joined ? (options?.tabUrlAfterJoin ?? openedTabUrl) : openedTabUrl;
          return {
            tabs: openedTabUrl
              ? [{ targetId: "local-meet-tab", title: "Meet", url: currentTabUrl }]
              : [],
          };
        }
        if (request.path === "/tabs/open") {
          openedTabUrl = request.body?.url;
          return { targetId: "local-meet-tab", title: "Meet", url: openedTabUrl };
        }
        if (request.path === "/tabs/focus") {
          return { ok: true };
        }
        if (request.path === "/navigate") {
          openedTabUrl = request.body?.url ?? openedTabUrl;
          return { targetId: request.body?.targetId, url: openedTabUrl };
        }
        if (request.path === "/permissions/grant") {
          return { ok: true };
        }
        if (request.method === "DELETE" && request.path === "/tabs/local-meet-tab") {
          if (options?.reused) {
            throw new Error("leave must not close a reused user-owned tab");
          }
          openedTabUrl = undefined;
          return { ok: true };
        }
        if (request.path === "/act") {
          const script = String(request.body?.fn);
          if (script.includes("const expectedSessionId =")) {
            const finalizing = script.includes("if (true &&");
            if (!finalizing && options?.shouldGateNonFinalTranscriptRead?.() === true) {
              options?.onNonFinalTranscriptRead?.();
              await options?.nonFinalTranscriptGate;
            }
            const responseTranscript = finalizing
              ? (options?.finalTranscript ?? options?.transcript)
              : options?.transcript;
            return {
              result: JSON.stringify({
                urlMatched: options?.tabUrlAfterJoin?.includes("/abc-defg-hij") !== false,
                droppedLines: responseTranscript?.droppedLines ?? 0,
                epoch: responseTranscript?.epoch,
                lines: responseTranscript?.lines ?? [],
              }),
            };
          }
          if (String(request.body?.fn).includes("leaveAction")) {
            const currentUrl = options?.tabUrlAfterJoin ?? openedTabUrl;
            const urlMatched = currentUrl?.includes("/abc-defg-hij") === true;
            if (!urlMatched) {
              return { result: JSON.stringify({ departed: true, urlMatched: false }) };
            }
            leaveStep += 1;
            if (leaveStep === 1) {
              return {
                result: JSON.stringify({
                  departed: false,
                  leaveAction: "leave",
                  urlMatched: true,
                }),
              };
            }
            return {
              result: JSON.stringify({ departed: true, urlMatched: true }),
            };
          }
          joined = true;
          return { result: JSON.stringify(meetBrowserState({ micMuted: true })) };
        }
        throw new Error(`unexpected browser request path ${request.path}`);
      },
    );
    localBrowserGatewayRequestHandler = async (method, params, requestOptions) =>
      await callGatewayFromCli(method, {}, params, requestOptions);
    return callGatewayFromCli;
  }

  async function withLocalChromeMeetSession<T>(
    options: Parameters<typeof mockLocalMeetBrowserRequestWithTabState>[0],
    run: (context: {
      callGatewayFromCli: ReturnType<typeof mockLocalMeetBrowserRequestWithTabState>;
      methods: ReturnType<typeof setup>["methods"];
      joined: GoogleMeetJoinResult;
    }) => Promise<T>,
  ): Promise<T> {
    const callGatewayFromCli = mockLocalMeetBrowserRequestWithTabState(options);
    const { methods } = setup({ defaultMode: "transcribe", defaultTransport: "chrome" });
    const joined = (await invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.join", {
      url: MEET_URL,
    })) as GoogleMeetJoinResult;
    return await run({ callGatewayFromCli, methods, joined });
  }

  it("reads and snapshots the bounded transcript from the exact tracked tab", async () => {
    await withLocalChromeMeetSession(
      {
        transcript: {
          droppedLines: 2,
          lines: [
            { at: "2026-07-12T06:00:00.000Z", speaker: "Alice", text: "third line" },
            { at: "2026-07-12T06:00:01.000Z", speaker: "Bob", text: "fourth line" },
          ],
        },
      },
      async ({ callGatewayFromCli, methods, joined }) => {
        const beforeRead = callGatewayFromCli.mock.calls.length;
        const transcript = (await invokeGoogleMeetGatewayMethodForTest(
          methods,
          "googlemeet.transcript",
          { sessionId: joined.session.id, sinceIndex: 3 },
        )) as {
          droppedLines: number;
          startIndex: number;
          nextIndex: number;
          lines: Array<{ text: string }>;
        };
        expect(transcript).toMatchObject({ droppedLines: 2, startIndex: 3, nextIndex: 4 });
        expect(transcript.lines.map((line) => line.text)).toEqual(["fourth line"]);
        const readCalls = callGatewayFromCli.mock.calls.slice(beforeRead);
        expect(readCalls).toHaveLength(1);
        expect(requireRecord(readCalls[0]?.[2], "transcript request")).toMatchObject({
          method: "POST",
          path: "/act",
          body: { targetId: "local-meet-tab" },
        });

        await invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.leave", {
          sessionId: joined.session.id,
        });
        expect(noopLogger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining("durable transcript finalization queued for retry"),
        );
        const afterLeave = (await invokeGoogleMeetGatewayMethodForTest(
          methods,
          "googlemeet.transcript",
          { sessionId: joined.session.id },
        )) as { lines: Array<{ text: string }> };
        expect(afterLeave.lines.map((line) => line.text)).toEqual(["third line", "fourth line"]);

        await expect(
          invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.transcript", {
            sessionId: joined.session.id,
            sinceIndex: 1.5,
          }),
        ).rejects.toThrow("sinceIndex must be a non-negative safe integer");
      },
    );
  });

  it("refuses to read a tracked tab after it navigates away from the meeting", async () => {
    await withLocalChromeMeetSession(
      {
        tabUrlAfterJoin: "https://meet.google.com/lookup/unrelated",
        transcript: { lines: [{ text: "must not leak" }] },
      },
      async ({ methods, joined }) => {
        await expect(
          invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.transcript", {
            sessionId: joined.session.id,
          }),
        ).rejects.toThrow("tracked Meet tab no longer shows this session's meeting URL");
      },
    );
  });

  it("does not let a late active read replace the finalized leave snapshot", async () => {
    const readGate = createDeferred<void>();
    const readStarted = createDeferred<void>();
    let activeReads = 0;
    let gateNonFinalTranscriptReads = false;
    await withLocalChromeMeetSession(
      {
        transcript: { lines: [{ text: "partial" }] },
        finalTranscript: { lines: [{ text: "partial" }, { text: "complete caption" }] },
        nonFinalTranscriptGate: readGate.promise,
        shouldGateNonFinalTranscriptRead: () => gateNonFinalTranscriptReads,
        onNonFinalTranscriptRead: () => {
          activeReads += 1;
          readStarted.resolve();
        },
      },
      async ({ callGatewayFromCli, methods, joined }) => {
        gateNonFinalTranscriptReads = true;
        const lateRead = invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.transcript", {
          sessionId: joined.session.id,
        });
        await readStarted.promise;
        const secondRead = invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.transcript", {
          sessionId: joined.session.id,
        });
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
        expect(activeReads).toBe(1);
        const leaving = invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.leave", {
          sessionId: joined.session.id,
        });
        const repeatedLeave = invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.leave", {
          sessionId: joined.session.id,
        });
        readGate.resolve();
        await Promise.allSettled([lateRead, secondRead, leaving, repeatedLeave]);
        const finalCaptures = callGatewayFromCli.mock.calls.filter((call) => {
          const request = call[2] as { body?: { fn?: string } };
          const script = String(request.body?.fn);
          return script.includes("const expectedSessionId =") && script.includes("if (true &&");
        });
        expect(finalCaptures).toHaveLength(1);
        const result = (await invokeGoogleMeetGatewayMethodForTest(
          methods,
          "googlemeet.transcript",
          { sessionId: joined.session.id },
        )) as { lines: Array<{ text: string }> };
        expect(result.lines.map((line) => line.text)).toEqual(["partial", "complete caption"]);
      },
    );
  });

  it("leaves a reused tab untouched after it moves to another meeting", async () => {
    await withLocalChromeMeetSession(
      { reused: true, tabUrlAfterJoin: "https://meet.google.com/xyz-abcd-efg?hl=en" },
      async ({ callGatewayFromCli, methods, joined }) => {
        const left = await invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.leave", {
          sessionId: joined.session.id,
        });
        expect(left).toMatchObject({
          browserLeft: true,
          session: {
            notes: expect.arrayContaining([
              "Meet tab moved away from this session; left its current page untouched.",
            ]),
          },
        });
        expect(
          callGatewayFromCli.mock.calls.some((call) =>
            String((call[2] as { body?: { fn?: string } }).body?.fn).includes("leaveAction"),
          ),
        ).toBe(true);
        expect(
          callGatewayFromCli.mock.calls.some(
            (call) => (call[2] as { method?: string }).method === "DELETE",
          ),
        ).toBe(false);
      },
    );
  });

  it("meet leave script clicks the enabled Leave call button", async () => {
    const makeButton = (label: string, disabled = false, iconText?: string) => ({
      disabled,
      innerText: "",
      textContent: "",
      click: vi.fn(),
      getAttribute: vi.fn((name: string) => (name === "aria-label" ? label : null)),
      querySelector: vi.fn((selector: string) =>
        selector === "i" && iconText !== undefined ? { textContent: iconText } : null,
      ),
    });
    const leaveButton = makeButton("Leave call");
    const document = {
      querySelectorAll: vi.fn((selector: string) =>
        selector === "button" ? [makeButton("Turn on captions"), leaveButton] : [],
      ),
    };
    const context = createContext({
      JSON,
      String,
      URL,
      location: { href: MEET_URL_EN },
      document,
    });
    const leaveScript = await captureMeetLeaveScript();
    const run = new Script(`(${leaveScript})()`).runInContext(context) as string;

    expect(leaveButton.click).toHaveBeenCalledTimes(1);
    expect(JSON.parse(run)).toEqual({
      departed: false,
      leaveAction: "leave",
      urlMatched: true,
    });

    document.querySelectorAll.mockImplementation((selector: string) =>
      selector === "button" ? [makeButton("Leave call", true)] : [],
    );
    const runDisabled = new Script(`(${leaveScript})()`).runInContext(context) as string;
    expect(JSON.parse(runDisabled)).toEqual({ departed: false, urlMatched: true });

    const localizedLeave = makeButton("Anruf verlassen", false, "call_end");
    document.querySelectorAll.mockImplementation((selector: string) =>
      selector === "button"
        ? [makeButton("Untertitel aktivieren", false, "closed_caption_off"), localizedLeave]
        : [],
    );
    const runLocalized = new Script(`(${leaveScript})()`).runInContext(context) as string;
    expect(localizedLeave.click).toHaveBeenCalledTimes(1);
    expect(JSON.parse(runLocalized)).toEqual({
      departed: false,
      leaveAction: "leave",
      urlMatched: true,
    });

    const confirmLeave = makeButton("Leave meeting");
    document.querySelectorAll.mockImplementation((selector: string) =>
      selector === "button" ? [makeButton("End meeting for all"), confirmLeave] : [],
    );
    const runConfirmation = new Script(`(${leaveScript})()`).runInContext(context) as string;
    expect(confirmLeave.click).toHaveBeenCalledTimes(1);
    expect(JSON.parse(runConfirmation)).toEqual({
      departed: false,
      leaveAction: "confirm",
      urlMatched: true,
    });

    document.querySelectorAll.mockImplementation((selector: string) =>
      selector === "button" ? [makeButton("Rejoin")] : [],
    );
    const runDeparted = new Script(`(${leaveScript})()`).runInContext(context) as string;
    expect(JSON.parse(runDeparted)).toEqual({ departed: true, urlMatched: true });

    leaveButton.click.mockClear();
    context.location.href = "https://meet.google.com/xyz-abcd-efg?hl=en";
    document.querySelectorAll.mockImplementation((selector: string) =>
      selector === "button" ? [leaveButton] : [],
    );
    const runMoved = new Script(`(${leaveScript})()`).runInContext(context) as string;
    expect(leaveButton.click).not.toHaveBeenCalled();
    expect(JSON.parse(runMoved)).toEqual({ departed: true, urlMatched: false });
  });

  it("refreshes blocked realtime browser health read-only when status is requested", async () => {
    let openedTab = false;
    const { methods, nodesInvoke } = setup(
      {
        defaultMode: "agent",
        defaultTransport: "chrome-node",
      },
      {
        nodesInvokeHandler: createNodeBrowserScenario({
          tabs: () => (openedTab ? [{ targetId: "tab-1", title: "Meet", url: MEET_URL_EN }] : []),
          targetId: "tab-1",
          open: (request) => {
            openedTab = true;
            return {
              targetId: "tab-1",
              title: "Meet",
              url: request.body?.url ?? MEET_URL_EN,
            };
          },
          focus: true,
          grantPermissions: true,
          navigate: (request) => ({
            targetId: request.body?.targetId ?? "tab-1",
            url: request.body?.url ?? MEET_URL_EN,
          }),
          inspect: () => ({
            inCall: false,
            manualAction: {
              reason: "meet-audio-choice-required",
              message: "Choose the Meet microphone path manually.",
            },
            title: "Meet",
            url: MEET_URL,
          }),
          nodeCommand: () => ({ payload: { launched: openedTab } }),
        }),
      },
    );

    const join = (await invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.join", {
      url: MEET_URL,
    })) as { session: { id: string } };
    openedTab = true;
    nodesInvoke.mockClear();

    const status = (await invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.status", {
      sessionId: join.session.id,
    })) as { session?: { chrome?: { health?: { manualAction?: unknown } } } };

    expect(status.session?.chrome?.health?.manualAction).toEqual({
      reason: "meet-audio-choice-required",
      message: "Choose the Meet microphone path manually.",
    });
    const actCall = requireNodeInvocation(nodesInvoke, { command: "browser.proxy", path: "/act" });
    const actParams = requireRecord(actCall.params, "act params");
    expect(requireRecord(actParams.body, "act body").targetId).toBe("tab-1");
    expect(
      nodesInvoke.mock.calls.some(([rawCall]) => {
        const call = requireRecord(rawCall, "node invoke");
        const params = requireRecord(call.params, "node invoke params");
        return call.command === "browser.proxy" && params.path === "/permissions/grant";
      }),
    ).toBe(false);
  });

  it("reports in-call Meet audio permission problems from button labels", async () => {
    const context = createCaptionPageContext(() => [
      meetButton("Leave call"),
      meetButton("Microphone problem. Show more info"),
      meetButton("Microphone: Permission needed"),
      meetButton("Speaker: Permission needed"),
    ]);
    const inspect = new Script(
      `(${await captureMeetStatusScript({
        autoJoin: false,
        mode: "agent",
      })})`,
    ).runInContext(context) as () => string | Promise<string>;

    const result = JSON.parse(await inspect()) as {
      inCall?: boolean;
      manualAction?: { reason: string; message: string };
    };

    expect(result.inCall).toBe(true);
    expect(result.manualAction?.reason).toBe("meet-permission-required");
    expect(result.manualAction?.message).toContain("Allow microphone/camera/speaker permissions");
  });

  it("does not auto-join when Meet is already active elsewhere", async () => {
    const joinElsewhere = {
      disabled: false,
      innerText: "Join here too",
      textContent: "Join here too",
      click: vi.fn(),
      getAttribute: vi.fn(() => null),
    };
    const document = {
      body: { innerText: "", textContent: "" },
      title: "Meet",
      querySelector: vi.fn(() => null),
      querySelectorAll: vi.fn((selector: string) => {
        if (selector === "button") {
          return [joinElsewhere];
        }
        return [];
      }),
    };
    const context = createContext({
      JSON,
      document,
      location: {
        href: MEET_URL_EN,
        hostname: "meet.google.com",
      },
      window: {},
    });
    const inspect = new Script(
      `(${await captureMeetStatusScript({
        autoJoin: true,
        mode: "transcribe",
      })})`,
    ).runInContext(context) as () => string | Promise<string>;

    const result = JSON.parse(await inspect()) as {
      clickedJoin?: boolean;
      manualAction?: { reason: string; message: string };
    };

    expect(result.clickedJoin).toBe(false);
    expect(result.manualAction?.reason).toBe("meet-session-conflict");
    expect(joinElsewhere.click).not.toHaveBeenCalled();
  });

  it("does not unmute local or remote microphones without a verified virtual input", async () => {
    const remoteMute = meetButton("You can't remotely mute Peter Steinberger's microphone", true);
    const localMic = meetButton("Turn on microphone");
    const context = createCaptionPageContext(() => [
      meetButton("Leave call"),
      remoteMute,
      localMic,
    ]);
    const inspect = new Script(
      `(${await captureMeetStatusScript({
        autoJoin: false,
        mode: "agent",
      })})`,
    ).runInContext(context) as () => string | Promise<string>;

    const result = JSON.parse(await inspect()) as { micMuted?: boolean; notes?: string[] };

    expect(result.micMuted).toBe(true);
    expect(localMic.click).not.toHaveBeenCalled();
    expect(remoteMute.click).not.toHaveBeenCalled();
    expect(result.notes).not.toContain(
      "Turned on the Meet microphone after verifying the virtual audio input.",
    );
  });

  it("opens an English replacement without touching an ambiguous matching tab", async () => {
    const { methods, nodesInvoke } = setup(
      {
        defaultTransport: "chrome-node",
        defaultMode: "transcribe",
      },
      {
        nodesInvokeHandler: createNodeBrowserScenario({
          tabs: [
            {
              targetId: "wrong-account-english-tab",
              title: "Meet",
              url: "https://meet.google.com/abc-defg-hij?authuser=other%40example.com&hl=en",
            },
            {
              targetId: "existing-meet-tab",
              title: "Meet",
              url: "https://meet.google.com/abc-defg-hij?authuser=me@example.com",
            },
          ],
          open: () => ({
            targetId: "english-meet-tab",
            title: "Meet",
            url: "https://meet.google.com/abc-defg-hij?authuser=me%40example.com&hl=en",
          }),
          grantPermissions: true,
          inspect: () => ({
            inCall: true,
            title: "Meet",
            url: "https://meet.google.com/abc-defg-hij?authuser=me%40example.com&hl=en",
          }),
          nodeCommand: () => ({ payload: { launched: true } }),
        }),
      },
    );
    await invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.join", {
      url: "https://meet.google.com/abc-defg-hij?authuser=me@example.com",
    });

    const openCall = requireNodeInvocation(nodesInvoke, { path: "/tabs/open" });
    expect(requireRecord(openCall.params, "open params")).toEqual({
      method: "POST",
      path: "/tabs/open",
      timeoutMs: 30000,
      body: {
        url: "https://meet.google.com/abc-defg-hij?authuser=me%40example.com&hl=en",
      },
    });
    expect(
      nodesInvoke.mock.calls.some(([rawCall]) => {
        const call = requireRecord(rawCall, "node invoke");
        const params = requireRecord(call.params, "node invoke params");
        return params.path === "/tabs/focus" || params.path === "/navigate";
      }),
    ).toBe(false);
    const actCalls = nodesInvoke.mock.calls.filter(([rawCall]) => {
      const call = requireRecord(rawCall, "node invoke");
      const params = requireRecord(call.params, "node invoke params");
      return params.path === "/act";
    });
    expect(actCalls.length).toBeGreaterThanOrEqual(1);
    const englishTabActCall = actCalls.find(([rawCall]) => {
      const call = requireRecord(rawCall, "node invoke");
      const params = requireRecord(call.params, "node invoke params");
      return requireRecord(params.body, "act body").targetId === "english-meet-tab";
    });
    if (!englishTabActCall) {
      throw new Error("Expected browser.proxy /act on the English replacement tab");
    }
    const actParams = requireRecord(
      requireRecord(englishTabActCall[0], "act node invoke").params,
      "act params",
    );
    expect(actParams).toEqual({
      method: "POST",
      path: "/act",
      timeoutMs: expect.any(Number),
      body: {
        kind: "evaluate",
        targetId: "english-meet-tab",
        fn: expect.any(String),
      },
    });
    expect(actParams.timeoutMs).toBeGreaterThan(0);
    expect(actParams.timeoutMs).toBeLessThanOrEqual(10_000);
  });

  it("recovers the sign-in diagnostic when no meeting tab is recoverable", async () => {
    const { tools } = setup(
      { defaultTransport: "chrome-node" },
      {
        nodesInvokeHandler: createNodeBrowserScenario({
          tabs: [
            {
              targetId: "google-sign-in-tab",
              title: "Sign in - Google Accounts - Meet",
              url: "https://accounts.google.com/signin",
            },
          ],
          focus: true,
          inspect: () => ({
            inCall: false,
            manualAction: {
              reason: "google-login-required",
              message: "Sign in to Google, then retry.",
            },
            url: "https://accounts.google.com/signin",
          }),
        }),
      },
    );
    const result = await getMeetTool({ tools }).execute("id", { action: "recover_current_tab" });
    expect(result.details.targetId).toBe("google-sign-in-tab");
    expect(requireRecord(result.details.browser, "recovered browser state").manualAction).toEqual({
      reason: "google-login-required",
      message: "Sign in to Google, then retry.",
    });
  });

  it("reports an ambiguous local Chrome Meet tab without reloading it", async () => {
    const callGatewayFromCli = vi.fn(
      async (
        _method: string,
        _opts: unknown,
        params?: unknown,
        _extra?: unknown,
      ): Promise<Record<string, unknown>> => {
        const request = params as { path?: string; body?: { targetId?: string } };
        if (request.path === "/tabs") {
          return {
            tabs: [
              {
                targetId: "local-meet-tab",
                title: "Meet",
                url: "https://meet.google.com/abc-defg-hij?authuser=me@example.com",
              },
            ],
          };
        }
        if (request.path === "/tabs/focus") {
          return { ok: true };
        }
        if (request.path === "/navigate") {
          return {
            targetId: request.body?.targetId ?? "local-meet-tab",
            url: "https://meet.google.com/abc-defg-hij?authuser=me%40example.com&hl=en",
          };
        }
        if (request.path === "/act") {
          return {
            result: JSON.stringify({
              inCall: false,
              manualAction: {
                reason: "meet-admission-required",
                message: "Admit the OpenClaw browser participant in Google Meet.",
              },
              title: "Meet",
              url: "https://meet.google.com/abc-defg-hij?authuser=me%40example.com&hl=en",
            }),
          };
        }
        throw new Error(`unexpected browser request path ${request.path}`);
      },
    );
    localBrowserGatewayRequestHandler = async (method, params, requestOptions) =>
      await callGatewayFromCli(method, {}, params, requestOptions);
    const { tools, nodesInvoke } = setup({
      defaultTransport: "chrome",
      chrome: {
        browserProfile: "meet-devtools",
      },
    });
    const tool = getMeetTool({ tools });

    const result = await tool.execute("id", {
      action: "recover_current_tab",
      url: MEET_URL,
    });

    expect(result.details.transport).toBe("chrome");
    expect(result.details.found).toBe(true);
    expect(result.details.targetId).toBe("local-meet-tab");
    const browser = requireRecord(result.details.browser, "recovered browser state");
    expect(browser.manualAction).toMatchObject({
      reason: "meet-locale-required",
      message: expect.stringContaining("not pinned to English"),
    });
    const focusCall = callGatewayFromCli.mock.calls.find(
      (call) => requireRecord(call[2], "browser request").path === "/tabs/focus",
    );
    if (!focusCall) {
      throw new Error("Expected browser /tabs/focus request");
    }
    expect(focusCall[0]).toBe("browser.request");
    expect(requireRecord(focusCall[2], "focus request").method).toBe("POST");
    expect(requireRecord(focusCall[2], "focus request").path).toBe("/tabs/focus");
    expect(requireRecord(focusCall[2], "focus request").query).toBeUndefined();
    expect(focusCall[3]).toEqual({ timeoutMs: 10_000, scopes: ["operator.admin"] });
    expect(
      callGatewayFromCli.mock.calls.some((call) => {
        const requestPath = requireRecord(call[2], "browser request").path;
        return requestPath === "/navigate" || requestPath === "/act";
      }),
    ).toBe(false);
    expect(nodesInvoke).not.toHaveBeenCalled();
  });

  it("does not verify test speech from fresh output without fresh loopback", async () => {
    const runtime = meetRuntime({}, noopLogger);
    const session = meetSession({
      chrome: {
        health: {
          audioOutputActive: true,
          lastOutputBytes: 10,
          outputLoopbackSignalBytes: 20,
          outputGeneration: 1,
          verifiedOutputGeneration: 1,
        },
      },
    });
    vi.spyOn(runtime, "list").mockReturnValue([session]);
    vi.spyOn(runtime, "join").mockImplementation(async () => {
      session.chrome!.health!.lastOutputBytes = 11;
      session.chrome!.health!.outputGeneration = 2;
      return { session, spoken: true };
    });
    const result = await runtime.testSpeech({ url: MEET_URL, message: "Say exactly: hello." });
    expect(result.speechOutputVerified).toBe(false);
    expect(result.speechOutputTimedOut).toBe(false);
  });

  it("rejects realtime and Twilio modes for test listen", async () => {
    const runtime = meetRuntime({}, noopLogger);

    await expect(
      runtime.testListen({
        url: MEET_URL,
        mode: "realtime",
      }),
    ).rejects.toThrow("test_listen requires mode: transcribe");

    await expect(
      runtime.testListen({
        url: MEET_URL,
        transport: "twilio",
      }),
    ).rejects.toThrow("test_listen supports chrome or chrome-node");
  });

  it("preserves plugin ownership from browser create through join and leave", async () => {
    const meetings = [
      { targetId: "created-meet-tab-a", meetingUri: "https://meet.google.com/drf-ihtb-pad" },
      { targetId: "created-meet-tab-b", meetingUri: "https://meet.google.com/qwe-rtyu-iop" },
    ];
    const createMeet = vi.spyOn(GOOGLE_MEET_PLATFORM_ADAPTER.create!, "browser");
    const launchChromeMeetOnNode = vi.spyOn(chromeTransport, "launchChromeMeetOnNode");
    for (const { targetId, meetingUri } of meetings) {
      createMeet.mockResolvedValueOnce({
        source: "browser",
        nodeId: "meet-node",
        targetId,
        openedByPlugin: true,
        meetingUri,
      });
      launchChromeMeetOnNode.mockResolvedValueOnce({
        nodeId: "meet-node",
        launched: true,
        tab: { targetId, openedByPlugin: false },
        browser: { inCall: true, micMuted: true },
      });
    }
    const leaveChromeMeet = vi
      .spyOn(chromeTransport, "leaveChromeMeet")
      .mockResolvedValue({ left: true, note: "left created tab" });
    try {
      const runtime = meetRuntime(
        {
          defaultTransport: "chrome-node",
          defaultMode: "transcribe",
        },
        noopLogger,
      );

      const createdA = await runtime.createViaBrowser();
      const createdB = await runtime.createViaBrowser();
      const joinedA = await runtime.join({
        url: createdA.meetingUri,
        transport: "chrome-node",
      });
      const joinedB = await runtime.join({
        url: createdB.meetingUri,
        transport: "chrome-node",
      });

      expect(joinedA.session.chrome?.browserTab).toEqual({
        targetId: "created-meet-tab-a",
        openedByPlugin: true,
      });
      expect(joinedB.session.chrome?.browserTab).toEqual({
        targetId: "created-meet-tab-b",
        openedByPlugin: true,
      });
      await runtime.leave(joinedA.session.id);
      await runtime.leave(joinedB.session.id);
      for (const [index, { targetId, meetingUri }] of meetings.entries()) {
        expect(leaveChromeMeet).toHaveBeenNthCalledWith(index + 1, {
          runtime: expect.any(Object),
          transport: "chrome-node",
          nodeId: "meet-node",
          config: expect.any(Object),
          meetingSessionId: expect.any(String),
          meetingUrl: meetingUri,
          tab: { targetId, openedByPlugin: true },
        });
      }
    } finally {
      leaveChromeMeet.mockRestore();
      launchChromeMeetOnNode.mockRestore();
      createMeet.mockRestore();
    }
  });

  it("settles the old Chrome bridge before changing meeting mode", async () => {
    const stop = vi.fn(async () => {});
    vi.spyOn(chromeTransport, "launchChromeMeet")
      .mockResolvedValueOnce({
        launched: true,
        tab: { targetId: "shared-meet-tab", openedByPlugin: true },
        browser: { inCall: true, micMuted: false },
        audioBridge: meetAudioBridge(stop),
      })
      .mockResolvedValueOnce({
        launched: true,
        tab: { targetId: "shared-meet-tab", openedByPlugin: false },
        browser: { inCall: true, micMuted: false },
      });
    const runtime = createChromeLifecycleRuntime();
    const first = await runtime.join({ url: MEET_URL, agentId: "main", mode: "agent" });
    const second = await runtime.join({ url: MEET_URL, agentId: "main", mode: "bidi" });
    expect(stop).toHaveBeenCalledOnce();
    expect(first.session.state).toBe("ended");
    expect(second.session.mode).toBe("bidi");
    expect(second.session.chrome?.browserTab).toEqual({
      targetId: "shared-meet-tab",
      openedByPlugin: true,
    });
  });

  it("shares one in-flight browser leave and blocks a same-meeting join until it settles", async () => {
    const browserLeave = createDeferred<{ left: boolean; note: string }>();
    const launchChromeMeet = vi
      .spyOn(chromeTransport, "launchChromeMeet")
      .mockResolvedValueOnce(meetLaunchedTab("leaving-meet-tab"))
      .mockResolvedValueOnce(meetLaunchedTab("replacement-meet-tab"));
    const leaveChromeMeet = vi
      .spyOn(chromeTransport, "leaveChromeMeet")
      .mockReturnValue(browserLeave.promise);
    try {
      const runtime = meetRuntime(
        {
          defaultTransport: "chrome",
          defaultMode: "transcribe",
        },
        noopLogger,
      );
      const joined = await runtime.join({ url: MEET_URL });

      const firstLeave = runtime.leave(joined.session.id);
      const secondLeave = runtime.leave(joined.session.id);
      const replacementJoin = runtime.join({
        url: MEET_URL,
        agentId: "support",
      });
      await vi.waitFor(() => {
        expect(leaveChromeMeet).toHaveBeenCalledOnce();
      });
      expect(launchChromeMeet).toHaveBeenCalledOnce();
      browserLeave.resolve({ left: false, note: "browser leave failed" });

      const [firstResult, secondResult, replacement] = await Promise.all([
        firstLeave,
        secondLeave,
        replacementJoin,
      ]);
      expect(firstResult.browserLeft).toBe(false);
      expect(secondResult.browserLeft).toBe(false);
      expect(replacement.session.chrome?.browserTab?.targetId).toBe("replacement-meet-tab");
      expect(launchChromeMeet).toHaveBeenCalledTimes(2);
    } finally {
      leaveChromeMeet.mockRestore();
      launchChromeMeet.mockRestore();
    }
  });

  it("does not let a leave tear down a tab while another session adopts it", async () => {
    const replacementLaunch = createDeferred<{
      launched: true;
      tab: { targetId: string; openedByPlugin: boolean };
      browser: { inCall: true; micMuted: true };
    }>();
    const launchChromeMeet = vi
      .spyOn(chromeTransport, "launchChromeMeet")
      .mockResolvedValueOnce(meetLaunchedTab("shared-meet-tab"))
      .mockReturnValueOnce(replacementLaunch.promise);
    const leaveChromeMeet = vi.spyOn(chromeTransport, "leaveChromeMeet").mockResolvedValue({
      left: true,
      note: "left browser",
    });
    try {
      const runtime = meetRuntime(
        {
          defaultTransport: "chrome",
          defaultMode: "transcribe",
        },
        noopLogger,
      );
      const first = await runtime.join({
        url: MEET_URL,
        agentId: "support",
      });

      const replacement = runtime.join({
        url: MEET_URL,
        agentId: "main",
      });
      await vi.waitFor(() => {
        expect(launchChromeMeet).toHaveBeenCalledTimes(2);
      });
      const oldLeave = runtime.leave(first.session.id);
      await Promise.resolve();
      expect(leaveChromeMeet).not.toHaveBeenCalled();

      replacementLaunch.resolve(meetLaunchedTab("shared-meet-tab", false));
      const adopted = await replacement;
      await oldLeave;

      expect(adopted.session.chrome?.browserTab).toEqual({
        targetId: "shared-meet-tab",
        openedByPlugin: true,
      });
      expect(leaveChromeMeet).not.toHaveBeenCalled();

      await runtime.leave(adopted.session.id);
      expect(leaveChromeMeet).toHaveBeenCalledOnce();
    } finally {
      leaveChromeMeet.mockRestore();
      launchChromeMeet.mockRestore();
    }
  });

  it("reuses the stored session agent when a later Chrome bridge starts", async () => {
    const launchChromeMeet = vi
      .spyOn(chromeTransport, "launchChromeMeet")
      .mockResolvedValueOnce({
        launched: true,
        browser: { inCall: false, micMuted: false },
      })
      .mockResolvedValueOnce({
        launched: false,
        audioBridge: { type: "external-command" },
      });
    const recoverCurrentMeetTab = vi
      .spyOn(chromeTransport, "recoverCurrentMeetTab")
      .mockResolvedValue({
        transport: "chrome",
        found: true,
        message: "Existing Meet tab is in-call.",
        browser: {
          inCall: true,
          micMuted: false,
          audioInputRouted: true,
          audioOutputRouted: true,
        },
      });
    try {
      const runtime = createChromeLifecycleRuntime();

      const joined = await runtime.join({
        url: MEET_URL,
        agentId: "support",
      });
      await runtime.speak(joined.session.id, "Say exactly: hello.");

      expect(joined.session.agentId).toBe("support");
      expect(launchChromeMeet).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          config: expect.objectContaining({
            realtime: expect.objectContaining({ agentId: "support" }),
          }),
        }),
      );
    } finally {
      recoverCurrentMeetTab.mockRestore();
      launchChromeMeet.mockRestore();
    }
  });

  it("reports manual action when the browser profile needs Google login", async () => {
    const { tools } = setup(
      {
        defaultTransport: "chrome-node",
      },
      {
        browserActResult: {
          inCall: false,
          manualAction: {
            reason: "google-login-required",
            message: "Sign in to Google in the OpenClaw browser profile, then retry the Meet join.",
          },
          title: "Sign in - Google Accounts",
          url: "https://accounts.google.com/signin",
        },
        nodesInvokeResult: {
          payload: {
            launched: true,
          },
        },
      },
    );
    const tool = getMeetTool({ tools });

    const result = await tool.execute("id", {
      action: "test_speech",
      url: MEET_URL,
      message: "Say exactly: hello.",
    });

    expect(result.details.manualAction).toEqual({
      reason: "google-login-required",
      message: "Sign in to Google in the OpenClaw browser profile, then retry the Meet join.",
    });
    expect(result.details.spoken).toBe(false);
    expect(result.details.speechReady).toBe(false);
    expect(result.details.speechBlockedReason).toBe("google-login-required");
    const session = requireRecord(result.details.session, "manual action session");
    const chrome = requireRecord(session.chrome, "manual action session chrome");
    const health = requireRecord(chrome.health, "manual action chrome health");
    expect(health.manualAction).toEqual({
      reason: "google-login-required",
      message: "Sign in to Google in the OpenClaw browser profile, then retry the Meet join.",
    });
    expect(health.speechReady).toBe(false);
    expect(health.speechBlockedReason).toBe("google-login-required");
  });

  it("recovers paired-node talkback without reopening the tracked tab", async () => {
    let openedTab = false;
    let browserReady = false;
    const { methods, nodesInvoke } = setup(
      {
        defaultTransport: "chrome-node",
        defaultMode: "agent",
        chrome: { reuseExistingTab: false, waitForInCallMs: 1 },
      },
      {
        nodesInvokeHandler: createNodeBrowserScenario({
          tabs: () => (openedTab ? [{ targetId: "tab-1", title: "Meet", url: MEET_URL_EN }] : []),
          targetId: "tab-1",
          open: (request) => {
            openedTab = true;
            return {
              targetId: "tab-1",
              title: "Meet",
              url: request.body?.url ?? MEET_URL_EN,
            };
          },
          focus: true,
          grantPermissions: true,
          navigate: (request) => ({
            targetId: request.body?.targetId ?? "tab-1",
            url: request.body?.url ?? MEET_URL_EN,
          }),
          inspect: () =>
            browserReady
              ? {
                  inCall: true,
                  micMuted: false,
                  audioInputRouted: true,
                  audioOutputRouted: true,
                  title: "Meet call",
                  url: MEET_URL,
                }
              : { inCall: true, title: "Meet call", url: MEET_URL },
          nodeCommand: () => ({ payload: { launched: true } }),
        }),
      },
    );

    const join = (await invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.join", {
      url: MEET_URL,
      message: "Say exactly: hello.",
    })) as GoogleMeetJoinResult;
    expect(join.spoken).toBe(false);
    expect(join.session.chrome?.health?.speechBlockedReason).toBe("browser-unverified");

    browserReady = true;
    const retry = (await invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.speak", {
      sessionId: join.session.id,
      message: "Say exactly: hello again.",
    })) as {
      found: boolean;
      spoken: boolean;
      session?: GoogleMeetJoinResult["session"];
    };

    expect(retry.found).toBe(true);
    expect(retry.spoken).toBe(false);
    const retrySession = requireRecord(retry.session, "retry session");
    const retryChrome = requireRecord(retrySession.chrome, "retry session chrome");
    const retryHealth = requireRecord(retryChrome.health, "retry chrome health");
    expect(retryHealth.inCall).toBe(true);
    expect(retryHealth.manualAction).toBeUndefined();
    expect(retryHealth.speechBlockedReason).toBe("audio-bridge-unavailable");
    const nodeStartCalls = nodesInvoke.mock.calls.filter(([rawCall]) => {
      const call = requireRecord(rawCall, "node invoke");
      const params = requireRecord(call.params, "node invoke params");
      return call.command === "googlemeet.chrome" && params.action === "start";
    });
    expect(nodeStartCalls).toHaveLength(1);
    const focusCalls = nodesInvoke.mock.calls
      .map(([call]) => call)
      .filter(
        (call): call is { command: string; params: Record<string, unknown> } =>
          call.command === "browser.proxy" &&
          isRecord(call.params) &&
          call.params.path === "/tabs/focus",
      );
    expect(focusCalls.length).toBeGreaterThan(0);
    expect(focusCalls.at(-1)?.params.body).toStrictEqual({ targetId: "tab-1" });
    const openCalls = nodesInvoke.mock.calls.filter(([rawCall]) => {
      const call = requireRecord(rawCall, "node invoke");
      const params = requireRecord(call.params, "node invoke params");
      return call.command === "browser.proxy" && params.path === "/tabs/open";
    });
    expect(openCalls).toHaveLength(1);
  });

  it("preserves telephony TTS output formats when routing Google Meet agent audio", () => {
    const ulaw = Buffer.from([0xff, 0x7f, 0x00]);
    const pcmBridgeConfig = resolveGoogleMeetConfig({
      chrome: { audioFormat: "pcm16-24khz", audioBackend: "blackhole-2ch", audioBufferBytes: 1 },
    });
    const ulawBridgeConfig = resolveGoogleMeetConfig({ chrome: { audioFormat: "g711-ulaw-8khz" } });
    const commandPrefix = ["sox", "-q", "--buffer", "17"];
    expect(pcmBridgeConfig.chrome.audioInputCommand?.slice(0, 4)).toEqual(commandPrefix);
    expect(pcmBridgeConfig.chrome.audioOutputCommand?.slice(0, 4)).toEqual(commandPrefix);
    expect(pcmBridgeConfig.chrome.audioBufferBytes).toBe(17);

    expect(
      convertMeetingTtsAudioForBridge(
        ulaw,
        8_000,
        ulawBridgeConfig.chrome.audioFormat,
        "raw-8khz-8bit-mono-mulaw",
        "Google Meet",
      ),
    ).toEqual(ulaw);
    const pcmForMeet = convertMeetingTtsAudioForBridge(
      ulaw,
      8_000,
      pcmBridgeConfig.chrome.audioFormat,
      "ulaw_8000",
      "Google Meet",
    );
    expect(pcmForMeet.byteLength).toBe(18);
    expect(pcmForMeet).not.toEqual(ulaw);
    expect(() =>
      convertMeetingTtsAudioForBridge(
        Buffer.from([1, 2, 3]),
        8_000,
        pcmBridgeConfig.chrome.audioFormat,
        "mp3",
        "Google Meet",
      ),
    ).toThrow("Unsupported telephony TTS output format");
  });

  describe("google-meet create flow", () => {
    it("CLI create can configure API-created space access", async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.includes("oauth2.googleapis.com")) {
          return new Response(
            JSON.stringify({
              access_token: "new-access-token",
              expires_in: 3600,
              token_type: "Bearer",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            name: "spaces/new-space",
            meetingCode: "new-abcd-xyz",
            meetingUri: "https://meet.google.com/new-abcd-xyz",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      vi.stubGlobal("fetch", fetchMock);
      const program = new Command();
      const stdout = captureStdout();
      const ensureRuntime = vi.fn(async () => {
        throw new Error("URL-only creation must not start the runtime");
      });
      registerGoogleMeetCli({
        program,
        config: resolveGoogleMeetConfig({
          oauth: { clientId: "client-id", refreshToken: "refresh-token" },
        }),
        ensureRuntime,
      });

      try {
        await program.parseAsync(
          [
            "googlemeet",
            "create",
            "--no-join",
            "--access-type",
            "OPEN",
            "--entry-point-access",
            "ALL",
          ],
          { from: "user" },
        );
        expect(ensureRuntime).not.toHaveBeenCalled();
        expect(stdout.output()).toContain("meeting uri: https://meet.google.com/new-abcd-xyz");
        expect(stdout.output()).toContain("space: spaces/new-space");
        expect(stdout.output()).toContain("meeting code: new-abcd-xyz");
        expect(fetchWithSsrFGuard).toHaveBeenCalledWith(
          expect.objectContaining({
            url: "https://meet.googleapis.com/v2/spaces",
            init: {
              method: "POST",
              headers: {
                Authorization: "Bearer new-access-token",
                Accept: "application/json",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ config: { accessType: "OPEN", entryPointAccess: "ALL" } }),
            },
            policy: { allowedHostnames: ["meet.googleapis.com"] },
          }),
        );
      } finally {
        stdout.restore();
      }
    });

    it("rejects access policy flags when tool create would use browser fallback", async () => {
      const { methods, nodesInvoke } = setupCreate(
        {},
        {
          nodesInvokeHandler: async () => {
            throw new Error("browser fallback should not run");
          },
        },
      );

      await expect(
        invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.create", {
          join: false,
          accessType: "OPEN",
        }),
      ).rejects.toThrow("access policy options require OAuth/API room creation");
      expect(nodesInvoke).not.toHaveBeenCalled();
    });

    it("creates and joins a Meet through the create tool action by default", async () => {
      const { tools, nodesInvoke, gatewayRequest } = setupCreate(
        { defaultMode: "transcribe" },
        {
          gatewayAvailable: true,
          toolContext: { agentId: "support", sessionKey: "agent:support:main" },
          fullConfig: { timeouts: { "plugin.google-meet.browser.create": 90_000 } },
          nodesInvokeHandler: createBrowserProxyHandler({
            handleChromeStart: true,
            openedTargetId: (url) =>
              url === "https://meet.google.com/new?hl=en" ? "create-tab" : "join-tab",
            act: (body) =>
              body.fn?.includes("meetUrlPattern")
                ? browserCreateResult("https://meet.google.com/new-abcd-xyz")
                : JSON.stringify({
                    inCall: true,
                    micMuted: false,
                    title: "Meet call",
                    url: "https://meet.google.com/new-abcd-xyz",
                  }),
          }),
        },
      );
      const tool = tools[0] as {
        execute: (
          id: string,
          params: unknown,
        ) => Promise<{
          details: {
            source?: string;
            joined?: boolean;
            meetingUri?: string;
            join?: { session: { url: string } };
          };
        }>;
      };

      const result = await tool.execute("id", { action: "create" });

      expect(gatewayRequest).toHaveBeenCalledWith("googlemeet.create", expect.anything(), {
        timeoutMs: 150_000,
        scopes: ["operator.admin"],
      });
      expect(result.details.source).toBe("browser");
      expect(result.details.joined).toBe(true);
      expect(result.details.meetingUri).toBe("https://meet.google.com/new-abcd-xyz");
      expect(result.details.join?.session.url).toBe("https://meet.google.com/new-abcd-xyz");
      expectBrowserProxyCall(nodesInvoke, "/tabs/open", {
        url: "https://meet.google.com/new?hl=en",
      });
      expect(nodesInvoke).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "googlemeet.chrome",
          params: expect.objectContaining({
            action: "start",
            url: "https://meet.google.com/new-abcd-xyz",
            launch: false,
          }),
        }),
      );
    });

    describe.each(["tool", "CLI"] as const)("%s create request", (entry) => {
      it.each([
        { name: "step longer than the join window", step: 90_000, retry: 0, evaluate: 89_000 },
        { name: "URL at 97s", step: 45_000, retry: 58_000, evaluate: 39_000 },
        {
          name: "exact window edge after slow setup",
          step: 45_000,
          setup: 44_000,
          retry: 60_000,
          evaluate: 44_000,
        },
        {
          name: "strict create cutoff",
          step: 45_000,
          retry: 58_000,
          evaluate: 39_000,
          create: 60_000,
          error: "before timeout",
        },
        {
          name: "shorter Gateway wait",
          step: 45_000,
          retry: 58_000,
          evaluate: 39_000,
          gateway: 96_999,
          error: "Gateway timed out at 96999",
        },
        {
          name: "longer Gateway wait",
          step: 45_000,
          retry: 58_000,
          evaluate: 39_000,
          gateway: 97_001,
        },
      ])(
        "$name",
        async ({ step, setup: setupDelay = 0, retry, evaluate, create, gateway, error }) => {
          vi.useFakeTimers();
          const started = createDeferred<void>();
          const open = vi.fn(() => "create-tab");
          const evaluateCreate = vi.fn(async (body: BrowserProxyBody) => {
            if (retry && performance.now() === setupDelay * 2) {
              return { retryAfterMs: retry };
            }
            return raceWithTimeout(
              async () => {
                await sleep(evaluate);
                return browserCreateResult(MEET_URL);
              },
              Number(body.timeoutMs),
              () => {
                throw new Error("browser evaluation timed out");
              },
            );
          });
          const proxy = createBrowserProxyHandler({
            handleChromeStart: true,
            openedTargetId: (url) =>
              url === "https://meet.google.com/new?hl=en" ? open() : "join-tab",
            act: (body) =>
              body.fn?.includes("meetUrlPattern")
                ? evaluateCreate(body)
                : JSON.stringify({ inCall: true, micMuted: false, title: "Meet", url: MEET_URL }),
          });
          const fullConfig = {
            timeouts: {
              "plugin.google-meet.browser.create-step": step,
              ...(create && { "plugin.google-meet.browser.create": create }),
              ...(gateway && { "plugin.google-meet.gateway.operation": gateway }),
            },
          };
          const harness = setupCreate(
            { defaultMode: "transcribe", chrome: { joinTimeoutMs: 60_000 } },
            {
              fullConfig,
              gatewayAvailable: true,
              toolContext: { agentId: "support" },
              nodesInvokeHandler: async (request) => {
                if (request.command === "browser.proxy" && !open.mock.calls.length) {
                  started.resolve();
                  if (setupDelay) {
                    await sleep(setupDelay);
                  }
                }
                return proxy(request);
              },
            },
          );
          const rpc = vi.fn((method: string, params: unknown, timeoutMs: number) =>
            raceWithTimeout(
              async () =>
                requireRecord(
                  await invokeGoogleMeetGatewayMethodForTest(harness.methods, method, params),
                  "create result",
                ),
              timeoutMs,
              () => {
                throw new Error(`Gateway timed out at ${timeoutMs}`);
              },
            ),
          );
          harness.gatewayRequest.mockImplementation((method, params, options) =>
            rpc(method, params, Number(options?.timeoutMs)),
          );
          vi.mocked(gatewayRuntime.callGatewayFromCli).mockImplementation(
            (method, options, params) => rpc(method, params, Number(options.timeout)),
          );
          const stdout = captureStdout();
          try {
            const [registerCli] = harness.cliRegistrations;
            const [tool] = harness.tools;
            if (!registerCli || !tool) {
              throw new Error("Expected Google Meet CLI and tool registration");
            }
            const program = new Command();
            await registerCli({
              program,
              config: fullConfig,
              parentPath: [],
              logger: noopLogger,
            });
            const call =
              entry === "CLI"
                ? program.parseAsync(["googlemeet", "create", "--json"], { from: "user" }).then(
                    () => JSON.parse(stdout.output()),
                    (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }),
                  )
                : tool
                    .execute("id", { action: "create", join: false })
                    .then((result) => result.details);
            const result = vi.fn();
            void call.then(result);
            await started.promise;
            const replyAt = setupDelay * 2 + retry + evaluate;
            const settleAt = Math.min(replyAt, create ?? Infinity, gateway ?? Infinity);
            await vi.advanceTimersByTimeAsync(settleAt - 1);
            expect(result).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            await call;
            expect(result).toHaveBeenCalledWith(
              expect.objectContaining(
                error
                  ? { error: expect.stringContaining(error) }
                  : { source: "browser", meetingUri: MEET_URL, joined: entry === "CLI" },
              ),
            );
            await vi.advanceTimersByTimeAsync(replyAt - settleAt);
            expect(evaluateCreate).toHaveBeenCalledTimes(retry ? 2 : 1);
            expect(evaluateCreate).toHaveBeenLastCalledWith(
              expect.objectContaining({
                targetId: "create-tab",
                timeoutMs: create === undefined ? step : create - retry,
              }),
            );
            expect(open).toHaveBeenCalledOnce();
            expect(rpc).toHaveBeenCalledOnce();
          } finally {
            stdout.restore();
          }
        },
      );
    });

    it("returns structured manual action from the create tool action", async () => {
      const { tools } = setupCreate(
        {},
        {
          nodesInvokeHandler: createBrowserProxyHandler({
            openedTargetId: "permission-tab",
            act: () => ({
              manualAction: {
                reason: "meet-permission-required",
                message:
                  "Allow microphone/camera permissions for Meet in the OpenClaw browser profile, then retry meeting creation.",
              },
              browserUrl: "https://meet.google.com/new",
              browserTitle: "Meet",
              notes: ["Permission prompt detected."],
            }),
          }),
        },
      );
      const tool = tools[0] as {
        execute: (id: string, params: unknown) => Promise<{ details: Record<string, unknown> }>;
      };

      const result = await tool.execute("id", { action: "create" });

      expect(result.details.source).toBe("browser");
      expect(result.details.error).toBe(
        "meet-permission-required: Allow microphone/camera permissions for Meet in the OpenClaw browser profile, then retry meeting creation.",
      );
      expect(result.details.manualAction).toEqual({
        reason: "meet-permission-required",
        message:
          "Allow microphone/camera permissions for Meet in the OpenClaw browser profile, then retry meeting creation.",
      });
      const browser = requireRecord(result.details.browser, "browser details");
      expect(browser.nodeId).toBe("node-1");
      expect(browser.targetId).toBe("permission-tab");
      expect(browser.browserUrl).toBe("https://meet.google.com/new");
      expect(browser.browserTitle).toBe("Meet");
      expect(browser.notes).toEqual(["Permission prompt detected."]);
    });

    it.each([
      [undefined, undefined, 10_000, 10_000],
      [undefined, 1_500, 1_500, 1_500],
      [undefined, 24_000, 24_000, 24_000],
      [5_000, undefined, 3_000, 2_000],
      [undefined, 120_000, 120_000, 120_000],
      [60_000, 120_000, 58_000, 57_000],
      [90_000, 120_000, 88_000, 87_000],
    ] as const)(
      "reuses the create tab within the remaining budget (create=%s, step=%s)",
      async (createMs, stepMs, navigationMs, evaluationMs) => {
        vi.useFakeTimers();
        const proxy = createBrowserProxyHandler({
          tabs: [
            {
              targetId: "existing-create-tab",
              title: "Meet",
              url: "https://meet.google.com/new",
            },
          ],
          navigateTo: {
            targetId: "navigated-create-tab",
            url: "https://meet.google.com/new?hl=en",
          },
          act: () => browserCreateResult("https://meet.google.com/reu-sedx-tab"),
        });
        const { methods, nodesInvoke } = setupCreate(
          {},
          {
            fullConfig: {
              timeouts: {
                "plugin.google-meet.browser.create": createMs,
                "plugin.google-meet.browser.create-step": stepMs,
              },
            },
            nodesInvokeHandler: (request) => {
              vi.advanceTimersByTime(1_000);
              return proxy(request);
            },
          },
        );
        const payload = requireRecord(
          await invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.create", { join: false }),
          "response payload",
        );
        expect(payload.source).toBe("browser");
        expect(payload.meetingUri).toBe("https://meet.google.com/reu-sedx-tab");
        expect(payload.joined).toBe(false);
        const browser = requireRecord(payload.browser, "browser payload");
        expect(browser.nodeId).toBe("node-1");
        expect(browser.targetId).toBe("navigated-create-tab");
        expectBrowserProxyCall(nodesInvoke, "/tabs/focus", {
          targetId: "existing-create-tab",
        });
        expectBrowserProxyCall(nodesInvoke, "/navigate", {
          targetId: "existing-create-tab",
          url: "https://meet.google.com/new?hl=en",
          timeoutMs: navigationMs,
        });
        expect(nodesInvoke).toHaveBeenCalledWith(
          expect.objectContaining({
            command: "browser.proxy",
            params: expect.objectContaining({
              path: "/act",
              timeoutMs: evaluationMs,
              body: expect.objectContaining({
                timeoutMs: evaluationMs,
                targetId: "navigated-create-tab",
              }),
            }),
          }),
        );
        expect(nodesInvoke).not.toHaveBeenCalledWith(
          expect.objectContaining({
            command: "browser.proxy",
            params: expect.objectContaining({ path: "/tabs/open" }),
          }),
        );
      },
    );

    it.each(["unset", "config", "environment"] as const)(
      "returns the URL within the saved join window only when the create deadline is unset (%s)",
      async (source) => {
        vi.useFakeTimers();
        const timeouts = { "plugin.google-meet.browser.create": 90_000 };
        vi.stubEnv(
          "OPENCLAW_TIMEOUTS",
          source === "environment" ? JSON.stringify(timeouts) : undefined,
        );
        let evaluations = 0;
        const proxy = createBrowserProxyHandler({
          act: () => (++evaluations === 9 ? browserCreateResult(MEET_URL) : { retryAfterMs: 500 }),
        });
        const { methods, nodesList } = setupCreate(
          { chrome: { joinTimeoutMs: 90_000 } },
          {
            fullConfig: source === "config" ? { timeouts } : {},
            nodesInvokeHandler: async (request) => {
              const browserRequest = requireRecord(request.params, "browser request");
              await sleep(browserRequest.path === "/act" ? 9_000 : 4_000);
              return proxy(request);
            },
          },
        );
        const inventory = await nodesList();
        nodesList.mockImplementationOnce(async () => {
          await sleep(4_000);
          return inventory;
        });
        const outcome = vi.fn();
        void invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.create", {
          join: false,
        }).then(outcome, outcome);
        await vi.advanceTimersByTimeAsync(89_999);
        expect(outcome).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        if (source === "unset") {
          await vi.advanceTimersByTimeAsync(7_000);
          expect(outcome).toHaveBeenCalledWith(
            expect.objectContaining({ meetingUri: MEET_URL, joined: false, source: "browser" }),
          );
        } else {
          expect(outcome).toHaveBeenCalledWith(
            expect.objectContaining({ message: expect.stringContaining("before timeout") }),
          );
          await vi.advanceTimersByTimeAsync(7_000);
          expect(outcome).toHaveBeenCalledTimes(1);
        }
      },
    );

    it.each([
      ["defaults", undefined, undefined, undefined, 10_000, true],
      ["saved join window", 60_000, undefined, undefined, 10_000, true],
      ["invalid create override", 60_000, -1, undefined, 10_000, true],
      ["shorter step", 60_000, undefined, 4_000, 4_000, true],
      ["longer step", 60_000, undefined, 24_000, 24_000, true],
      ["equal explicit create deadline", 60_000, 60_000, undefined, 2_000, false],
    ] as const)(
      "settles the evaluation dispatched at 58s and answered at 61s: %s",
      async (_name, joinMs, createMs, stepMs, expectedStep, acceptsUrl) => {
        vi.useFakeTimers();
        const open = vi.fn(() => "create-tab");
        const finalEvaluation = vi.fn(async (_body: BrowserProxyBody) => {
          await sleep(3_000);
          return browserCreateResult(MEET_URL);
        });
        const { methods } = setupCreate(
          { chrome: { joinTimeoutMs: joinMs } },
          {
            fullConfig: {
              timeouts: {
                "plugin.google-meet.browser.create": createMs,
                "plugin.google-meet.browser.create-step": stepMs,
              },
            },
            nodesInvokeHandler: createBrowserProxyHandler({
              openedTargetId: open,
              act: (body) => {
                if (performance.now() === 0) {
                  return { retryAfterMs: 57_000 };
                }
                if (performance.now() === 57_000) {
                  throw new Error("Execution context was destroyed during navigation");
                }
                return finalEvaluation(body);
              },
            }),
          },
        );
        const outcome = vi.fn();
        void invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.create", {
          join: false,
        }).then(outcome, outcome);
        await vi.advanceTimersByTimeAsync(58_000);
        expect(finalEvaluation).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(2_000);
        if (!acceptsUrl) {
          expect(outcome).toHaveBeenCalledWith(
            expect.objectContaining({ message: expect.stringContaining("before timeout") }),
          );
        }
        await vi.advanceTimersByTimeAsync(1_000);
        if (acceptsUrl) {
          expect(outcome).toHaveBeenCalledWith(
            expect.objectContaining({ source: "browser", joined: false, meetingUri: MEET_URL }),
          );
        }
        expect(outcome).toHaveBeenCalledOnce();
        expect(finalEvaluation).toHaveBeenCalledWith(
          expect.objectContaining({ timeoutMs: expectedStep, targetId: "create-tab" }),
        );
        expect(open).toHaveBeenCalledOnce();
      },
    );

    it.each([
      [60_000, undefined, true],
      [60_001, undefined, false],
      [60_000, 60_000, false],
    ] as const)(
      "checks the original retry time against the create window (retry=%s, create=%s)",
      async (retryAfterMs, createMs, admitted) => {
        vi.useFakeTimers();
        const act = vi.fn(() =>
          performance.now() === 0 ? { retryAfterMs } : browserCreateResult(MEET_URL),
        );
        const { methods } = setupCreate(
          { chrome: { joinTimeoutMs: 60_000 } },
          {
            fullConfig: { timeouts: { "plugin.google-meet.browser.create": createMs } },
            nodesInvokeHandler: createBrowserProxyHandler({ act }),
          },
        );
        const call = invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.create", {
          join: false,
        });
        const result = admitted
          ? expect(call).resolves.toMatchObject({ meetingUri: MEET_URL })
          : expect(call).rejects.toThrow("before timeout");
        await vi.advanceTimersByTimeAsync(retryAfterMs);
        await result;
        expect(act).toHaveBeenCalledTimes(admitted ? 2 : 1);
      },
    );

    it("rejects a late URL even if the explicit create timer has not fired", async () => {
      vi.useFakeTimers();
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      const act = vi.fn(() => {
        clock.mockReturnValue(60_001);
        return browserCreateResult(MEET_URL);
      });
      const { methods } = setupCreate(
        {},
        {
          fullConfig: { timeouts: { "plugin.google-meet.browser.create": 60_000 } },
          nodesInvokeHandler: createBrowserProxyHandler({ act }),
        },
      );
      await expect(
        invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.create", { join: false }),
      ).rejects.toThrow("before timeout");
      expect(act).toHaveBeenCalledOnce();
    });

    it.each(["node discovery", "tab listing", "tab opening"] as const)(
      "stops creating at the deadline even if %s returns late",
      async (stalled) => {
        vi.useFakeTimers();
        const late = createDeferred<void>();
        const proxy = createBrowserProxyHandler({ act: () => browserCreateResult(MEET_URL) });
        const { methods, nodesList, nodesInvoke } = setupCreate(
          {},
          {
            fullConfig: { timeouts: { "plugin.google-meet.browser.create": 5_000 } },
            nodesInvokeHandler: async (request) => {
              const browserRequest = requireRecord(request.params, "browser request");
              if (browserRequest.path === "/tabs" && stalled === "tab opening") {
                vi.advanceTimersByTime(4_000);
              } else {
                await late.promise;
              }
              return proxy(request);
            },
          },
        );
        if (stalled === "node discovery") {
          const inventory = await nodesList();
          nodesList.mockImplementationOnce(async () => {
            await late.promise;
            return inventory;
          });
        }
        const outcome = vi.fn();
        void invokeGoogleMeetGatewayMethodForTest(methods, "googlemeet.create", {
          join: false,
        }).then(outcome, outcome);
        await vi.advanceTimersByTimeAsync(0);
        if (stalled === "tab opening") {
          expectBrowserProxyCall(nodesInvoke, "/tabs/open", { timeoutMs: 1_000 });
        }
        await vi.advanceTimersByTimeAsync(stalled === "tab opening" ? 999 : 4_999);
        expect(outcome).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining("before timeout"),
          }),
        );
        late.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(nodesInvoke).toHaveBeenCalledTimes(
          stalled === "node discovery" ? 0 : stalled === "tab listing" ? 1 : 2,
        );
      },
    );
  });
});
