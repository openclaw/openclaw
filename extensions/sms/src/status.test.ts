import { afterEach, describe, expect, it, vi } from "vitest";
import type { SmsDeliveryRecord } from "./delivery-observations.js";
import { formatSmsProbeLines, probeSmsAccount } from "./status.js";
import type { ResolvedSmsAccount } from "./types.js";
import {
  createSignalWireTestAccount,
  createSmsTestAccount,
  createSmsTestMessage,
  createSmsTestPhoneNumber,
} from "./webhook.test-support.js";

const fetchWithSsrFGuardMock = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: (...args: unknown[]) => fetchWithSsrFGuardMock(...args),
}));

function mockTwilioFetch(fetchImpl: typeof fetch) {
  fetchWithSsrFGuardMock.mockImplementation(async ({ url, init, beforeRequest }) => {
    beforeRequest?.();
    return { response: await fetchImpl(url, init), release: async () => {} };
  });
}

function createWebhookResponse(overrides: Record<string, string> = {}) {
  return { incoming_phone_numbers: [createSmsTestPhoneNumber(overrides)] };
}

function createFetch(responses: Array<unknown>): typeof fetch {
  return vi.fn<typeof fetch>(async () => Response.json(responses.shift()));
}

function probe(
  responses: unknown[],
  account: Partial<ResolvedSmsAccount> = {},
  options: NonNullable<Parameters<typeof probeSmsAccount>[0]["options"]> & {
    fetchImpl?: typeof fetch;
  } = {},
) {
  const { fetchImpl = createFetch(responses), ...probeOptions } = options;
  mockTwilioFetch(fetchImpl);
  return probeSmsAccount({
    account: createSmsTestAccount({ accountId: "default", ...account }),
    timeoutMs: 1000,
    options: probeOptions,
  });
}

function probeDelivery(
  outbound: Pick<SmsDeliveryRecord, "messageSid" | "status" | "lastObservedAt" | "errorCode">,
  fetchImpl = createFetch([createWebhookResponse(), { messages: [] }]),
) {
  const record: SmsDeliveryRecord = {
    accountId: "default",
    accountSidHash: "account-sid-hash",
    firstObservedAt: 1,
    observations: [],
    ...outbound,
  };
  return probe([], {}, { fetchImpl, deliveryRecords: [record] });
}

function inbound(sid: string, extra: Record<string, unknown> = {}) {
  return { messages: [createSmsTestMessage({ sid, ...extra })] };
}

function probeService(use_inbound_webhook_on_number: boolean) {
  return probe(
    [
      {
        sid: "MG123",
        inbound_request_url: "https://gateway.example.com/webhooks/sms",
        inbound_method: "POST",
        use_inbound_webhook_on_number,
      },
    ],
    { fromNumber: "", messagingServiceSid: "MG123" },
  );
}

function fetchInputUrl(input: Parameters<typeof fetch>[0]): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

afterEach(() => {
  fetchWithSsrFGuardMock.mockReset();
});

const SIGNALWIRE_NUMBER = "+12505550199";
const SIGNALWIRE_WEBHOOK = "https://gateway.example.com/webhooks/sms/signalwire";

function signalWireNumber(overrides: Record<string, unknown> = {}) {
  return {
    phone_number: SIGNALWIRE_NUMBER,
    sms_url: SIGNALWIRE_WEBHOOK,
    sms_method: "POST",
    sms_application_sid: null,
    ...overrides,
  };
}

function probeSignalWire(params: {
  numbers?: unknown[] | Response;
  messages?: unknown[] | Response;
  deliveryRecords?: SmsDeliveryRecord[];
}) {
  const reply = (value: unknown[] | Response | undefined, key: string) =>
    value instanceof Response ? value : Response.json({ [key]: value ?? [] });
  const fetchImpl = vi.fn<typeof fetch>(async (input) =>
    fetchInputUrl(input).includes("/IncomingPhoneNumbers?")
      ? reply(params.numbers ?? [signalWireNumber()], "incoming_phone_numbers")
      : reply(params.messages, "messages"),
  );
  mockTwilioFetch(fetchImpl);
  const result = probeSmsAccount({
    account: createSignalWireTestAccount(),
    timeoutMs: 1000,
    options: { deliveryRecords: params.deliveryRecords ?? [] },
  });
  return { fetchImpl, result };
}

function probeText(result: Parameters<typeof formatSmsProbeLines>[0]): string {
  return formatSmsProbeLines(result)
    .map(({ text }) => text)
    .join("\n");
}

describe("SignalWire status probe", () => {
  it("checks the number webhook and history read-only and reports MMS sent as complete", async () => {
    const { fetchImpl, result } = probeSignalWire({
      messages: [{ sid: "inbound-id", direction: "inbound", status: "received" }],
      deliveryRecords: [
        {
          accountId: "default",
          accountSidHash: "hash",
          messageSid: "outbound-id",
          status: "sent",
          firstObservedAt: 1,
          lastObservedAt: 2,
          mms: true,
          observations: [],
        },
      ],
    });
    const signalWireProbe = await result;

    expect(signalWireProbe).toMatchObject({
      ok: true,
      provider: "signalwire",
      webhook: { status: "matches", configuredUrl: SIGNALWIRE_WEBHOOK },
      recentInbound: { sid: "inbound-id", status: "received" },
      recentOutbound: { messageSid: "outbound-id", status: "sent", mms: true },
    });
    expect(formatSmsProbeLines(signalWireProbe)).toEqual([
      { text: "Check: ok", tone: "success" },
      { text: `SignalWire SMS webhook: ${SIGNALWIRE_WEBHOOK}` },
      { text: "Recent inbound: received", tone: "muted" },
      {
        text: "Recent outbound: sent (MMS; SignalWire usually doesn't report MMS delivery)",
        tone: "success",
      },
    ]);
    const requests = fetchWithSsrFGuardMock.mock.calls.map(([request]) => request);
    expect(
      requests.map(({ url }) => url).toSorted((left, right) => left.localeCompare(right)),
    ).toEqual([
      `https://sample.signalwire.com/api/laml/2010-04-01/Accounts/${createSignalWireTestAccount().accountSid}/IncomingPhoneNumbers?PhoneNumber=%2B12505550199`,
      `https://sample.signalwire.com/api/laml/2010-04-01/Accounts/${createSignalWireTestAccount().accountSid}/Messages?To=%2B12505550199&PageSize=3`,
    ]);
    expect(requests.map(({ init }) => init.method)).toEqual(["GET", "GET"]);
    expect(requests.map(({ timeoutMs }) => timeoutMs)).toEqual([900, 900]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      name: "another webhook URL",
      numbers: [signalWireNumber({ sms_url: "https://old.example.com/sms" })],
      error: `SignalWire number ${SIGNALWIRE_NUMBER} sends messages to https://old.example.com/sms; expected ${SIGNALWIRE_WEBHOOK}.`,
      status: "url-mismatch",
    },
    {
      name: "GET",
      numbers: [signalWireNumber({ sms_method: "get" })],
      error: `SignalWire number ${SIGNALWIRE_NUMBER} uses GET for its messaging webhook; use POST.`,
      status: "method-mismatch",
    },
    {
      name: "no webhook URL",
      numbers: [signalWireNumber({ sms_url: null })],
      error: `SignalWire number ${SIGNALWIRE_NUMBER} has no messaging webhook URL.`,
      status: "missing",
    },
    {
      name: "only a similar number",
      numbers: [signalWireNumber({ phone_number: "+125055501990" })],
      error: `SignalWire project doesn't list ${SIGNALWIRE_NUMBER} as a phone number.`,
      status: "number-not-found",
    },
  ])("fails when the number has $name", async ({ numbers, error, status }) => {
    const signalWireProbe = await probeSignalWire({ numbers }).result;
    expect(signalWireProbe).toMatchObject({ ok: false, error, webhook: { status } });
    expect(probeText(signalWireProbe)).not.toContain("Twilio");
  });

  it.each([
    {
      name: "a cXML application handles messages",
      numbers: [signalWireNumber({ sms_url: null, sms_application_sid: "app-id" })],
      reason: "sends messages to a cXML application",
    },
    {
      name: "the token lacks the Numbers permission",
      numbers: new Response("Unauthorized", { status: 401 }),
      reason: "can't read phone numbers",
    },
  ])("reports the webhook as not remotely verified when $name", async ({ numbers, reason }) => {
    const signalWireProbe = await probeSignalWire({ numbers }).result;
    expect(signalWireProbe).toMatchObject({
      ok: true,
      webhook: { status: "unverified", reason: expect.stringContaining(reason) },
    });
    expect(signalWireProbe.hints).toEqual([
      expect.stringMatching(
        new RegExp(
          `^SignalWire webhook configuration not remotely verified\\..*Dashboard.*${SIGNALWIRE_WEBHOOK}`,
        ),
      ),
    ]);
    expect(probeText(signalWireProbe)).toContain("SignalWire SMS webhook: not remotely verified");
  });

  it("fails without leaking credentials when SignalWire rejects the API token", async () => {
    const signalWireProbe = await probeSignalWire({
      numbers: new Response("Unauthorized", { status: 401 }),
      messages: new Response("Unauthorized", { status: 401 }),
    }).result;
    expect(signalWireProbe).toMatchObject({
      ok: false,
      webhook: { status: "unavailable" },
      error:
        "SignalWire webhook check failed: SignalWire SMS phone number lookup failed: API credentials rejected (HTTP 401). SignalWire message history check failed: SignalWire SMS message lookup failed: API credentials rejected (HTTP 401).",
    });
    expect(JSON.stringify(signalWireProbe)).not.toContain("signalwire-api-token");
    expect(signalWireProbe.hints).toEqual([]);
  });
});

describe("SMS status probe", () => {
  it("reports a healthy Twilio SMS webhook", async () => {
    const outbound = { messageSid: "SM-delivered", status: "delivered", lastObservedAt: 2 };
    const result = await probeDelivery(
      outbound,
      createFetch([
        createWebhookResponse({ voice_url: "https://gateway.example.com/voice/webhook" }),
        inbound("SM123"),
      ]),
    );
    expect(result).toMatchObject({
      ok: true,
      webhook: {
        status: "matches",
        configuredUrl: "https://gateway.example.com/webhooks/sms",
        voiceUrl: "https://gateway.example.com/voice/webhook",
      },
      recentInbound: { sid: "SM123", status: "received" },
    });
    expect(result.recentInbound).not.toHaveProperty("from");
    expect(result.recentInbound).not.toHaveProperty("to");
    expect(result.recentOutbound).toEqual(outbound);
    expect(result.recentOutbound).not.toHaveProperty("accountId");
    expect(result.recentOutbound).not.toHaveProperty("observations");
    expect(formatSmsProbeLines(result)).toEqual(
      expect.arrayContaining([
        { text: "Check: ok", tone: "success" },
        { text: "Recent outbound: delivered", tone: "success" },
      ]),
    );
  });

  it("detects a Twilio SMS webhook URL mismatch", async () => {
    await expect(
      probe([
        createWebhookResponse({ sms_url: "https://old.example.com/webhooks/sms" }),
        { messages: [] },
      ]),
    ).resolves.toMatchObject({
      ok: false,
      error:
        "Twilio number +15557654321 points SMS webhooks at https://old.example.com/webhooks/sms; expected https://gateway.example.com/webhooks/sms.",
      webhook: { status: "url-mismatch" },
    });
  });

  it("surfaces Twilio 11200 recent inbound failures and Funnel hints", async () => {
    const result = await probe(
      [
        createWebhookResponse({ sms_url: "https://mac-studio.example.ts.net/webhooks/sms" }),
        inbound("SM11200", { error_code: 11200 }),
      ],
      { publicWebhookUrl: "https://mac-studio.example.ts.net/webhooks/sms" },
    );

    expect(result).toMatchObject({
      ok: false,
      error: "Recent inbound SMS SM11200 has Twilio error 11200.",
      recentInbound: { sid: "SM11200", errorCode: "11200" },
    });
    expect(result.hints).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Tailscale Funnel must expose the exact SMS path"),
        expect.stringContaining("Twilio error 11200 means Twilio could not reach"),
      ]),
    );
    expect(formatSmsProbeLines(result)).toEqual(
      expect.arrayContaining([
        {
          text: "Check: failed (Recent inbound SMS SM11200 has Twilio error 11200.)",
          tone: "error",
        },
        { text: "Twilio SMS webhook: https://mac-studio.example.ts.net/webhooks/sms" },
        { text: "Recent inbound: received error=11200", tone: "warn" },
        ...result.hints.map((text) => ({ text, tone: "warn" })),
      ]),
    );
  });

  it("validates Twilio Messaging Service webhook settings", async () => {
    await expect(probeService(false)).resolves.toMatchObject({
      ok: true,
      webhook: {
        status: "messaging-service-matches",
        serviceSid: "MG123",
        configuredUrl: "https://gateway.example.com/webhooks/sms",
      },
    });
  });

  it("does not report Messaging Service defer-to-number probes as healthy", async () => {
    await expect(probeService(true)).resolves.toMatchObject({
      ok: false,
      error:
        "Twilio Messaging Service defers inbound webhooks to sender phone numbers; configure fromNumber or disable defer-to-sender before checking.",
      webhook: { status: "unavailable" },
    });
  });

  it("preserves recent durable delivery state when Twilio probes fail", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error("Twilio unavailable");
    });

    const outbound = {
      messageSid: "SM-failed",
      status: "failed",
      errorCode: "30005",
      lastObservedAt: 2,
    };
    const result = await probeDelivery(outbound, fetchImpl);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("Twilio unavailable"),
      webhook: { status: "unavailable" },
    });
    expect(result.recentOutbound).toMatchObject(outbound);
    expect(formatSmsProbeLines(result)).toContainEqual({
      text: "Recent outbound: failed error=30005",
      tone: "error",
    });
  });

  it.each([
    ["webhook", false],
    ["history", false],
    ["webhook", true],
    ["history", true],
  ] as const)(
    "preserves sibling and durable facts when %s fails (timeout=%s)",
    async (lookup, timeout) => {
      const webhookFailed = lookup === "webhook";
      const label = webhookFailed ? "webhook" : "message history";
      const failure = timeout
        ? Object.assign(new Error("request timed out"), { name: "TimeoutError" })
        : new Error(`${label} unavailable`);
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        if (fetchInputUrl(input).includes("IncomingPhoneNumbers.json") === webhookFailed) {
          throw failure;
        }
        return Response.json(webhookFailed ? inbound("SM-inbound") : createWebhookResponse());
      });
      const outbound = { messageSid: "SM-timeout", status: "delivered", lastObservedAt: 2 };
      const result = await probeDelivery(outbound, fetchImpl);
      const error = `Twilio ${label} check failed: ${timeout ? "timed out after 900ms" : failure.message}`;
      expect(result).toMatchObject({
        ok: false,
        error,
        webhook: webhookFailed ? { status: "unavailable", reason: error } : { status: "matches" },
        recentOutbound: outbound,
      });
      if (webhookFailed) {
        expect(result.recentInbound).toMatchObject({ sid: "SM-inbound", status: "received" });
      }
    },
  );
});
