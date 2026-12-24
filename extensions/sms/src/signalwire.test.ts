import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import type { fetchWithSsrFGuard, LookupFn } from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStreamingResponse } from "../../test-support/streaming-error-response.js";
import { resolveSmsAccount } from "./accounts.js";
import { resolveSignalWireStatusCallbackUrl } from "./public-webhook-url.js";
import { listSignalWireMessages, sendSmsViaSignalWire } from "./signalwire.js";
import type { SmsChannelConfig } from "./types.js";

const PROJECT = "11111111-2222-4333-8444-555555555555";
const SID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const FROM = "+12505550123";
const TO = "+12505550124";
const ENDPOINT = `https://sample.signalwire.com/api/laml/2010-04-01/Accounts/${PROJECT}/Messages`;
const MEDIA = "https://gateway.example.com/photo?token=attachment-secret";
const CALLBACK = "https://gateway.example.com/webhooks/sms?encoded=%2B&literal=+";
const config = {
  channels: {
    sms: {
      provider: "signalwire",
      accountSid: PROJECT,
      authToken: "sample-api-token",
      webhookSigningKey: "sample-signing-key",
      signalwireSpaceUrl: "SAMPLE.signalwire.com",
      fromNumber: FROM,
      publicWebhookUrl: CALLBACK,
    } satisfies SmsChannelConfig,
  },
};

const { providerFetch, lookupFn, guardOptions } = vi.hoisted(() => ({
  providerFetch: vi.fn<typeof fetch>(),
  lookupFn: vi.fn<LookupFn>(),
  guardOptions: vi.fn<(options: Parameters<typeof fetchWithSsrFGuard>[0]) => void>(),
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: (options: Parameters<typeof fetchWithSsrFGuard>[0]) => {
      guardOptions(options);
      return actual.fetchWithSsrFGuard({
        ...options,
        fetchImpl: providerFetch,
        lookupFn,
        proxyEnv: {},
      });
    },
  };
});

beforeEach(() => {
  lookupFn.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  guardOptions.mockClear();
  providerFetch
    .mockReset()
    .mockImplementation(async () =>
      Response.json({ sid: SID, account_sid: PROJECT, status: "queued" }, { status: 201 }),
    );
});

afterEach(clearRuntimeConfigSnapshot);

function send(overrides?: Partial<Parameters<typeof sendSmsViaSignalWire>[0]>) {
  return sendSmsViaSignalWire({
    account: resolveSmsAccount(config),
    to: TO,
    text: "hello + café 😀",
    ...overrides,
  });
}

function request() {
  const call = providerFetch.mock.calls[0];
  if (!call) {
    throw new Error("SignalWire request was not dispatched.");
  }
  const [url, init] = call;
  return { url, init, headers: new Headers(init?.headers) };
}

async function expectRedactedSendError(message: string) {
  const pending = send();
  await expect(pending).rejects.toHaveProperty("message", message);
  await expect(pending).rejects.not.toHaveProperty("cause");
  await expect(pending).rejects.not.toHaveProperty("code");
  expect(providerFetch).toHaveBeenCalledOnce();
}

describe("resolveSignalWireStatusCallbackUrl", () => {
  it.each([
    [
      "https://gateway.example.com/webhooks/sms",
      "https://gateway.example.com/webhooks/sms?openclaw_sms_event=status",
    ],
    [CALLBACK, `${CALLBACK}&openclaw_sms_event=status`],
    [
      "https://gateway.example.com/webhooks/sms?",
      "https://gateway.example.com/webhooks/sms?openclaw_sms_event=status",
    ],
    ["http://gateway.example.com/webhooks/sms", ""],
    ["https://gateway.example.com/webhooks/sms?openclaw_sms_event=other", ""],
    [`https://gateway.example.com/webhooks/sms?x=${"a".repeat(4000)}`, ""],
  ])("derives the callback for %s", (publicWebhookUrl, expected) => {
    expect(resolveSignalWireStatusCallbackUrl(publicWebhookUrl)).toBe(expected);
  });
});

describe("SignalWire Compatibility API", () => {
  it.each([
    { text: undefined, mediaUrls: [MEDIA], expected: { MediaUrl: MEDIA } },
    {
      text: "hello + café 😀",
      mediaUrls: [MEDIA],
      expected: { Body: "hello + café 😀", MediaUrl: MEDIA },
    },
  ])(
    "encodes one attachment with or without a caption ($text)",
    async ({ text, mediaUrls, expected }) => {
      await expect(send({ text, mediaUrls, statusCallbackUrl: CALLBACK })).resolves.toEqual({
        sid: SID,
        from: FROM,
        to: TO,
        status: "queued",
      });

      const { url, init, headers } = request();
      expect(url).toBe(ENDPOINT);
      expect(init).toMatchObject({ method: "POST", redirect: "manual" });
      expect(headers.get("authorization")).toBe(
        `Basic ${Buffer.from(`${PROJECT}:sample-api-token`).toString("base64")}`,
      );
      expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded");
      const body = init?.body;
      if (!(body instanceof URLSearchParams)) {
        throw new Error("Expected a form-encoded SignalWire request.");
      }
      expect(body.toString()).toContain(`To=%2B${TO.slice(1)}`);
      expect(body.toString()).toBe(
        new URLSearchParams({
          From: FROM,
          To: TO,
          ...expected,
          StatusCallback: CALLBACK,
        }).toString(),
      );
      expect(guardOptions).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          capture: false,
          maxRedirects: 0,
          timeoutMs: 30_000,
          requireHttps: true,
          policy: { allowedHostnames: ["sample.signalwire.com"] },
        }),
      );
      expect(init?.signal?.aborted).toBe(true);
    },
  );

  it("uses a single bounded GET and never follows pagination", async () => {
    providerFetch.mockResolvedValueOnce(
      Response.json({
        next_page_uri: "/next",
        messages: [
          {
            sid: "opaque-1",
            account_sid: PROJECT,
            direction: "outbound-api",
            status: "sent",
            body: "hello",
            to: TO,
          },
          { sid: "opaque-2" },
          { sid: "opaque-3" },
          { sid: "opaque-4" },
        ],
      }),
    );

    const result = await listSignalWireMessages({ account: resolveSmsAccount(config), to: TO });

    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ sid: "opaque-1", direction: "outbound-api", status: "sent" });
    expect(providerFetch).toHaveBeenCalledOnce();
    const { url, init, headers } = request();
    expect(url).toBe(`${ENDPOINT}?To=%2B12505550124&PageSize=3`);
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(headers.get("authorization")).toBe(
      `Basic ${Buffer.from(`${PROJECT}:sample-api-token`).toString("base64")}`,
    );
  });

  it.each([
    { input: { text: " ", mediaUrls: [] }, error: "requires text or media" },
    { input: { text: "x".repeat(1601) }, error: "at most 1600 characters" },
    { input: { mediaUrls: [MEDIA, MEDIA] }, error: "one public HTTPS attachment" },
    { input: { statusCallbackUrl: `${CALLBACK}#` }, error: "without a fragment" },
  ])("rejects $error before preparing a request", async ({ input, error }) => {
    const onPlatformSendDispatch = vi.fn();
    await expect(send({ ...input, onPlatformSendDispatch })).rejects.toMatchObject({
      name: "PlatformMessageNotDispatchedError",
      message: expect.stringContaining(error),
      retryable: false,
    });
    expect(onPlatformSendDispatch).not.toHaveBeenCalled();
    expect(guardOptions).not.toHaveBeenCalled();
  });

  it.each([
    { field: "authToken", value: "next-api-token" },
    { field: "webhookSigningKey", value: "next-signing-key" },
    { field: "signalwireSpaceUrl", value: "next.signalwire.com" },
    { field: "provider", value: "twilio" },
  ])(
    "does not dispatch stale credentials after $field changes during DNS preparation",
    async ({ field, value }) => {
      setRuntimeConfigSnapshot(config);
      lookupFn.mockImplementationOnce(async () => {
        setRuntimeConfigSnapshot({ channels: { sms: { ...config.channels.sms, [field]: value } } });
        return [{ address: "93.184.216.34", family: 4 }];
      });
      const onPlatformSendDispatch = vi.fn(async () => {});

      await expect(send({ onPlatformSendDispatch })).rejects.toMatchObject({
        name: "PlatformMessageNotDispatchedError",
        message: expect.stringContaining("credentials are unavailable or have changed"),
      });
      expect(onPlatformSendDispatch).toHaveBeenCalledOnce();
      expect(lookupFn).toHaveBeenCalledOnce();
      expect(providerFetch).not.toHaveBeenCalled();
    },
  );

  it("does not dispatch when custody is revoked after refreshing the dispatch record", async () => {
    const onPlatformSendDispatch = vi.fn(async () => {});

    await expect(
      send({
        onPlatformSendDispatch,
        assertDirectAdapterHandoff: () => {
          throw new Error("custody revoked");
        },
      }),
    ).rejects.toBeInstanceOf(PlatformMessageNotDispatchedError);

    expect(onPlatformSendDispatch).toHaveBeenCalledOnce();
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("does not follow a redirect with credentials or message content", async () => {
    const redirect = createStreamingResponse({
      status: 307,
      headers: { location: "https://other.signalwire.com/collect?token=private" },
      chunkCount: 20,
      chunkSize: 1024,
    });
    providerFetch.mockResolvedValueOnce(redirect.response);

    await expectRedactedSendError(
      "SignalWire SMS send received a redirect after dispatch. Delivery is unknown.",
    );
    expect(redirect.wasCanceled()).toBe(true);
  });

  it.each([
    { status: 401, reason: "API credentials rejected", unknown: false },
    { status: 429, reason: "rate limit exceeded", unknown: false },
    { status: 503, reason: "unexpected response", unknown: true },
  ])(
    "drops the HTTP $status error body without reading or retaining it",
    async ({ status, reason, unknown }) => {
      const fixture = createStreamingResponse({
        status,
        chunkCount: 20,
        chunkSize: 1024,
        text: `${TO} ${MEDIA} sample-api-token sample-signing-key`,
      });
      providerFetch.mockResolvedValueOnce(fixture.response);

      await expectRedactedSendError(
        `SignalWire SMS send failed: ${reason} (HTTP ${status}).${unknown ? " Delivery is unknown." : ""}`,
      );
      expect(fixture.getReadCount()).toBeLessThanOrEqual(1);
      expect(fixture.wasCanceled()).toBe(true);
      expect(request().init?.signal?.aborted).toBe(true);
    },
  );

  it("rejects a response just over 1 MiB and releases the guarded request", async () => {
    const fixture = createStreamingResponse({
      status: 201,
      chunkCount: 3,
      chunkSize: 512 * 1024 + 1,
    });
    providerFetch.mockResolvedValueOnce(fixture.response);

    await expect(send()).rejects.toThrow("response exceeds 1 MiB. Delivery is unknown.");
    expect(fixture.wasCanceled()).toBe(true);
    expect(request().init?.signal?.aborted).toBe(true);
  });

  it.each([
    { body: "<invalid>", error: "malformed JSON" },
    { body: JSON.stringify({ sid: "" }), error: "invalid SMS message ID" },
    { body: JSON.stringify({ sid: "a".repeat(129) }), error: "invalid SMS message ID" },
    {
      body: JSON.stringify({ sid: SID, account_sid: "11111111-2222-4333-8444-555555555556" }),
      error: "different project",
    },
  ])("does not treat a 201 with $error as unsent", async ({ body, error }) => {
    providerFetch.mockResolvedValueOnce(new Response(body, { status: 201 }));
    const rejected: unknown = await send().catch((caught: unknown) => caught);

    expect(rejected).not.toBeInstanceOf(PlatformMessageNotDispatchedError);
    expect(rejected).toMatchObject({
      message: expect.stringContaining(`${error}. Delivery is unknown.`),
    });
    expect(providerFetch).toHaveBeenCalledOnce();
    expect(request().init?.signal?.aborted).toBe(true);
  });

  it("does not retry or retain a transport timeout after initiation", async () => {
    const error = Object.assign(new Error(`request for ${TO} timed out`), {
      name: "TimeoutError",
      code: "ETIMEDOUT",
    });
    providerFetch.mockRejectedValueOnce(error);

    await expectRedactedSendError(
      "SignalWire SMS send timed out after dispatch. Delivery is unknown.",
    );
  });

  it.each([false, true])("honors abort with the request already started: %s", async (started) => {
    const controller = new AbortController();
    const onPlatformSendDispatch = vi.fn(async () => {});
    if (started) {
      providerFetch.mockImplementationOnce(async (_url, init) => {
        controller.abort();
        init?.signal?.throwIfAborted();
        throw new Error("Expected the guarded request to be aborted.");
      });
    } else {
      controller.abort();
    }

    const rejected: unknown = await send({
      signal: controller.signal,
      onPlatformSendDispatch,
    }).catch((error: unknown) => error);

    expect(rejected instanceof PlatformMessageNotDispatchedError).toBe(!started);
    expect(rejected).toMatchObject({
      message: expect.stringContaining(started ? "after dispatch" : "before dispatch"),
    });
    expect(onPlatformSendDispatch).toHaveBeenCalledTimes(started ? 1 : 0);
    expect(providerFetch).toHaveBeenCalledTimes(started ? 1 : 0);
  });
});
