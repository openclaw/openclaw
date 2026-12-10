import crypto from "node:crypto";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { fetchWithSsrFGuard } from "../../api.js";
import type { TelnyxConfig } from "../config.js";
import type { WebhookContext } from "../types.js";
import { TelnyxProvider } from "./telnyx.js";

const PROVIDER_CONFIG = { apiKey: "KEY123", connectionId: "CONN456", publicKey: undefined };

const apiMocks = vi.hoisted(() => ({
  fetchWithSsrFGuard: vi.fn<typeof fetchWithSsrFGuard>(),
}));

vi.mock("../../api.js", () => ({
  fetchWithSsrFGuard: apiMocks.fetchWithSsrFGuard,
}));

afterEach(() => {
  apiMocks.fetchWithSsrFGuard.mockReset();
  vi.restoreAllMocks();
});

function createCtx(params?: Partial<WebhookContext>): WebhookContext {
  return {
    headers: {},
    rawBody: "{}",
    url: "http://localhost/voice/webhook",
    method: "POST",
    query: {},
    remoteAddress: "127.0.0.1",
    ...params,
  };
}

function createProvider(publicKey?: string, skipVerification = false) {
  return new TelnyxProvider({ ...PROVIDER_CONFIG, publicKey }, { skipVerification });
}

function parseEvent(
  event_type: string,
  payload: Record<string, unknown>,
  verifiedRequestKey?: string,
) {
  return new TelnyxProvider(PROVIDER_CONFIG).parseWebhookEvent(
    createCtx({ rawBody: JSON.stringify({ data: { id: "evt-fixture", event_type, payload } }) }),
    { verifiedRequestKey },
  );
}

function mockResponse(data: Record<string, unknown> = {}) {
  const release = vi.fn(async () => {});
  apiMocks.fetchWithSsrFGuard.mockResolvedValue({
    response: new Response(JSON.stringify({ data }), { status: 200 }),
    finalUrl: "https://api.telnyx.com/v2/calls",
    release,
  });
  return release;
}

function requireFetchRequest() {
  return expectDefined(apiMocks.fetchWithSsrFGuard.mock.calls[0], "Telnyx API request")[0];
}

function createSignedTelnyxCtx(params: {
  privateKey: crypto.KeyObject;
  rawBody: string;
}): WebhookContext {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signedPayload = `${timestamp}|${params.rawBody}`;
  const signature = crypto
    .sign(null, Buffer.from(signedPayload), params.privateKey)
    .toString("base64");

  return createCtx({
    rawBody: params.rawBody,
    headers: {
      "telnyx-signature-ed25519": signature,
      "telnyx-timestamp": timestamp,
    },
  });
}

describe("TelnyxProvider.verifyWebhook", () => {
  it("fails closed when public key is missing and skipVerification is false", () => {
    expect(createProvider().verifyWebhook(createCtx()).ok).toBe(false);
  });

  it("allows requests when skipVerification is true (development only)", () => {
    expect(createProvider(undefined, true).verifyWebhook(createCtx()).ok).toBe(true);
  });

  it("fails when signature headers are missing (with public key configured)", () => {
    expect(createProvider("public-key").verifyWebhook(createCtx({ headers: {} })).ok).toBe(false);
  });

  it("verifies a valid signature with a raw Ed25519 public key (Base64)", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");

    const jwk = publicKey.export({ format: "jwk" }) as JsonWebKey;
    const rawPublicKey = Buffer.from(expectDefined(jwk.x, "Ed25519 public key"), "base64url");
    const rawPublicKeyBase64 = rawPublicKey.toString("base64");
    const provider = createProvider(rawPublicKeyBase64);
    const rawBody = JSON.stringify({
      event_type: "call.initiated",
      payload: { call_control_id: "x" },
    });
    expect(provider.verifyWebhook(createSignedTelnyxCtx({ privateKey, rawBody })).ok).toBe(true);
  });

  it("returns replay status when the same signed request is seen twice", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const provider = createProvider(spkiDer.toString("base64"));

    const rawBody = JSON.stringify({
      event_type: "call.initiated",
      payload: { call_control_id: "call-replay-test" },
      nonce: crypto.randomUUID(),
    });
    const ctx = createSignedTelnyxCtx({ privateKey, rawBody });

    const first = provider.verifyWebhook(ctx);
    const second = provider.verifyWebhook(ctx);

    expect([first.ok, second.ok]).toEqual([true, true]);
    expect([Boolean(first.isReplay), Boolean(second.isReplay)]).toEqual([false, true]);
    expect(first.verifiedRequestKey).toEqual(expect.any(String));
    expect(first.verifiedRequestKey?.length).toBeGreaterThan(0);
    expect(second.verifiedRequestKey).toBe(first.verifiedRequestKey);
  });
});

describe("TelnyxProvider.parseWebhookEvent", () => {
  it("maps call direction and phone numbers from Call Control callbacks", () => {
    const result = parseEvent(
      "call.initiated",
      {
        call_control_id: "call-1",
        direction: "incoming",
        from: "+15551111111",
        to: "+15550000000",
      },
      "telnyx:req:abc",
    );

    expect(result.events).toMatchObject([
      {
        dedupeKey: "telnyx:req:abc",
        type: "call.initiated",
        direction: "inbound",
        from: "+15551111111",
        to: "+15550000000",
      },
    ]);
  });

  it("uses raw client_state fallback when client_state is malformed base64", () => {
    const result = parseEvent("call.initiated", {
      call_control_id: "call-fallback",
      client_state: "call-1@@@",
    });

    expect(result.events).toMatchObject([{ callId: "call-1@@@" }]);
  });

  it("reads transcription text from Telnyx transcription_data payloads", () => {
    const result = parseEvent("call.transcription", {
      call_control_id: "call-1",
      transcription_data: {
        transcript: "hello this is a test speech",
        is_final: false,
        confidence: 0.977219,
      },
    });

    expect(result.events).toMatchObject([
      {
        type: "call.speech",
        transcript: "hello this is a test speech",
        isFinal: false,
      },
    ]);
  });

  it("does not emit blank transcription payloads", () => {
    const result = parseEvent("call.transcription", {
      call_control_id: "call-1",
      transcription_data: { transcript: undefined },
    });

    expect(result.events).toEqual([]);
  });
});

describe("TelnyxProvider Media Streaming (PCMU)", () => {
  it("omits streaming fields from the dial payload when streamUrl is absent", async () => {
    mockResponse({ call_control_id: "call-control-1" });
    const provider = new TelnyxProvider(PROVIDER_CONFIG);

    await provider.initiateCall({
      callId: "call-1",
      from: "+15550000001",
      to: "+15550000002",
      webhookUrl: "https://example.test/voice/webhook",
    });

    const body = JSON.parse(requireFetchRequest().init?.body as string) as Record<string, unknown>;
    expect(body.stream_url).toBeUndefined();
    expect(body.stream_codec).toBeUndefined();
    expect(body.stream_bidirectional_codec).toBeUndefined();
    expect(body.stream_auth_token).toBeUndefined();
  });

  it("embeds streaming fields in the answer action when a stream is issued", async () => {
    mockResponse();
    const provider = new TelnyxProvider(PROVIDER_CONFIG);

    await provider.answerCall({
      callId: "call-1",
      providerCallId: "call-control-1",
      issueStream: () => ({
        streamUrl: "wss://example.test/voice/stream/realtime/token-xyz",
        streamAuthToken: "token-xyz",
      }),
    });

    const body = JSON.parse(requireFetchRequest().init?.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      command_id: "openclaw-answer-call-1",
      stream_url: "wss://example.test/voice/stream/realtime/token-xyz",
      stream_codec: "PCMU",
      stream_bidirectional_target_legs: "self",
      stream_auth_token: "token-xyz",
    });
  });

  it("reports a failed media stream as a call error the manager must hang up", () => {
    // Telnyx keeps the answered call up without its stream; the caller would hear nothing.
    const result = parseEvent(
      "streaming.failed",
      { call_control_id: "call-control-1", failure_reason: "connection_failed" },
      "key-1",
    );
    expect(result.statusCode).toBe(200);
    expect(result.events).toEqual([
      expect.objectContaining({
        type: "call.error",
        providerCallId: "call-control-1",
        error: "Telnyx media stream failed: connection_failed",
        hangup: true,
      }),
    ]);
    expect(result.events[0]).not.toHaveProperty("retryable", true);
  });

  it("silently acknowledges streaming.started and streaming.stopped webhooks", () => {
    // The WebSocket owns stream lifecycle; carrier callbacks must not duplicate it.
    for (const eventType of ["streaming.started", "streaming.stopped"]) {
      const result = parseEvent(eventType, { call_control_id: "call-control-1" }, "key-1");
      expect(result).toMatchObject({ events: [], statusCode: 200 });
    }
  });
  it("passes custom Telnyx voice ids to the speak action", async () => {
    const release = mockResponse();
    const provider = new TelnyxProvider(PROVIDER_CONFIG);

    await provider.playTts({
      callId: "call-1",
      providerCallId: "call-control-1",
      text: "hello",
      voice: "Telnyx.Qwen3TTS.12345678-1234-1234-1234-123456789abc",
    });

    expect(apiMocks.fetchWithSsrFGuard).toHaveBeenCalledTimes(1);
    const request = requireFetchRequest();
    expect(request).toMatchObject({
      url: "https://api.telnyx.com/v2/calls/call-control-1/actions/speak",
      auditContext: "voice-call.telnyx.api",
      init: { method: "POST" },
    });
    expect(request.policy).toEqual({ allowedHostnames: ["api.telnyx.com"] });
    expect(typeof request.init?.body).toBe("string");
    const body = JSON.parse(request.init?.body as string) as { voice?: string };
    expect(body.voice).toBe("Telnyx.Qwen3TTS.12345678-1234-1234-1234-123456789abc");
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("TelnyxProvider noise suppression", () => {
  const ACTIONS = "https://api.telnyx.com/v2/calls/call-control-1/actions";
  const STREAM_URL = "wss://example.test/voice/stream/realtime/token-xyz";
  // Wire order of the inline stream fields; streaming_start must reuse them unchanged.
  const STREAM_FIELDS = {
    stream_url: STREAM_URL,
    stream_track: "inbound_track",
    stream_codec: "PCMU",
    stream_bidirectional_mode: "rtp",
    stream_bidirectional_codec: "PCMU",
    stream_bidirectional_sampling_rate: 8000,
    stream_bidirectional_target_legs: "self",
    stream_auth_token: "token-xyz",
  };
  const STREAMING_ANSWER = {
    callId: "call-1",
    providerCallId: "call-control-1",
    issueStream: () => ({ streamUrl: STREAM_URL, streamAuthToken: "token-xyz" }),
  };
  const request = (action: string, body: Record<string, unknown>) => ({
    url: `${ACTIONS}/${action}`,
    body: JSON.stringify({ command_id: `openclaw-${action.split("_")[0]}-call-1`, ...body }),
  });
  const ANSWER = request("answer", {});
  const STREAMING_START = request("streaming_start", STREAM_FIELDS);
  const ok = () => new Response(JSON.stringify({ data: {} }), { status: 200 });
  const withSuppression = (noiseSuppression: TelnyxConfig["noiseSuppression"]) =>
    new TelnyxProvider({ ...PROVIDER_CONFIG, noiseSuppression });
  // Caller-side Krisp with its telephony model: the one thing the setting turns on.
  const SUPPRESSION_START = request("suppression_start", {
    direction: "outbound",
    noise_suppression_engine: "Krisp",
    noise_suppression_engine_config: { model: "krisp-viva-tel-lite-v1.kef" },
  });

  /** Answer every Telnyx request with a 200 unless `fail` supplies a response or error. */
  function mockTelnyxApi(fail?: (url: string) => Response | Error | undefined) {
    apiMocks.fetchWithSsrFGuard.mockImplementation(async ({ url }) => {
      const failure = fail?.(url);
      if (failure instanceof Error) {
        throw failure;
      }
      return { response: failure ?? ok(), finalUrl: url, release: vi.fn(async () => {}) };
    });
  }

  /** URL and raw body of every mocked Telnyx request, in call order. */
  const readRequests = () =>
    apiMocks.fetchWithSsrFGuard.mock.calls.map(([{ url, init }]) => ({
      url,
      body: (init as { body?: unknown } | undefined)?.body,
    }));

  it.each([
    {
      name: "answers calls without media streaming normally",
      noiseSuppression: true,
      input: { callId: "call-1", providerCallId: "call-control-1" },
      requests: [ANSWER],
    },
    {
      name: "starts caller-side Krisp between the answer and the stream",
      noiseSuppression: true,
      input: STREAMING_ANSWER,
      requests: [ANSWER, SUPPRESSION_START, STREAMING_START],
    },
    {
      name: "answers with the stream inline when the setting is false",
      noiseSuppression: false,
      input: STREAMING_ANSWER,
      requests: [request("answer", STREAM_FIELDS)],
    },
  ] as const)("$name", async ({ noiseSuppression, input, requests }) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    mockTelnyxApi();
    await withSuppression(noiseSuppression).answerCall(input);
    expect(readRequests()).toEqual(requests);
    // Telnyx bills for suppression, so the log says which calls it ran on, and only those.
    const started = log.mock.calls.filter(([line]) =>
      String(line).includes("Noise suppression started for call call-1"),
    );
    expect(started).toHaveLength(requests.length === 3 ? 1 : 0);
  });

  it("issues the stream token once, right before the request that carries it", async () => {
    // The token expires 30s after it is issued, so it must not age while earlier steps run.
    const order: string[] = [];
    apiMocks.fetchWithSsrFGuard.mockImplementation(async ({ url }) => {
      order.push(url.slice(ACTIONS.length + 1));
      return { response: ok(), finalUrl: url, release: vi.fn(async () => {}) };
    });
    const issueStream = vi.fn(() => {
      order.push("issue stream token");
      return { streamUrl: STREAM_URL, streamAuthToken: "token-xyz" };
    });
    const input = { callId: "call-1", providerCallId: "call-control-1", issueStream };

    await withSuppression(true).answerCall(input);
    expect(order).toEqual(["answer", "suppression_start", "issue stream token", "streaming_start"]);

    // Without suppression the stream rides on the answer, so that is when it is issued.
    order.length = 0;
    await new TelnyxProvider(PROVIDER_CONFIG).answerCall(input);
    expect(order).toEqual(["issue stream token", "answer"]);
    expect(issueStream).toHaveBeenCalledTimes(2);
  });

  it.each([
    { outcome: "throws", message: "realtime handler is closing" },
    { outcome: "returns nothing", message: "no realtime stream session was issued" },
  ])(
    "hangs the answered call up when issuing the stream $outcome",
    async ({ outcome, message }) => {
      mockTelnyxApi();
      const answered = withSuppression(true).answerCall({
        callId: "call-1",
        providerCallId: "call-control-1",
        issueStream: (): undefined => {
          if (outcome === "throws") {
            throw new Error(message);
          }
        },
      });
      await expect(answered).rejects.toThrow(message);
      expect(readRequests().map((sent) => sent.url.slice(ACTIONS.length + 1))).toEqual([
        "answer",
        "suppression_start",
        "hangup",
      ]);
    },
  );

  it("waits for suppression_start to settle before streaming, bounded at five seconds", async () => {
    const response = createDeferred<Response>();
    const suppressionRequested = createDeferred<void>();
    let settled = false;
    let streamedBeforeSettle = false;
    apiMocks.fetchWithSsrFGuard.mockImplementation(async ({ url }) => {
      streamedBeforeSettle ||= url.endsWith("/streaming_start") && !settled;
      if (url.endsWith("/suppression_start")) {
        suppressionRequested.resolve();
      }
      return {
        response: url.endsWith("/suppression_start") ? await response.promise : ok(),
        finalUrl: url,
        release: vi.fn(async () => {}),
      };
    });

    const answered = withSuppression(true).answerCall(STREAMING_ANSWER);
    await suppressionRequested.promise;
    settled = true;
    response.resolve(ok());
    await answered;

    expect(streamedBeforeSettle).toBe(false);

    expect(
      apiMocks.fetchWithSsrFGuard.mock.calls.map(([call]) => [
        call.url,
        (call as { timeoutMs?: number }).timeoutMs,
      ]),
    ).toEqual([
      [ANSWER.url, 30_000],
      [`${ACTIONS}/suppression_start`, 5_000],
      [STREAMING_START.url, 30_000],
    ]);
  });

  it("logs a suppression_start with no reply in time as unconfirmed, and streams on", async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // The request gives up at its five second limit, as the real one does.
      apiMocks.fetchWithSsrFGuard.mockImplementation(async ({ url }) => {
        if (url.endsWith("/suppression_start")) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 5_000);
          });
          throw new Error("request timed out");
        }
        return { response: ok(), finalUrl: url, release: vi.fn(async () => {}) };
      });

      const answered = withSuppression(true).answerCall(STREAMING_ANSWER);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(answered).resolves.toBeUndefined();

      expect(readRequests().at(-1)).toEqual(STREAMING_START);
      // Telnyx may still have applied it, so this is not reported as a failure.
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("Noise suppression unconfirmed for call call-1"),
      );
      expect(warn.mock.calls[0]?.[0]).not.toContain("failed to start");
    } finally {
      vi.useRealTimers();
    }
  });

  it("still starts streaming after a network error from suppression_start", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockTelnyxApi((url) =>
      url.endsWith("/suppression_start") ? new Error("socket hang up") : undefined,
    );

    await expect(withSuppression(true).answerCall(STREAMING_ANSWER)).resolves.toBeUndefined();

    expect(readRequests().map(({ url }) => url)).toEqual([
      ANSWER.url,
      `${ACTIONS}/suppression_start`,
      STREAMING_START.url,
    ]);
    expect(readRequests()[2]).toEqual(STREAMING_START);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("Noise suppression failed to start for call call-1"),
    );
    expect(warn.mock.calls[0]?.[0]).not.toContain("unconfirmed");
    expect(warn.mock.calls[0]?.[0]).toContain("socket hang up");
  });

  it.each([
    {
      name: "hangs up when the stream-less answer fails",
      noiseSuppression: true,
      hangup: true,
    },
    {
      name: "leaves a failed inline-stream answer to the caller",
      noiseSuppression: undefined,
      hangup: false,
    },
  ] as const)("$name", async ({ noiseSuppression, hangup }) => {
    mockTelnyxApi((url) => (url.endsWith("/answer") ? new Error("socket hang up") : undefined));

    await expect(withSuppression(noiseSuppression).answerCall(STREAMING_ANSWER)).rejects.toThrow(
      "socket hang up",
    );
    expect(readRequests().map(({ url }) => url)).toEqual(
      hangup ? [ANSWER.url, `${ACTIONS}/hangup`] : [ANSWER.url],
    );
  });

  it("hangs up when streaming cannot start after the answer, even if that hangup fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockTelnyxApi((url) =>
      url.endsWith("/streaming_start")
        ? new Response("upstream unavailable", { status: 503 })
        : url.endsWith("/hangup")
          ? new Error("hangup refused")
          : undefined,
    );

    await expect(withSuppression(true).answerCall(STREAMING_ANSWER)).rejects.toThrow(
      "call answered but Telnyx streaming_start failed; hanging up: Telnyx API error: 503 upstream unavailable",
    );
    expect(readRequests().map(({ url }) => url)).toEqual([
      ANSWER.url,
      `${ACTIONS}/suppression_start`,
      STREAMING_START.url,
      `${ACTIONS}/hangup`,
    ]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("hangup refused"));
  });

  it("leaves outbound dial requests unchanged", async () => {
    mockResponse({ call_control_id: "call-control-1" });

    await withSuppression(true).initiateCall({
      callId: "call-1",
      from: "+15550000001",
      to: "+15550000002",
      webhookUrl: "https://example.test/voice/webhook",
      streamUrl: STREAM_URL,
      streamAuthToken: "token-xyz",
    });

    expect(apiMocks.fetchWithSsrFGuard).toHaveBeenCalledTimes(1);
    const body = JSON.parse(requireFetchRequest().init?.body as string) as Record<string, unknown>;
    expect(body).toEqual({ ...body, connection_id: "CONN456", ...STREAM_FIELDS });
    expect(JSON.stringify(body)).not.toContain("noise");
  });
});
