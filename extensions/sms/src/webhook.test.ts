import type { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { Readable } from "node:stream";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createFixtureLifetime } from "openclaw/plugin-sdk/test-env";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SmsDeliveryRecorder } from "./delivery-observations.js";
import { createSmsWebhookHandler, type SmsWebhookHandlerParams } from "./webhook.js";
import {
  advanceSmsTestAccountId,
  createSignalWireTestAccount,
  createSmsTestAccount,
  createSmsTestRequest,
  createSmsTestResponse as createResponse,
  createSmsTestDeliveryRecorder,
  createSmsTestForm,
  SIGNALWIRE_TEST_PROJECT,
  SIGNALWIRE_TEST_SIGNING_KEY,
  signSmsTestForm as signForm,
} from "./webhook.test-support.js";

const assertSmsCredentialOwnerAvailable = vi.hoisted(() => vi.fn());
const enqueueSmsIngress = vi.hoisted(() =>
  vi.fn(async () => ({ kind: "accepted" as const, duplicate: false })),
);
vi.mock("./credential-availability.js", () => ({ assertSmsCredentialOwnerAvailable }));

function fixture(
  overrides: Omit<Partial<SmsWebhookHandlerParams>, "delivery"> & {
    delivery?: ReturnType<typeof createSmsTestDeliveryRecorder>;
  } = {},
) {
  const account = overrides.account ?? createSmsTestAccount();
  const delivery = overrides.delivery ?? createSmsTestDeliveryRecorder();
  const handler = createSmsWebhookHandler({
    cfg: {},
    ingress: { enqueue: enqueueSmsIngress },
    ...overrides,
    account,
    delivery,
  });
  async function post(
    form: Record<string, string>,
    status = 200,
    options?: Parameters<typeof createSmsTestRequest>[1],
    signature?: string,
  ) {
    const payload = signForm(form, account);
    const res = createResponse();
    await handler(
      createSmsTestRequest({ ...payload, signature: signature ?? payload.signature }, options),
      res,
    );
    expect(res.statusCode).toBe(status);
    return res;
  }
  return {
    account,
    delivery,
    handler,
    post,
    sms: (
      fields: Record<string, string> = {},
      status = 200,
      options?: Parameters<typeof createSmsTestRequest>[1],
    ) => post(createSmsTestForm(fields, account), status, options),
    statusForm: (fields: Record<string, string> = {}) => ({
      AccountSid: account.accountSid,
      From: account.fromNumber,
      To: "+15551234567",
      MessageSid: "SM-status",
      MessageStatus: "sent",
      ...fields,
    }),
  };
}

function streamRequest(read: () => void): IncomingMessage {
  const req = new Readable({ read }) as IncomingMessage;
  req.method = "POST";
  req.headers = {};
  const socket = new Socket();
  Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
  Object.defineProperty(req, "socket", { value: socket });
  return req;
}

function expectDurable(res: ReturnType<typeof createResponse>) {
  expect(res.statusCode).toBe(200);
  expect(res.setHeaderMock).toHaveBeenCalledWith("x-openclaw-delivery-accepted", "durable");
}

const heldCommits: Array<{ retire: () => void; drain: () => Promise<void> }> = [];

const proxy = (address: string) => ({ headers: { "x-forwarded-for": address } });

describe("createSmsWebhookHandler", () => {
  afterEach(async () => {
    const commits = heldCommits.splice(0);
    for (const commit of commits) {
      commit.retire();
    }
    const results = await Promise.allSettled(commits.map((commit) => commit.drain()));
    enqueueSmsIngress.mockReset();
    assertSmsCredentialOwnerAvailable.mockReset();
    vi.useRealTimers();
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length) {
      throw new AggregateError(failures, "SMS durable commit fixture cleanup failed");
    }
  });

  beforeEach(() => {
    assertSmsCredentialOwnerAvailable.mockReset();
    enqueueSmsIngress.mockReset().mockResolvedValue({ kind: "accepted", duplicate: false });
    advanceSmsTestAccountId();
  });

  it("rechecks the owner after parsing and before authentication or durable admission", async () => {
    let bodyRead = false;
    assertSmsCredentialOwnerAvailable.mockImplementationOnce(() => {
      expect(bodyRead).toBe(true);
      throw new Error("SMS credential owner unavailable");
    });
    const f = fixture();
    const { body, signature } = signForm(createSmsTestForm(), f.account);
    const req = streamRequest(() => {});
    req.headers = {
      "content-length": String(Buffer.byteLength(body)),
      "x-twilio-signature": signature,
    };
    const pending = f.handler(req, createResponse());
    req.push(body);
    bodyRead = true;
    req.push(null);
    await expect(pending).rejects.toThrow("SMS credential owner unavailable");
    expect(enqueueSmsIngress).not.toHaveBeenCalled();
  });

  it("validates a fragmentless signature before enqueuing the raw Twilio form", async () => {
    const f = fixture({
      account: createSmsTestAccount({
        publicWebhookUrl: "https://gateway.example.com/webhooks/sms#rp=4xx",
      }),
    });
    const form = createSmsTestForm();
    const signed = signForm(form);
    const res = createResponse();
    await f.handler(createSmsTestRequest(signed), res);
    expectDurable(res);
    expect(enqueueSmsIngress).toHaveBeenCalledWith(form);
  });

  it("rethrows unexpected request read failures for Gateway-owned retry responses", async () => {
    const req = streamRequest(function (this: Readable) {
      this.destroy(new Error("read failed"));
    });
    const res = createResponse();
    await expect(fixture().handler(req, res)).rejects.toThrow("read failed");
    expect(res.endMock).not.toHaveBeenCalled();
    expect(enqueueSmsIngress).not.toHaveBeenCalled();
  });

  it("keeps legacy inbound SmsStatus=receiving on the durable ingress path", async () => {
    const f = fixture();
    const form = createSmsTestForm({ SmsSid: "SM-legacy", SmsStatus: "receiving" }, f.account);
    delete form.MessageSid;
    await f.post(form);
    expect(f.delivery.record).not.toHaveBeenCalled();
    expect(enqueueSmsIngress).toHaveBeenCalledWith(form);
  });

  it.each(["delivery", "ingress"] as const)(
    "waits for the durable %s commit before HTTP 200",
    (kind) => {
      const commit = createDeferred<void>();
      const lifetime = createFixtureLifetime();
      const retirement = new AbortController();
      heldCommits.push({
        retire: () => {
          retirement.abort(new Error("SMS commit fixture retired"));
          commit.resolve();
        },
        drain: () => lifetime.cleanup(),
      });
      return lifetime.run(async () => {
        const recorder = createSmsTestDeliveryRecorder();
        const delivery = createSmsTestDeliveryRecorder(
          vi.fn<SmsDeliveryRecorder["record"]>((params) =>
            lifetime.run(async () => {
              await commit.promise;
              return recorder.record(params);
            }),
          ),
        );
        if (kind === "ingress") {
          enqueueSmsIngress.mockImplementationOnce(() =>
            lifetime.run(async () => {
              await commit.promise;
              return { kind: "accepted", duplicate: false };
            }),
          );
        }
        const f = fixture({ delivery });
        const form = kind === "delivery" ? f.statusForm() : createSmsTestForm();
        const res = createResponse();
        const pending = lifetime.track(
          f.handler(createSmsTestRequest(signForm(form, f.account)), res),
        );
        await withinTest(
          lifetime.track(
            vi.waitFor(() =>
              expect(
                kind === "delivery" ? delivery.record : enqueueSmsIngress,
              ).toHaveBeenCalledOnce(),
            ),
          ),
          retirement.signal,
        );
        expect(res.endMock).not.toHaveBeenCalled();
        expect(res.setHeaderMock).not.toHaveBeenCalledWith(
          "x-openclaw-delivery-accepted",
          "durable",
        );
        commit.resolve();
        await withinTest(pending, retirement.signal);
        expectDurable(res);
        expect(res.endMock).toHaveBeenCalledOnce();
        if (kind === "delivery") {
          expect(delivery.record).toHaveBeenCalledWith({ account: f.account, form });
          expect(enqueueSmsIngress).not.toHaveBeenCalled();
        }
      });
    },
  );

  it("acknowledges but does not store a signed delivery callback for another account", async () => {
    const f = fixture();
    const res = await f.post(f.statusForm({ AccountSid: "AC-other", MessageStatus: "failed" }));
    expect(f.delivery.record).not.toHaveBeenCalled();
    expect(enqueueSmsIngress).not.toHaveBeenCalled();
    expect(res.setHeaderMock).not.toHaveBeenCalledWith("x-openclaw-delivery-accepted", "durable");
  });

  it.each(["delivery", "ingress"] as const)(
    "does not acknowledge failed durable %s",
    async (kind) => {
      const failure = new Error("sqlite unavailable");
      const delivery = createSmsTestDeliveryRecorder(
        vi.fn<SmsDeliveryRecorder["record"]>(async () => {
          throw failure;
        }),
      );
      if (kind === "ingress") {
        enqueueSmsIngress.mockRejectedValueOnce(failure);
      }
      const f = fixture({ delivery });
      const form = kind === "delivery" ? f.statusForm() : createSmsTestForm();
      const res = createResponse();
      await expect(f.handler(createSmsTestRequest(signForm(form, f.account)), res)).rejects.toBe(
        failure,
      );
      expect(res.endMock).not.toHaveBeenCalled();
      expect(res.setHeaderMock).not.toHaveBeenCalledWith("x-openclaw-delivery-accepted", "durable");
      if (kind === "delivery") {
        expect(enqueueSmsIngress).not.toHaveBeenCalled();
      }
    },
  );

  it("still acks durable when the enqueue reports a replayed duplicate", async () => {
    enqueueSmsIngress.mockResolvedValueOnce({ kind: "accepted", duplicate: true });
    expectDurable(await fixture().sms());
  });

  it("rejects a signed webhook without a stable MessageSid", async () => {
    const form = createSmsTestForm();
    delete form.MessageSid;
    await fixture().post(form, 400);
    expect(enqueueSmsIngress).not.toHaveBeenCalled();
  });

  it("accepts the legacy SmsMessageSid event id alias", async () => {
    const form = createSmsTestForm({ SmsMessageSid: "SM-alias" });
    delete form.MessageSid;
    await fixture().post(form);
    expect(enqueueSmsIngress).toHaveBeenCalledWith(form);
  });

  it("durably accepts a signed account mismatch for non-retryable drain classification", async () => {
    await fixture().sms({ AccountSid: "AC-other" });
    expect(enqueueSmsIngress).toHaveBeenCalledWith(
      expect.objectContaining({ AccountSid: "AC-other" }),
    );
  });

  it("does not let unsigned proxy traffic consume the same client's signed webhook rate limit", async () => {
    const f = fixture({ cfg: { gateway: { trustedProxies: ["127.0.0.1"] } } });
    const form = f.statusForm();
    const options = proxy("203.0.113.10");
    for (let i = 0; i < 300; i++) {
      await f.post(form, 403, options, "invalid");
    }
    await f.post(form, 429, options, "invalid");
    expect(f.delivery.record).not.toHaveBeenCalled();
    expect(enqueueSmsIngress).not.toHaveBeenCalled();
    await f.sms({}, 200, options);
    expect(enqueueSmsIngress).toHaveBeenCalledOnce();
  });

  it("scopes signed webhook rate limits to one SMS account and route", async () => {
    const support = fixture({
      account: createSmsTestAccount({
        accountId: "support",
        accountSid: "AC-support",
        webhookPath: "/webhooks/sms/support",
        publicWebhookUrl: "https://gateway.example.com/webhooks/sms/support",
      }),
    });
    for (let i = 0; i < 30; i++) {
      await support.sms({ MessageSid: "SM-" + i });
    }
    await support.sms({ MessageSid: "SM-over" }, 429);
    await fixture().sms();
  });

  it("meters inbound dispatch per sender without throttling signed delivery callbacks", async () => {
    const warn = vi.fn();
    const f = fixture({ log: { warn } });
    const options = { remoteAddress: "203.0.113.30" };
    for (let i = 0; i < 30; i++) {
      await f.sms({ MessageSid: "SM-" + i }, 200, options);
    }
    await f.sms({ MessageSid: "SM-over", From: "RCS:+1 (555) 123-4567" }, 429, options);
    expect(enqueueSmsIngress).toHaveBeenCalledTimes(30);
    expect(warn).toHaveBeenCalledWith("SMS webhook callback rate limit exceeded");
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("+15551234567"));
    await f.sms({ MessageSid: "SM-other", From: "+15559998888" }, 200, options);
    await f.sms({ MessageSid: "SM-still-over" }, 429, { remoteAddress: "203.0.113.31" });
    await f.post(f.statusForm({ MessageStatus: "delivered" }));
    expect(f.delivery.record).toHaveBeenCalledOnce();
    expect(enqueueSmsIngress).toHaveBeenCalledTimes(31);
  });

  it("bounds aggregate inbound fan-out without throttling signed delivery callbacks", async () => {
    const f = fixture();
    for (let i = 0; i < 300; i++) {
      await f.sms({ MessageSid: "SM-" + i, From: "+1555" + i.toString().padStart(7, "0") });
    }
    await f.sms({ MessageSid: "SM-over", From: "+15559999999" }, 429);
    await f.post(f.statusForm({ MessageStatus: "delivered" }));
    expect(f.delivery.record).toHaveBeenCalledOnce();
    expect(enqueueSmsIngress).toHaveBeenCalledTimes(300);
  });

  it("shares one quota for invalid signed senders without throttling a valid sender", async () => {
    const f = fixture();
    for (let i = 0; i < 30; i++) {
      await f.sms({ MessageSid: "SM-" + i, From: "12345" });
    }
    await f.sms({ MessageSid: "SM-over", From: "+1555" }, 429);
    await f.sms();
    expect(enqueueSmsIngress).toHaveBeenCalledTimes(31);
  });

  it.each(["ingress", "delivery"] as const)(
    "meters unsigned %s by client address",
    async (kind) => {
      const f = fixture({
        cfg: { gateway: { trustedProxies: ["127.0.0.1"] } },
        account: createSmsTestAccount({ dangerouslyDisableSignatureValidation: true }),
      });
      const form = (index: number) =>
        kind === "delivery"
          ? f.statusForm({ MessageSid: "SM-" + index })
          : createSmsTestForm(
              { MessageSid: "SM-" + index, From: "+1555000" + (1000 + index) },
              f.account,
            );
      for (let i = 0; i < 30; i++) {
        await f.post(form(i), 200, proxy("203.0.113.40"), "unused");
      }
      await f.post(form(30), 429, proxy("203.0.113.40"), "unused");
      const effect = kind === "delivery" ? f.delivery.record : enqueueSmsIngress;
      expect(effect).toHaveBeenCalledTimes(30);
      if (kind === "delivery") {
        await f.post(form(31), 200, proxy("203.0.113.41"), "unused");
        expect(effect).toHaveBeenCalledTimes(31);
      }
    },
  );
});

// Signatures below come from SignalWire's official compatibility-api 3.2.1 and sdk 3.18.2 validators.
const SIGNALWIRE_INBOUND_SIGNATURE = "Vh3Yn1U5eRpYMQ+4VN/q9F13miw=";
const SIGNALWIRE_INBOUND_PORT_443_SIGNATURE = "LI+Fj5Acpv5yXG2bOj73m56ezp0=";
const SIGNALWIRE_STATUS_SIGNATURE = "L4RGo71mRy31hltM56iq3GwZga8=";
const SIGNALWIRE_PATH = "/webhooks/sms/signalwire";
const SIGNALWIRE_STATUS_PATH = `${SIGNALWIRE_PATH}?openclaw_sms_event=status`;
const signalWireInboundForm = (fields: Record<string, string> = {}) => ({
  MessageSid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  AccountSid: SIGNALWIRE_TEST_PROJECT,
  From: "+12505550124",
  To: "+12505550199",
  Body: "hello + café 😀",
  NumMedia: "0",
  MessageStatus: "received",
  ...fields,
});
const signalWireStatusForm = () => ({
  MessageSid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  AccountSid: SIGNALWIRE_TEST_PROJECT,
  From: "+12505550199",
  To: "+12505550124",
  MessageStatus: "delivered",
});

describe("createSmsWebhookHandler for SignalWire", () => {
  beforeEach(() => {
    assertSmsCredentialOwnerAvailable.mockReset();
    enqueueSmsIngress.mockReset().mockResolvedValue({ kind: "accepted", duplicate: false });
    advanceSmsTestAccountId();
  });

  function signalWireFixture() {
    const account = createSignalWireTestAccount();
    const delivery = createSmsTestDeliveryRecorder();
    const handler = createSmsWebhookHandler({
      cfg: {},
      account,
      delivery,
      ingress: { enqueue: enqueueSmsIngress },
    });
    async function post(params: {
      form?: Record<string, string>;
      body?: string;
      path?: string;
      headers?: Record<string, string>;
      status: number;
    }) {
      const body = params.body ?? new URLSearchParams(params.form).toString();
      const req = createSmsTestRequest(
        { body, signature: "" },
        {
          headers: {
            "content-type": "application/x-www-form-urlencoded; charset=utf-8",
            ...params.headers,
          },
        },
      );
      if (!params.headers?.["x-twilio-signature"]) {
        delete req.headers["x-twilio-signature"];
      }
      req.url = params.path ?? SIGNALWIRE_PATH;
      const res = createResponse();
      await handler(req, res);
      expect(res.statusCode).toBe(params.status);
      return res;
    }
    const signed = (form: Record<string, string>, url = account.publicWebhookUrl) =>
      signForm(form, { ...account, authToken: SIGNALWIRE_TEST_SIGNING_KEY, publicWebhookUrl: url })
        .signature;
    return { account, delivery, post, signed };
  }

  it.each([
    { name: "configured URL", signature: SIGNALWIRE_INBOUND_SIGNATURE },
    { name: "default-port URL", signature: SIGNALWIRE_INBOUND_PORT_443_SIGNATURE },
  ])("durably admits an official $name signature", async ({ signature }) => {
    const f = signalWireFixture();
    const form = signalWireInboundForm();
    const res = await f.post({
      form,
      headers: { "x-signalwire-signature": signature },
      status: 200,
    });
    expectDurable(res);
    expect(enqueueSmsIngress).toHaveBeenCalledWith(form);
  });

  it("durably records a signed status callback without admitting it", async () => {
    const f = signalWireFixture();
    const form = signalWireStatusForm();
    expectDurable(
      await f.post({
        form,
        path: SIGNALWIRE_STATUS_PATH,
        headers: { "x-signalwire-signature": SIGNALWIRE_STATUS_SIGNATURE },
        status: 200,
      }),
    );
    expect(enqueueSmsIngress).not.toHaveBeenCalled();
    expect(f.delivery.record).toHaveBeenCalledExactlyOnceWith({ account: f.account, form });
  });

  it.each([
    { name: "an inbound status", fields: { MessageStatus: "received" } },
    { name: "an unknown status", fields: { MessageStatus: "read" } },
    { name: "a malformed message ID", fields: { MessageSid: "bad id" } },
    { name: "another project", fields: { AccountSid: "99999999-2222-4333-8444-555555555555" } },
  ])("acknowledges a signed callback with $name without recording it", async ({ fields }) => {
    const f = signalWireFixture();
    const form = { ...signalWireStatusForm(), ...fields };
    const statusUrl = `${f.account.publicWebhookUrl}?openclaw_sms_event=status`;
    const res = await f.post({
      form,
      path: SIGNALWIRE_STATUS_PATH,
      headers: { "x-signalwire-signature": f.signed(form, statusUrl) },
      status: 200,
    });
    expect(res.setHeaderMock).not.toHaveBeenCalledWith("x-openclaw-delivery-accepted", "durable");
    expect(enqueueSmsIngress).not.toHaveBeenCalled();
    expect(f.delivery.record).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "a signature from another key",
      form: signalWireInboundForm(),
      headers: { "x-signalwire-signature": "AAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
    },
    {
      name: "a tampered body",
      form: signalWireInboundForm({ Body: "hello + cafe" }),
      headers: { "x-signalwire-signature": SIGNALWIRE_INBOUND_SIGNATURE },
    },
    {
      name: "a callback signature replayed on the inbound route",
      form: signalWireStatusForm(),
      headers: { "x-signalwire-signature": SIGNALWIRE_STATUS_SIGNATURE },
    },
    {
      name: "an inbound signature replayed on the callback route",
      form: signalWireInboundForm(),
      path: SIGNALWIRE_STATUS_PATH,
      headers: { "x-signalwire-signature": SIGNALWIRE_INBOUND_SIGNATURE },
    },
    {
      name: "an unknown query route",
      form: signalWireInboundForm(),
      path: `${SIGNALWIRE_PATH}?extra=1`,
      headers: { "x-signalwire-signature": SIGNALWIRE_INBOUND_SIGNATURE },
    },
    {
      name: "only a Twilio signature header",
      form: signalWireInboundForm(),
      headers: { "x-twilio-signature": SIGNALWIRE_INBOUND_SIGNATURE },
    },
  ])("rejects $name", async ({ form, path, headers }) => {
    await signalWireFixture().post({ form, path, headers, status: 403 });
    expect(enqueueSmsIngress).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "repeated fields",
      body: `${new URLSearchParams(signalWireInboundForm()).toString()}&Body=again`,
      headers: { "x-signalwire-signature": SIGNALWIRE_INBOUND_SIGNATURE },
    },
    {
      name: "a non-form content type",
      body: new URLSearchParams(signalWireInboundForm()).toString(),
      headers: {
        "content-type": "application/json",
        "x-signalwire-signature": SIGNALWIRE_INBOUND_SIGNATURE,
      },
    },
  ])("rejects $name as malformed before authentication", async ({ body, headers }) => {
    await signalWireFixture().post({ body, headers, status: 400 });
    expect(enqueueSmsIngress).not.toHaveBeenCalled();
  });

  it.each([
    { name: "another project", fields: { AccountSid: "99999999-2222-4333-8444-555555555555" } },
    { name: "another recipient", fields: { To: "+12505550100" } },
    { name: "a non-E.164 sender", fields: { From: "OpenClaw" } },
    { name: "a status form", fields: { MessageStatus: "delivered" } },
    { name: "an empty message", fields: { Body: "", NumMedia: "0" } },
  ])("acknowledges a signed message from $name without admitting it", async ({ fields }) => {
    const f = signalWireFixture();
    const form = signalWireInboundForm(fields);
    const res = await f.post({
      form,
      headers: { "x-signalwire-signature": f.signed(form) },
      status: 200,
    });
    expect(res.setHeaderMock).not.toHaveBeenCalledWith("x-openclaw-delivery-accepted", "durable");
    expect(enqueueSmsIngress).not.toHaveBeenCalled();
  });

  it("accepts a project ID in another case and media-only messages", async () => {
    const f = signalWireFixture();
    const form = signalWireInboundForm({
      AccountSid: SIGNALWIRE_TEST_PROJECT.toUpperCase(),
      Body: "",
      NumMedia: "1",
    });
    expectDurable(
      await f.post({ form, headers: { "x-signalwire-signature": f.signed(form) }, status: 200 }),
    );
    expect(enqueueSmsIngress).toHaveBeenCalledWith(form);
  });
});
