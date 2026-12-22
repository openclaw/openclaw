import * as gatewayRuntime from "openclaw/plugin-sdk/gateway-runtime";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import * as pluginRegistration from "./src/plugin-registration.js";
import { MEET_URL } from "./src/test-support/fixtures.test-helpers.js";
import {
  createGoogleMeetToolGatewayForTest,
  getMeetTool,
  invokeGoogleMeetGatewayMethodForTest,
  noopLogger,
  setupGoogleMeetPlugin,
} from "./src/test-support/plugin-harness.js";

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

const fetchGuardMocks = vi.hoisted(() => ({
  fetchWithSsrFGuard: vi.fn(
    async (params: {
      url: string;
      init?: RequestInit;
    }): Promise<{
      response: Response;
      release: () => Promise<void>;
    }> => ({
      response: await fetch(params.url, params.init),
      release: vi.fn(async () => {}),
    }),
  ),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: fetchGuardMocks.fetchWithSsrFGuard,
  };
});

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

function setup(
  config?: Parameters<typeof setupGoogleMeetPlugin>[1],
  options?: Parameters<typeof setupGoogleMeetPlugin>[2],
) {
  const harness = setupGoogleMeetPlugin(plugin, config, options);
  vi.spyOn(gatewayRuntime, "callGatewayFromCli").mockImplementation(
    createGoogleMeetToolGatewayForTest(harness.methods),
  );
  return harness;
}

describe("google-meet shutdown service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voiceCallMocks.joinMeetViaVoiceCallGateway.mockResolvedValue({
      callId: "call-1",
      dtmfSent: true,
      introSent: true,
    });
    voiceCallMocks.endMeetingVoiceCallGatewayCall.mockResolvedValue(undefined);
    voiceCallMocks.getMeetingVoiceCallGatewayCall.mockResolvedValue({
      found: true,
      call: { callId: "call-1" },
    });
    voiceCallMocks.isMeetingVoiceCallMissingError.mockImplementation((error: unknown) =>
      String(error).includes("Call not found"),
    );
    voiceCallMocks.speakMeetingViaVoiceCallGateway.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
    vi.doUnmock("./src/voice-call-gateway.js");
    vi.resetModules();
  });

  it("registers a shutdown service that leaves active sessions through the leave path", async () => {
    const harness = setup({ defaultTransport: "twilio" });
    const service = harness.services.find((candidate) => candidate.id === "google-meet");
    expect(service?.stop).toBeTypeOf("function");
    const tool = getMeetTool(harness);
    const joined = await tool.execute("id", {
      action: "join",
      url: MEET_URL,
      dialInNumber: "+15551234567",
      pin: "123456",
    });
    const sessionId = joined.details.session.id;
    expect(voiceCallMocks.endMeetingVoiceCallGatewayCall).not.toHaveBeenCalled();

    await service?.stop?.({} as never);

    expect(voiceCallMocks.endMeetingVoiceCallGatewayCall).toHaveBeenCalledWith(
      expect.objectContaining({ callId: "call-1" }),
    );
    const status = (await invokeGoogleMeetGatewayMethodForTest(
      harness.methods,
      "googlemeet.status",
      { sessionId },
    )) as { found: boolean; session?: { state?: string } };
    expect(status.found).toBe(true);
    expect(status.session?.state).toBe("ended");
  });

  it("keeps draining remaining sessions when one leave fails during shutdown", async () => {
    const harness = setup({ defaultTransport: "twilio" });
    const service = harness.services.find((candidate) => candidate.id === "google-meet");
    const tool = getMeetTool(harness);
    await tool.execute("id", {
      action: "join",
      url: MEET_URL,
      dialInNumber: "+15551234567",
      pin: "123456",
    });
    await tool.execute("id", {
      action: "join",
      url: "https://meet.google.com/xyz-abcd-efg",
      dialInNumber: "+15551234567",
      pin: "654321",
    });
    voiceCallMocks.endMeetingVoiceCallGatewayCall
      .mockRejectedValueOnce(new Error("voice gateway unavailable"))
      .mockResolvedValue(undefined);

    await service?.stop?.({} as never);

    expect(voiceCallMocks.endMeetingVoiceCallGatewayCall).toHaveBeenCalledTimes(2);
    expect(noopLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining("voice gateway unavailable"),
    );
  });

  it("stops cleanly when the runtime was never initialized", async () => {
    const harness = setup({ defaultTransport: "twilio" });
    const service = harness.services.find((candidate) => candidate.id === "google-meet");
    expect(service?.stop).toBeTypeOf("function");

    await service?.stop?.({} as never);

    expect(voiceCallMocks.endMeetingVoiceCallGatewayCall).not.toHaveBeenCalled();
  });

  it("retries failed runtime initialization and drains the recovered runtime", async () => {
    const accessor = pluginRegistration.createGoogleMeetRuntimeAccessor;
    const createRuntime = vi.fn<ReturnType<typeof accessor>>();
    const factory = vi
      .spyOn(pluginRegistration, "createGoogleMeetRuntimeAccessor")
      .mockImplementation((params) => {
        createRuntime.mockImplementation(accessor(params));
        createRuntime.mockRejectedValueOnce(new Error("transient runtime initialization failure"));
        return createRuntime;
      });
    try {
      const harness = setup({ defaultTransport: "twilio" });
      await expect(
        invokeGoogleMeetGatewayMethodForTest(harness.methods, "googlemeet.status", {}),
      ).rejects.toThrow("transient runtime initialization failure");
      await getMeetTool(harness).execute("id", {
        action: "join",
        url: MEET_URL,
        dialInNumber: "+15551234567",
        pin: "123456",
      });
      expect(createRuntime).toHaveBeenCalledTimes(2);

      await harness.services.find((service) => service.id === "google-meet")?.stop?.({} as never);

      expect(voiceCallMocks.endMeetingVoiceCallGatewayCall).toHaveBeenCalledWith(
        expect.objectContaining({ callId: "call-1" }),
      );
    } finally {
      factory.mockRestore();
    }
  });
});
