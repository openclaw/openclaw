import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProviderHttpError } from "../providers/base.js";
import {
  CallRecordSchema,
  type CallRecord,
  type InitiateCallInput,
  type OutboundCallOptions,
} from "../types.js";

const timers = vi.hoisted(() => ({
  clearMaxDurationTimer: vi.fn(),
  clearTranscriptWaiter: vi.fn(),
  startMaxDurationTimer: vi.fn(),
  rejectTranscriptWaiter: vi.fn(),
  waitForFinalTranscript: vi.fn(),
}));
const { persist } = vi.hoisted(() => ({ persist: vi.fn() }));
// mock-isolation: Observe outbound persistence without opening the call database.
vi.mock("./store.js", () => ({ persistCallRecord: persist }));
// mock-isolation: Observe call timer lifecycle without starting real deadlines or transcript waits.
vi.mock("./timers.js", () => timers);

import {
  continueCall,
  endCall,
  initiateCall,
  sendDtmf,
  speak,
  speakInitialMessage,
} from "./outbound.js";

function createCall(overrides: Partial<CallRecord> = {}): CallRecord {
  return CallRecordSchema.parse({
    callId: "call-1",
    providerCallId: "provider-1",
    provider: "plivo",
    direction: "outbound",
    state: "active",
    from: "+15550000000",
    to: "+15550000001",
    startedAt: Date.now(),
    transcript: [],
    processedEventIds: [],
    ...overrides,
  });
}

function createContext(call?: CallRecord) {
  return {
    mutationQueue: new KeyedAsyncQueue(),
    isStopping: () => false,
    trackCallWork: vi.fn(),
    notifyHangupTimers: new Map(),
    pendingCallAdmissions: new Set<string>(),
    activeCalls: new Map<string, CallRecord>(call ? [[call.callId, call]] : []),
    providerCallIdMap: new Map<string, string>(
      call?.providerCallId ? [[call.providerCallId, call.callId]] : [],
    ),
    transcriptWaiters: new Map(),
    maxDurationTimers: new Map(),
    endCallOperations: new Map(),
    initialMessageInFlight: new Set<string>(),
    activeTurnCalls: new Set<string>(),
    storePath: "/tmp/voice-call.json",
  };
}

function connected<P extends object>(
  provider: P,
  config: object = {},
  overrides: Partial<CallRecord> = {},
) {
  const call = createCall(overrides);
  return {
    call,
    ctx: { ...createContext(call), provider, config: { streaming: { enabled: false }, ...config } },
  };
}

function dial<T extends object>(
  config: T & { ringTimeoutMs?: number },
  name = "twilio",
  providerCallId = "provider-1",
) {
  const initiateProviderCall = vi.fn(async (_input: InitiateCallInput) => ({ providerCallId }));
  const ctx = {
    ...createContext(),
    config: {
      maxConcurrentCalls: 3,
      outbound: { defaultMode: "conversation" },
      fromNumber: "+14155550100",
      ringTimeoutMs: 30_000,
      ...config,
    },
    webhookUrl: "https://example.com/webhook",
    provider: {
      name,
      initiateCall: initiateProviderCall,
      ...(name === "telnyx"
        ? {
            getResolvedRingTimeoutMs: () =>
              Math.max(5, Math.min(Math.floor((config.ringTimeoutMs ?? 30_000) / 1_000), 600)) *
              1_000,
            isDefinitiveCallPlacementFailure: (error: unknown) =>
              error instanceof ProviderHttpError && error.status >= 400 && error.status < 500,
          }
        : {}),
    },
  };
  return {
    ctx,
    initiateProviderCall,
    place: (opts?: OutboundCallOptions, sessionKey?: string) =>
      initiateCall(ctx as never, "+14155550123", sessionKey, opts),
  };
}

function expectPlaced(result: Awaited<ReturnType<typeof initiateCall>>) {
  expect(result.success).toBe(true);
  expect(result.callId).toBeTypeOf("string");
  expect(result.callId).not.toBe("");
  return result.callId;
}

const expectFailure = async (
  result: Promise<{ success: boolean; error?: string }>,
  error: string,
) => expect(result).resolves.toEqual({ success: false, error });

const openaiVoice = (voice: string) => ({
  tts: { provider: "openai", providers: { openai: { voice } } },
});

function speechContext(
  config: object = openaiVoice("alloy"),
  overrides: Partial<CallRecord> = {},
  name = "twilio",
) {
  const playTts = vi.fn(async () => {});
  return { ...connected({ name, playTts }, config, overrides), playTts };
}

beforeEach(() => {
  vi.clearAllMocks();
  persist.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());

it("persists the placing sender's non-owner ceiling before dialing", async () => {
  const { place } = dial({});
  const callId = expectPlaced(await place({ senderIsOwner: false }));
  expect(persist.mock.calls[0]?.[1]).toMatchObject({ callId, metadata: { senderIsOwner: false } });
});

it.each([
  ["a callee turn of a group-placed call", "outbound", "agent:main:telegram:group:-1"],
  ["a callee turn of an inbound call", "inbound", undefined],
] as const)(
  "records the originating conversation for a call placed from %s",
  async (_name, direction, origin) => {
    const callee = "agent:main:voice:15550001111";
    const { ctx, place } = dial({});
    const placing = createCall({
      callId: "call-placing",
      direction,
      sessionKey: callee,
      metadata: { requesterSessionKey: "agent:main:telegram:group:-1" },
    });
    ctx.activeCalls.set(placing.callId, placing);

    const placed = (opts: OutboundCallOptions) => place(opts).then(expectPlaced);
    const nested = ctx.activeCalls.get(
      await placed({ requesterSessionKey: callee, placingCallId: placing.callId }),
    );
    // Another turn of the same session that is not answering that call keeps today's policy.
    const sameSession = ctx.activeCalls.get(await placed({ requesterSessionKey: callee }));

    expect(nested?.metadata?.senderIsOwner).toBe(direction === "inbound" ? false : undefined);
    expect(sameSession?.metadata?.senderIsOwner).toBeUndefined();
    expect(nested?.metadata?.requesterSessionKey).toBe(callee);
    expect(nested?.metadata?.originRequesterSessionKey).toBe(origin);
    expect(sameSession?.metadata?.originRequesterSessionKey).toBeUndefined();
  },
);

it("guards initiateCall when provider, webhook, capacity, or fromNumber are missing", async () => {
  const { ctx } = dial({ maxConcurrentCalls: 1, fromNumber: "" });
  for (const [override, error] of [
    [{ provider: undefined }, "Provider not initialized"],
    [{ webhookUrl: undefined }, "Webhook URL not configured"],
    [{ activeCalls: new Map([["existing", {}]]) }, "Maximum concurrent calls (1) reached"],
    [{}, "fromNumber not configured"],
  ] as const) {
    const result = await initiateCall({ ...ctx, ...override } as never, "+14155550123");
    expect(result).toEqual({ callId: "", success: false, error });
  }
});

it("holds Twilio notify calls silently until AMD classification", async () => {
  const { ctx, place, initiateProviderCall } = dial(
    { voicemail: { detection: "twilio", onMachine: "leave-message" } },
    "twilio",
    "CA-notify",
  );
  await place({ mode: "notify", message: "Your parcel is ready." });
  expect(initiateProviderCall.mock.calls[0]?.[0]).toMatchObject({
    inlineTwiml: '<Response><Pause length="60"/></Response>',
  });
  const call = [...ctx.activeCalls.values()][0];
  expect(call?.metadata?.pendingNotifyAmd).toBe(true);
  const playTts = vi.fn(async () => {});
  await speakInitialMessage(
    { ...ctx, initialMessageInFlight: new Set(), provider: { name: "twilio", playTts } } as never,
    "CA-notify",
  );
  expect(playTts).not.toHaveBeenCalled();
});

it.each(["notify", "conversation"] as const)(
  "initiates %s calls with TwiML and provider ids",
  async (mode) => {
    const setup = dial(openaiVoice("nova"));
    const { initiateProviderCall } = setup;
    const ctx = { ...setup.ctx, coreSession: { mainKey: "work" } };
    const message = mode === "notify" ? "hello there" : "hello meet";
    const result = await initiateCall(ctx as never, "+14155550123", "main", {
      mode,
      message,
      ...(mode === "conversation" ? { dtmfSequence: "ww123456#" } : {}),
    });
    const callId = expectPlaced(result);
    const input = initiateProviderCall.mock.calls[0]?.[0];
    expect(input).toMatchObject({
      callId,
      from: "+14155550100",
      to: "+14155550123",
      webhookUrl: "https://example.com/webhook",
    });
    if (mode === "notify") {
      expect(input?.inlineTwiml).toContain('<Say voice="Polly.Salli">hello there</Say>');
      expect(input?.inlineTwiml).toContain("<Hangup/>");
    } else {
      expect(input?.inlineTwiml).toBeUndefined();
      expect(input?.preConnectTwiml).toContain('<Play digits="ww123456#" />');
      expect(input?.preConnectTwiml).toContain(
        '<Redirect method="POST">https://example.com/webhook</Redirect>',
      );
    }
    expect(ctx.providerCallIdMap.get("provider-1")).toBe(callId);
    expect(ctx.activeCalls.get(callId)).toMatchObject({
      sessionKey: "agent:main:work",
      metadata: { initialMessage: message, mode },
    });
  },
);

it.each([false, true])(
  "persists configured or per-call agent identity (override=%s)",
  async (override) => {
    const { ctx, place } = dial({ agentId: "operator", sessionScope: "per-call" });
    const sessionKey = "agent:support:google-meet:meet-1";
    const callId = expectPlaced(
      await place(override ? { agentId: "Support" } : undefined, override ? sessionKey : undefined),
    );
    expect(ctx.activeCalls.get(callId)).toMatchObject({
      sessionKey: override ? sessionKey : `agent:operator:voice:call:${callId}`,
      agentId: override ? "support" : "operator",
    });
  },
);

it.each(["off", "twilio"] as const)(
  "caps a prepared brief and records voicemail ownership with detection=%s",
  async (detection) => {
    const { ctx, place } = dial(
      {
        maxDurationSeconds: 300,
        voicemail: { detection, onMachine: "leave-message" },
      },
      "mock",
      "provider-brief",
    );
    const brief = { task: "Book a plumber", maxDurationSeconds: 600 };
    const result = await place({ brief });
    expect(ctx.activeCalls.get(result.callId)?.metadata).toMatchObject({
      brief,
      maxDurationSeconds: 300,
    });
    expect(ctx.activeCalls.get(result.callId)?.metadata?.voicemailManagedByHost).toBe(
      detection === "twilio" ? true : undefined,
    );
  },
);

it("rejects DTMF sequences outside conversation mode", async () => {
  const { ctx, place, initiateProviderCall } = dial({ outbound: { defaultMode: "notify" } });
  expect(await place({ message: "hello", dtmfSequence: "123456#" }, "session-1")).toEqual({
    callId: "",
    success: false,
    error: "dtmfSequence requires conversation mode",
  });

  expect(initiateProviderCall).not.toHaveBeenCalled();
  expect(ctx.activeCalls.size).toBe(0);
});

it("fails initiateCall cleanly when provider initiation throws", async () => {
  const { ctx, place, initiateProviderCall } = dial({ fromNumber: undefined }, "mock");
  initiateProviderCall.mockRejectedValueOnce(new Error("provider down"));
  const result = await place();
  expect(result).toMatchObject({ success: false, error: "provider down" });
  expect(result.callId).toBeTypeOf("string");
  expect(result.callId).not.toBe("");
  expect(ctx.activeCalls.size).toBe(0);
});

it("reports telephony queue overflow without starting a silent listening turn", async () => {
  const error = "Telephony TTS queue is full for stream; maxPending=8";
  const startListening = vi.fn(async () => {});
  const { call, ctx } = connected(
    {
      name: "twilio",
      startListening,
      stopListening: vi.fn(async () => {}),
      playTts: vi.fn<() => Promise<void>>().mockRejectedValue(new Error(error)),
    },
    { tts: { provider: "openai" } },
  );

  await expectFailure(continueCall(ctx as never, "call-1", "hello"), error);

  expect(startListening).not.toHaveBeenCalled();
  expect(ctx.activeTurnCalls.size).toBe(0);
  expect(call.state).toBe("listening");
});

it("starts the response budget only after interrupted prompt and listening setup settle", async () => {
  const playback = createDeferred<{ interrupted: true }>();
  const listening = createDeferred<void>();
  const promptStarted = createDeferred<void>();
  const listeningStarted = createDeferred<void>();
  const startListening = vi.fn(async () => {
    listeningStarted.resolve();
    await listening.promise;
  });
  const { call, ctx } = connected(
    {
      name: "twilio",
      isConversationStreamConnectEnabled: () => true,
      playTts: vi.fn(() => {
        promptStarted.resolve();
        return playback.promise;
      }),
      startListening,
      stopListening: vi.fn(async () => {}),
    },
    { streaming: { enabled: true } },
  );
  timers.waitForFinalTranscript.mockResolvedValueOnce("Caller answer.");
  const continuation = continueCall(ctx as never, "call-1", "A question.");
  try {
    await promptStarted.promise;
    expect(timers.waitForFinalTranscript).not.toHaveBeenCalled();
    playback.resolve({ interrupted: true });
    await Promise.race([listeningStarted.promise, continuation]);
    expect(startListening).toHaveBeenCalledOnce();
    expect(call.state).toBe("listening");
    expect(call.transcript).toEqual([]);
    expect(timers.waitForFinalTranscript).not.toHaveBeenCalled();
    listening.resolve();
    expect(await continuation).toEqual({ success: true, transcript: "Caller answer." });
    expect(timers.waitForFinalTranscript).toHaveBeenCalledWith(ctx, "call-1", expect.any(String));
    expect(startListening).toHaveBeenCalledWith(
      expect.objectContaining({ turnToken: timers.waitForFinalTranscript.mock.calls[0]?.[2] }),
    );
  } finally {
    playback.resolve({ interrupted: true });
    listening.resolve();
    await continuation;
  }
});

it.each([
  ["twilio", "inbound", "alloy"],
  ["twilio", "outbound", "coral"],
  ["telnyx", "outbound", "Telnyx.Qwen3TTS.12345678-1234-1234-1234-123456789abc"],
] as const)("uses the configured %s voice for %s calls", async (provider, direction, voice) => {
  const { call, ctx, playTts } = speechContext(
    provider === "telnyx"
      ? {
          tts: { provider, providers: { telnyx: { voiceId: voice } } },
        }
      : {
          ...openaiVoice("coral"),
          numbers: { "+15550002222": { tts: { providers: { openai: { voice: "alloy" } } } } },
        },
    {
      direction,
      to: "+15550002222",
      ...(direction === "inbound" ? { metadata: { numberRouteKey: "+15550002222" } } : {}),
    },
    provider,
  );
  expect(await speak(ctx as never, "call-1", "hello", { listenAfterPlayback: true })).toEqual({
    success: true,
  });
  expect(playTts).toHaveBeenCalledWith({
    callId: "call-1",
    providerCallId: "provider-1",
    text: "hello",
    voice,
    tts: expect.objectContaining({
      providers: provider === "telnyx" ? { telnyx: { voiceId: voice } } : { openai: { voice } },
    }),
    listenAfterPlayback: true,
  });
  expect(call).toMatchObject({
    state: "speaking",
    transcript: [expect.objectContaining({ speaker: "bot", text: "hello" })],
  });
});

it("sends DTMF through connected provider calls", async () => {
  const sendDtmfProvider = vi.fn(async () => {});
  const { ctx } = connected({ name: "twilio", sendDtmf: sendDtmfProvider });

  expect(await sendDtmf(ctx as never, "call-1", "ww123#")).toEqual({ success: true });
  expect(sendDtmfProvider).toHaveBeenCalledWith({
    callId: "call-1",
    providerCallId: "provider-1",
    digits: "ww123#",
  });
});

it("rejects invalid or unsupported outbound DTMF", async () => {
  const { ctx } = connected({ name: "telnyx" });

  await expectFailure(
    sendDtmf(ctx as never, "call-1", "abc"),
    "digits may only contain digits, *, #, comma, w, p",
  );
  await expectFailure(
    sendDtmf(ctx as never, "call-1", "123#"),
    "telnyx does not support outbound DTMF",
  );
});

it.each([undefined, "timeout"] as const)(
  "ends connected calls with reason %s, clears timers, and rejects pending transcripts",
  async (reason) => {
    const hangupCall = vi.fn(async () => {});
    const { call, ctx } = connected({ hangupCall });
    const expectedReason = reason ?? "hangup-bot";
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
    expect(await endCall(ctx as never, "call-1", reason ? { reason } : undefined)).toEqual({
      success: true,
    });
    expect(hangupCall).toHaveBeenCalledWith({
      callId: "call-1",
      providerCallId: "provider-1",
      reason: expectedReason,
    });
    expect(call).toMatchObject({
      endReason: expectedReason,
      state: expectedReason,
      endedAt: 1_000,
    });
    expect(timers.clearMaxDurationTimer).toHaveBeenCalledWith(ctx, "call-1");
    expect(timers.rejectTranscriptWaiter).toHaveBeenCalledWith(
      ctx,
      "call-1",
      `Call ended: ${expectedReason}`,
    );
    expect([ctx.activeCalls.size, ctx.providerCallIdMap.size]).toEqual([0, 0]);
  },
);

it("handles missing and already-ended calls", async () => {
  const { ctx: missing } = speechContext();
  await expectFailure(speak(missing as never, "missing", "hello"), "Call not found");

  const { ctx } = connected({}, {}, { state: "completed" });
  expect(await endCall(ctx as never, "call-1")).toEqual({ success: true });
});

it.each([
  ["telnyx", true, true],
  ["twilio", true, false],
  ["telnyx", false, false],
] as const)(
  "issues realtime stream credentials for %s enabled=%s",
  async (name, enabled, issued) => {
    const { ctx, initiateProviderCall } = dial({ realtime: { enabled } }, name);
    const credentials = {
      token: "token-xyz",
      streamUrl: "wss://example.test/voice/stream/realtime/token-xyz",
    };
    const streamSessionIssuer = vi.fn(() => credentials);
    const result = await initiateCall({ ...ctx, streamSessionIssuer } as never, "+14155550123");
    expect(result.success).toBe(true);
    expect(streamSessionIssuer).toHaveBeenCalledTimes(issued ? 1 : 0);
    if (issued) {
      expect(streamSessionIssuer).toHaveBeenCalledWith(
        expect.objectContaining({
          providerName: "telnyx",
          direction: "outbound",
          to: "+14155550123",
        }),
      );
    }
    const input = initiateProviderCall.mock.calls[0]?.[0];
    expect([input?.streamUrl, input?.streamAuthToken]).toEqual(
      issued ? [credentials.streamUrl, credentials.token] : [undefined, undefined],
    );
  },
);

it("fails Telnyx realtime placement when stream issuance is unavailable", async () => {
  const { ctx, initiateProviderCall } = dial({ realtime: { enabled: true } }, "telnyx");
  const streamSessionIssuer = vi.fn(() => undefined);
  const result = await initiateCall({ ...ctx, streamSessionIssuer } as never, "+14155550123");
  expect(result.success).toBe(false);
  expect(result.error).toContain("Realtime stream capacity is temporarily unavailable");
  expect(initiateProviderCall).not.toHaveBeenCalled();
  expect(ctx.activeCalls.size).toBe(0);
});

it("releases the issued Telnyx stream credential when placement is definitively rejected", async () => {
  const { ctx, initiateProviderCall } = dial({ realtime: { enabled: true } }, "telnyx");
  const credentials = {
    token: "token-definitive-failure",
    streamUrl: "wss://example.test/voice/stream/realtime/token-definitive-failure",
  };
  const releaseStreamSession = vi.fn();
  initiateProviderCall.mockRejectedValueOnce(
    new ProviderHttpError(422, "Telnyx API error: 422 rejected"),
  );
  const result = await initiateCall(
    {
      ...ctx,
      streamSessionIssuer: vi.fn(() => credentials),
      releaseStreamSession,
    } as never,
    "+14155550123",
  );
  expect(result.success).toBe(false);
  expect(result.error).toContain("Telnyx API error: 422");
  expect(releaseStreamSession).toHaveBeenCalledExactlyOnceWith(credentials.token);
  expect(ctx.activeCalls.size).toBe(0);
});

it("does not publish an accepted Telnyx identity if the queued retry also fails", async () => {
  const { ctx, initiateProviderCall } = dial({}, "telnyx");
  persist
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("initial failure"))
    .mockRejectedValueOnce(new Error("retry failure"));
  const result = await initiateCall(ctx as never, "+14155550123");
  expect(result.success).toBe(false);
  expect(result.error).toContain("retry failure");
  expect(initiateProviderCall).toHaveBeenCalledOnce();
  expect(ctx.activeCalls.has(result.callId)).toBe(true);
  expect(ctx.activeCalls.get(result.callId)?.providerCallId).toBeUndefined();
  expect(ctx.providerCallIdMap.has("provider-1")).toBe(false);
});

it("keeps the issued Telnyx stream credential when the carrier response is unreadable", async () => {
  const { ctx, initiateProviderCall } = dial({ realtime: { enabled: true } }, "telnyx");
  const credentials = {
    token: "token-unreadable-placement",
    streamUrl: "wss://example.test/voice/stream/realtime/token-unreadable-placement",
  };
  const releaseStreamSession = vi.fn();
  initiateProviderCall.mockRejectedValueOnce(
    new Error("Telnyx API error: malformed JSON response"),
  );
  const result = await initiateCall(
    {
      ...ctx,
      streamSessionIssuer: vi.fn(() => credentials),
      releaseStreamSession,
    } as never,
    "+14155550123",
  );
  expect(result.success).toBe(false);
  expect(result.error).toContain("malformed JSON response");
  expect(releaseStreamSession).not.toHaveBeenCalled();
  expect(ctx.activeCalls.get(result.callId)?.state).toBe("initiated");
  expect(ctx.activeCalls.size).toBe(1);
});

it("keeps the issued Telnyx stream credential after an inconclusive gateway timeout", async () => {
  const { ctx, initiateProviderCall } = dial(
    { realtime: { enabled: true }, ringTimeoutMs: 30_000 },
    "telnyx",
  );
  const credentials = {
    token: "token-gateway-timeout",
    streamUrl: "wss://example.test/voice/stream/realtime/token-gateway-timeout",
  };
  const streamSessionIssuer = vi.fn(() => credentials);
  const releaseStreamSession = vi.fn();
  initiateProviderCall.mockRejectedValueOnce(
    new ProviderHttpError(504, "Telnyx API error: 504 gateway timeout"),
  );
  const result = await initiateCall(
    {
      ...ctx,
      streamSessionIssuer,
      releaseStreamSession,
    } as never,
    "+14155550123",
  );
  expect(result.success).toBe(false);
  expect(result.error).toContain("504 gateway timeout");
  expect(result.error).toContain(result.callId);
  expect(result.error).toContain("unconfirmed");
  expect(ctx.activeCalls.get(result.callId)?.state).toBe("initiated");
  expect(ctx.activeCalls.size).toBe(1);
  expect(releaseStreamSession).not.toHaveBeenCalled();
  expect(streamSessionIssuer).toHaveBeenCalledWith(
    expect.objectContaining({ direction: "outbound", ttlMs: 70_000 }),
  );
  expect(timers.startMaxDurationTimer).toHaveBeenCalledWith(
    expect.objectContaining({ callId: result.callId, timeoutMs: 35_000 }),
  );
  const timerOptions = timers.startMaxDurationTimer.mock.calls.find(
    ([options]) => options.callId === result.callId,
  )?.[0] as { onTimeout: (callId: string) => Promise<{ success: boolean }> } | undefined;
  const activeCall = ctx.activeCalls.get(result.callId);
  expect(timerOptions).toBeDefined();
  expect(activeCall).toBeDefined();
  if (!timerOptions || !activeCall) {
    throw new Error("Missing placement timer or active call");
  }
  const blocker = createDeferred<void>();
  const blockerTask = ctx.mutationQueue.enqueue("state", async () => {
    await blocker.promise;
  });
  const expiryTask = timerOptions.onTimeout(result.callId);
  activeCall.answeredAt = Date.now();
  activeCall.state = "answered";
  blocker.resolve();
  await blockerTask;
  await expiryTask;
  expect(ctx.activeCalls.get(result.callId)).toBe(activeCall);
});

it("uses the carrier-capped ring deadline for Telnyx recovery and stream credentials", async () => {
  const { ctx, initiateProviderCall } = dial(
    { realtime: { enabled: true }, ringTimeoutMs: 900_000 },
    "telnyx",
  );
  const streamSessionIssuer = vi.fn(() => ({
    token: "token",
    streamUrl: "wss://example.test/stream",
  }));
  initiateProviderCall.mockRejectedValueOnce(new Error("placement timed out"));
  const result = await initiateCall({ ...ctx, streamSessionIssuer } as never, "+14155550123");
  expect(result.success).toBe(false);
  expect(result.error).toContain("openclaw voicecall status --call-id " + result.callId);
  expect(result.error).toContain("Ending is available only after a carrier callback");
  expect(streamSessionIssuer).toHaveBeenCalledWith(expect.objectContaining({ ttlMs: 640_000 }));
  expect(timers.startMaxDurationTimer).toHaveBeenCalledWith(
    expect.objectContaining({ callId: result.callId, timeoutMs: 605_000 }),
  );
});

it("uses the provider-resolved Telnyx deadline for recovery and stream expiry", async () => {
  const { ctx, initiateProviderCall } = dial(
    { realtime: { enabled: true }, ringTimeoutMs: 900_000 },
    "telnyx",
  );
  const streamSessionIssuer = vi.fn(() => ({
    token: "resolved-timeout-token",
    streamUrl: "wss://example.test/voice/stream/realtime/resolved-timeout-token",
  }));
  initiateProviderCall.mockRejectedValueOnce(new ProviderHttpError(504, "timeout"));
  const result = await initiateCall(
    {
      ...ctx,
      provider: { ...ctx.provider, getResolvedRingTimeoutMs: () => 12_000 },
      streamSessionIssuer,
    } as never,
    "+14155550123",
  );
  expect(result.success).toBe(false);
  expect(streamSessionIssuer).toHaveBeenCalledWith(expect.objectContaining({ ttlMs: 52_000 }));
  expect(timers.startMaxDurationTimer).toHaveBeenCalledWith(
    expect.objectContaining({ callId: result.callId, timeoutMs: 17_000 }),
  );
});

it("does not apply Telnyx recovery to a different carrier's provider-ID write failure", async () => {
  const { ctx } = dial({}, "twilio");
  persist
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("call record write failed"))
    .mockResolvedValue(undefined);
  const result = await initiateCall(ctx as never, "+14155550123");
  expect(result.success).toBe(false);
  expect(result.error).toContain("call record write failed");
  expect(result.error).not.toContain("Telnyx");
  expect(ctx.activeCalls.has(result.callId)).toBe(false);
});

it("keeps the issued Telnyx stream credential when placement outcome is unresolved", async () => {
  const { ctx, initiateProviderCall } = dial({ realtime: { enabled: true } }, "telnyx");
  const credentials = {
    token: "token-unresolved-placement",
    streamUrl: "wss://example.test/voice/stream/realtime/token-unresolved-placement",
  };
  const streamSessionIssuer = vi.fn(() => credentials);
  const releaseStreamSession = vi.fn();
  const releaseStreamSessionsForCall = vi.fn();
  persist
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("call record write failed"))
    .mockResolvedValue(undefined);
  const result = await initiateCall(
    {
      ...ctx,
      streamSessionIssuer,
      releaseStreamSession,
      releaseStreamSessionsForCall,
    } as never,
    "+14155550123",
  );
  expect(initiateProviderCall).toHaveBeenCalledOnce();
  expect(result.success).toBe(false);
  expect(result.error).toContain("call record write failed");
  expect(result.error).toContain("saving the call failed");
  expect(result.error).toContain(result.callId);
  expect(result.error).toContain("provider-1");
  expect(releaseStreamSession).not.toHaveBeenCalled();
  expect(releaseStreamSessionsForCall).not.toHaveBeenCalled();
  expect(ctx.activeCalls.get(result.callId)?.providerCallId).toBe("provider-1");
  expect(ctx.providerCallIdMap.get("provider-1")).toBe(result.callId);
  expect(timers.startMaxDurationTimer).toHaveBeenCalledWith(
    expect.objectContaining({ callId: result.callId, timeoutMs: 35_000 }),
  );
});

it("keeps Telnyx carrier-played notify calls when stream issuance is unavailable", async () => {
  const { ctx, initiateProviderCall } = dial({ realtime: { enabled: true } }, "telnyx");
  const streamSessionIssuer = vi.fn(() => undefined);
  const result = await initiateCall(
    { ...ctx, streamSessionIssuer } as never,
    "+14155550123",
    undefined,
    {
      mode: "notify",
      message: "Notice",
    },
  );
  expect(result.success).toBe(true);
  expect(initiateProviderCall).toHaveBeenCalledOnce();
  expect(initiateProviderCall.mock.calls[0]?.[0]).not.toHaveProperty("streamUrl");
});
