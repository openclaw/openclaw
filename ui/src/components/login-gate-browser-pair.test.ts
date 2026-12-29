/* @vitest-environment jsdom */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBrowserGatewayConnectPlan } from "../api/gateway-connect-plan.ts";
import { makeBootRecord } from "../app/bootstrap.test-support.ts";
import { createBrowserPairSession } from "../lib/browser-pair.ts";
import {
  loadDeviceAuthToken,
  loadOrCreateDeviceIdentity,
  storeDeviceAuthToken,
} from "../lib/nodes/index.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import "./login-gate-browser-pair.tsx";
import { canPairBrowserWithGateway } from "./login-gate-solid.tsx";
import { mountFailure } from "./login-gate.test-support.ts";

vi.mock("../lib/nodes/index.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/nodes/index.ts")>()),
  loadOrCreateDeviceIdentity: vi.fn(async () => ({
    deviceId: "0123456789abcdef",
    publicKey: "public",
    privateKey: "private",
  })),
  signDevicePayload: vi.fn(async () => "signature"),
}));

const issued = { command: "openclaw pair work:ABCD-EFGH" };
const started = {
  requestId: "request-1",
  code: "ABCDEFGH",
  command: issued.command,
  expiresAtMs: Date.now() + 600_000,
};
const approved = {
  status: "approved",
  deviceToken: "device-token",
  role: "operator",
  scopes: ["operator.admin", "operator.read"],
};

function storedToken(url: string) {
  return loadDeviceAuthToken({ deviceId: "0123456789abcdef", gatewayUrl: url, role: "operator" });
}
const gatewayUrl = `ws://${window.location.host}`;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function stubReplies(...replies: (Response | Error)[]) {
  const fetchMock = vi.fn<typeof fetch>(async () => {
    const reply = replies.shift();
    if (!reply || reply instanceof Error) {
      throw reply ?? new Error("Unexpected browser pairing request");
    }
    return reply;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function session() {
  const handlers = { onState: vi.fn(), onApproved: vi.fn() };
  return { ...handlers, ...createBrowserPairSession({ basePath: "", ...handlers }) };
}

async function settle() {
  await vi.advanceTimersByTimeAsync(10);
}

async function mountWaitingGate(lastError = "", code: string | null = null) {
  const collect = vi.fn(async () => json(approved));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => (url.endsWith("/start") ? json(started) : collect())),
  );
  const onBrowserPaired = vi.fn();
  const element = await mountFailure(lastError, code);
  element.props = {
    ...element.props,
    gatewayUrl,
    onBrowserPaired,
  };
  await settle();
  const hold = Promise.withResolvers<void>();
  collect.mockImplementationOnce(async () => {
    await hold.promise;
    return json(approved);
  });
  element.querySelector<HTMLButtonElement>(".login-gate__browser-pair-start")!.click();
  await settle();
  expect(element.querySelector("#login-gate-url")).toBeNull();
  element.querySelector<HTMLButtonElement>(".login-gate__browser-pair-get")!.click();
  await settle();
  expect(element.querySelector(".login-gate__command--hero")?.textContent).toContain(
    "work:ABCD-EFGH",
  );
  return { element, collect, onBrowserPaired, approve: hold.resolve };
}

type WaitingGate = Awaited<ReturnType<typeof mountWaitingGate>>;

async function expectRetired(gate: WaitingGate) {
  await settle();
  gate.approve();
  await settle();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(gate.onBrowserPaired).not.toHaveBeenCalled();
  expect(gate.collect).toHaveBeenCalledTimes(1);
}

describe("browser pairing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits through refreshed props, then connects to the issuing Gateway", async () => {
    const gate = await mountWaitingGate();
    gate.element.props = { ...gate.element.props, hasToken: true };
    await settle();
    gate.approve();
    await settle();
    expect(gate.onBrowserPaired).toHaveBeenCalledWith(gatewayUrl);
    expect(storedToken(gatewayUrl)).toMatchObject({ token: "device-token" });
    expect(gate.element.querySelector("#login-gate-url")).not.toBeNull();
  });

  it.each(["test-token", "other-token"])(
    "retires only the replaced device on direct pairing (%s)",
    async (token) => {
      vi.stubGlobal("localStorage", createStorageMock());
      const key = "openclaw.control.bootRecord.v1:" + gatewayUrl;
      const saved = JSON.stringify(
        makeBootRecord(gatewayUrl, { authMethod: "device-token", proxy: true }),
      );
      localStorage.setItem(key, saved);
      storeDeviceAuthToken({
        gatewayUrl,
        deviceId: "0123456789abcdef",
        role: "operator",
        token,
        confirmOnBoot: true,
      });
      const gate = await mountWaitingGate();
      expect(localStorage.getItem(key)).toBe(saved);
      gate.approve();
      await settle();
      expect(storedToken(gatewayUrl)?.token).toBe(approved.deviceToken);
      expect(storedToken(gatewayUrl)?.confirmOnBoot).toBeUndefined();
      expect(localStorage.getItem(key)).toBe(token === "test-token" ? null : saved);
    },
  );

  it("hides direct pairing on remote ingress and embedded ID transport", () => {
    document.documentElement.setAttribute("data-openclaw-remote-ingress", "true");
    try {
      expect(canPairBrowserWithGateway(gatewayUrl, "")).toBe(false);
    } finally {
      document.documentElement.removeAttribute("data-openclaw-remote-ingress");
    }
    document.documentElement.setAttribute("data-openclaw-id-enabled", "true");
    document.documentElement.setAttribute("data-openclaw-control-ui-base-path", "");
    vi.stubGlobal("__openclawTransport", {});
    try {
      expect(canPairBrowserWithGateway(gatewayUrl, "")).toBe(false);
    } finally {
      document.documentElement.removeAttribute("data-openclaw-id-enabled");
      document.documentElement.removeAttribute("data-openclaw-control-ui-base-path");
    }
  });

  it("explains administrator pairing on the Gateway host", async () => {
    const gate = await mountWaitingGate();
    expect(gate.element.textContent).toContain("Run on the computer running OpenClaw");
    expect(gate.element.textContent).toContain("administrator access");
    expect(gate.element.textContent).toContain("Never share the code");
    expect(gate.element.querySelector(".login-gate__command--hero code")?.textContent).toBe(
      "openclaw pair work:ABCD-EFGH",
    );
  });

  it("shows reconnecting until a pending reply restores waiting without a new request", async () => {
    const fetchMock = stubReplies(
      json(started),
      new Error("offline"),
      json({ status: "pending" }),
      json(approved),
    );
    const pair = session();
    await pair.start(gatewayUrl);
    await settle();
    expect(pair.onState).toHaveBeenLastCalledWith({
      kind: "reconnecting",
      ...issued,
    });
    await vi.advanceTimersByTimeAsync(2_100);
    expect(pair.onState).toHaveBeenLastCalledWith({
      kind: "waiting",
      ...issued,
    });
    await vi.advanceTimersByTimeAsync(2_100);
    expect(pair.onApproved).toHaveBeenCalledWith(gatewayUrl);
    const requests = fetchMock.mock.calls.map(([url, init]) => {
      assert(typeof url === "string");
      assert(typeof init?.body === "string");
      return { url, body: JSON.parse(init.body) };
    });
    expect(requests.filter(({ url }) => url.endsWith("/start"))).toHaveLength(1);
    expect(requests.slice(1).every(({ body }) => body.requestId === "request-1")).toBe(true);
    pair.dispose();
  });

  it("times out a stalled fetch and resumes the same request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(started))
      .mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => reject(new Error("Browser pairing request aborted")),
              {
                once: true,
              },
            );
          }),
      )
      .mockResolvedValueOnce(json(approved));
    vi.stubGlobal("fetch", fetchMock);
    const pair = session();
    await pair.start(gatewayUrl);
    await settle();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(pair.onState).toHaveBeenLastCalledWith({
      kind: "reconnecting",
      ...issued,
    });
    await vi.advanceTimersByTimeAsync(2_100);
    expect(pair.onApproved).toHaveBeenCalledWith(gatewayUrl);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    pair.dispose();
  });

  it("retires a waiting attempt when the Gateway target is replaced from outside", async () => {
    const gate = await mountWaitingGate();
    gate.element.props = { ...gate.element.props, gatewayUrl: `${gatewayUrl}/replaced` };
    await expectRetired(gate);
    expect(gate.element.querySelector(".login-gate__command--hero")).toBeNull();
  });

  it.each([
    ["the form", "", null],
    ["the status view", "pairing required", "PAIRING_REQUIRED"],
  ])("goes back to sign-in from pairing opened on %s", async (_, error, code) => {
    const gate = await mountWaitingGate(error, code);
    gate.element.querySelector<HTMLButtonElement>(".login-gate__browser-pair-back")!.click();
    await expectRetired(gate);
    const status = gate.element.querySelector('.login-gate__body[data-kind="pairing-required"]');
    expect(status !== null).toBe(error !== "");
    expect(gate.element.querySelector("#login-gate-url")).not.toBeNull();
  });

  it("stops polling when the gate is removed", async () => {
    const gate = await mountWaitingGate();
    gate.element.remove();
    await expectRetired(gate);
  });

  it("keeps waiting through failed polls, then hands over the approval", async () => {
    const fetchMock = stubReplies(
      json(started),
      json({ status: "pending" }),
      json({ error: "rate_limited" }, 429),
      json(approved),
    );
    const pair = session();
    await pair.start("ws://gateway.example");
    expect(pair.onState).toHaveBeenLastCalledWith({
      kind: "waiting",
      ...issued,
    });
    await vi.advanceTimersByTimeAsync(4_100);
    expect(pair.onApproved).toHaveBeenCalledWith("ws://gateway.example");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(storedToken("ws://gateway.example")).toMatchObject({
      token: "device-token",
      scopes: expect.arrayContaining(["operator.admin", "operator.read"]),
    });
    for (const [, init] of fetchMock.mock.calls as unknown as [string, RequestInit][]) {
      expect(init.credentials).toBe("same-origin");
    }
  });

  it.each([
    [{ status: "rejected" }, 200, "declined"],
    [{ status: "expired" }, 200, "expired"],
    [{ error: "not_found" }, 404, "expired"],
  ])("stops on a final answer %j", async (body, status, reason) => {
    stubReplies(json(started), json(body, status));
    const pair = session();
    await pair.start("ws://gateway.example");
    await settle();
    expect(pair.onState).toHaveBeenLastCalledWith({ kind: "failed", reason });
  });

  it("awaits signed withdrawal and ignores a late collect approval", async () => {
    const collect = Promise.withResolvers<Response>();
    const withdrawal = Promise.withResolvers<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(started))
      .mockReturnValueOnce(collect.promise)
      .mockReturnValueOnce(withdrawal.promise);
    vi.stubGlobal("fetch", fetchMock);
    const pair = session();
    await pair.start(gatewayUrl);
    await settle();
    const cancelling = pair.cancel();
    await settle();
    expect(pair.onState).toHaveBeenLastCalledWith({
      kind: "cancelling",
      ...issued,
    });
    const cancellationRequest = fetchMock.mock.calls[2];
    if (!cancellationRequest) {
      throw new Error("Cancel did not send a withdrawal request");
    }
    const [url, init] = cancellationRequest;
    expect(url).toBe("/__openclaw__/browser-pair/cancel");
    expect(JSON.parse(String(init.body))).toMatchObject({
      requestId: "request-1",
      deviceId: "0123456789abcdef",
      publicKey: "public",
      signature: "signature",
    });
    collect.resolve(json(approved));
    await settle();
    expect(pair.onApproved).not.toHaveBeenCalled();
    expect(pair.onState).toHaveBeenLastCalledWith({
      kind: "cancelling",
      ...issued,
    });
    withdrawal.resolve(json({ status: "cancelled" }));
    await cancelling;
    expect(pair.onState).toHaveBeenLastCalledWith({ kind: "cancelled" });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps a failed withdrawal visible and retries the same request", async () => {
    const fetchMock = stubReplies(
      json(started),
      json({ status: "pending" }),
      new Error("offline"),
      json({ status: "cancelled" }),
    );
    const pair = session();
    await pair.start(gatewayUrl);
    await settle();
    await pair.cancel();
    expect(pair.onState).toHaveBeenLastCalledWith({
      kind: "cancelFailed",
      ...issued,
    });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await pair.cancel();
    expect(pair.onState).toHaveBeenLastCalledWith({ kind: "cancelled" });
    expect(
      fetchMock.mock.calls.slice(2).every(([url, init]) => {
        assert(typeof url === "string");
        assert(typeof init?.body === "string");
        return url.endsWith("/cancel") && JSON.parse(init.body).requestId === "request-1";
      }),
    ).toBe(true);
    expect(pair.onApproved).not.toHaveBeenCalled();
  });

  it("renders cancellation failure with a retry rather than hiding the request", async () => {
    const gate = await mountWaitingGate();
    const withdrawal = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockReturnValueOnce(withdrawal.promise);
    const cancel = [...gate.element.querySelectorAll("button")].find(
      (button) => button.textContent === "Cancel",
    );
    expect(cancel).toBeDefined();
    cancel?.click();
    await settle();
    expect(gate.element.textContent).toContain("Withdrawing the request");
    expect(gate.element.querySelector(".login-gate__command--hero")).not.toBeNull();
    withdrawal.reject(new Error("offline"));
    await settle();
    expect(gate.element.querySelector(".login-gate__progress")?.textContent?.trim()).toBe(
      "Your pairing request might still be open or already approved. Choose Retry cancellation to try withdrawing it again.",
    );
    const retry = [...gate.element.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry cancellation",
    );
    expect(retry).toBeDefined();
    vi.mocked(fetch).mockResolvedValueOnce(json({ status: "cancelled" }));
    retry?.click();
    await settle();
    expect(gate.element.textContent).toContain("Pairing request withdrawn");
    expect(gate.element.querySelector(".login-gate__command--hero")).toBeNull();
    gate.approve();
    await settle();
    expect(gate.onBrowserPaired).not.toHaveBeenCalled();
  });

  it("ends an expired cancellation without claiming withdrawal or retrying", async () => {
    const fetchMock = stubReplies(
      json(started),
      json({ status: "pending" }),
      json({ status: "expired" }),
    );
    const pair = session();
    await pair.start(gatewayUrl);
    await settle();
    await pair.cancel();
    expect(pair.onState).toHaveBeenLastCalledWith({ kind: "failed", reason: "expired" });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(pair.onApproved).not.toHaveBeenCalled();
  });

  it("requires explicit Continue when approval wins cancellation", async () => {
    const gate = await mountWaitingGate();
    vi.mocked(fetch).mockImplementation(async (url) => {
      assert(typeof url === "string");
      return url.endsWith("/cancel") ? json({ status: "approved" }) : json(approved);
    });
    const cancel = [...gate.element.querySelectorAll("button")].find(
      (button) => button.textContent === "Cancel",
    );
    expect(cancel).toBeDefined();
    cancel?.click();
    await settle();
    gate.approve();
    await settle();
    expect(gate.element.querySelector(".login-gate__progress")?.textContent?.trim()).toBe(
      "The pairing request was already approved, so Cancel didn’t remove access. Choose Continue to connect.",
    );
    expect(gate.onBrowserPaired).not.toHaveBeenCalled();
    const proceed = [...gate.element.querySelectorAll("button")].find(
      (button) => button.textContent === "Continue",
    );
    expect(proceed).toBeDefined();
    proceed?.click();
    await settle();
    expect(gate.onBrowserPaired).toHaveBeenCalledWith(gatewayUrl);
  });

  it.each([
    {
      name: "declined",
      replies: [json(started), json({ status: "rejected" })],
      message:
        "An OpenClaw administrator declined this pairing request. Check with them before choosing Retry.",
    },
    {
      name: "expired",
      replies: [json(started), json({ error: "not_found" }, 404)],
      message: "This pairing code no longer works. Choose Retry to request another one.",
    },
    {
      name: "busy",
      replies: [json({ error: "capacity" }, 429)],
      message: "Too many pairing requests right now. Wait before choosing Retry.",
    },
  ])("explains how to retry when pairing is $name", async ({ replies, message }) => {
    stubReplies(...replies);
    const element = await mountFailure("", null);
    element.props = { ...element.props, gatewayUrl };
    await settle();
    element.querySelector<HTMLButtonElement>(".login-gate__browser-pair-start")!.click();
    await settle();
    element.querySelector<HTMLButtonElement>(".login-gate__browser-pair-get")!.click();
    await settle();

    expect(element.querySelector(".login-gate__failure-summary")?.textContent).toBe(message);
    expect(element.querySelector(".login-gate__browser-pair-get")?.textContent).toBe("Retry");
  });

  it.each([
    {
      reason: "the Gateway requires verified sign-in",
      response: () => json({ error: "identity_required" }, 409),
      message:
        "This Gateway requires a sign-in that verifies who you are. Ask an admin how to sign in.",
    },
    {
      reason: "local identity initialization fails",
      response: null,
      message: "This browser couldn’t get ready for pairing. Choose Retry to try again.",
    },
    {
      reason: "the request for a code fails",
      response: () => new TypeError("Synthetic transport failure"),
      message:
        "Couldn’t get a pairing code. Choose Retry, or choose Back to sign-in to use a different method.",
    },
  ])("shows recovery without a code when $reason", async ({ response, message }) => {
    if (!response) {
      vi.mocked(loadOrCreateDeviceIdentity).mockRejectedValueOnce(
        new Error("Identity unavailable"),
      );
    }
    const fetchMock = stubReplies(...(response ? [response()] : []));
    const element = await mountFailure("", null);
    element.props = { ...element.props, gatewayUrl };
    await settle();
    element.querySelector<HTMLButtonElement>(".login-gate__browser-pair-start")!.click();
    await settle();
    element.querySelector<HTMLButtonElement>(".login-gate__browser-pair-get")!.click();
    await settle();
    expect(element.querySelector(".login-gate__failure-summary")?.textContent).toBe(message);
    expect(element.querySelector(".login-gate__browser-pair-get")?.textContent).toBe("Retry");
    expect(element.querySelector(".login-gate__browser-pair-back")?.textContent?.trim()).toBe(
      "Back to sign-in",
    );
    expect(element.querySelector(".login-gate__command--hero")).toBeNull();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(fetchMock).toHaveBeenCalledTimes(response ? 1 : 0);
  });

  it("waits past the start deadline for the Gateway's answer", async () => {
    const fetchMock = stubReplies(
      json({ ...started, expiresAtMs: Date.now() + 1_000 }),
      json({ status: "pending" }),
      json(approved),
    );
    const pair = session();
    await pair.start("ws://gateway.example");
    await vi.advanceTimersByTimeAsync(2_100);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(pair.onApproved).toHaveBeenCalledWith("ws://gateway.example");
  });

  it("connects with the approved token for this page when storage rejects writes", async () => {
    const url = "ws://blocked-storage.example";
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("quota exceeded", "QuotaExceededError");
      },
      removeItem: () => {},
    });
    stubReplies(json(started), json(approved));
    const pair = session();
    await pair.start(url);
    await settle();
    expect(pair.onApproved).toHaveBeenCalledWith(url);
    const plan = await buildBrowserGatewayConnectPlan({
      opts: { url },
      nonce: "pairing-challenge",
      challengeTs: Date.now(),
      generation: 1,
      serverCapabilities: [],
      signal: new AbortController().signal,
      remoteIngress: false,
      pendingDeviceTokenRetry: false,
    });
    expect(plan.selectedAuth).toMatchObject({
      resolvedDeviceToken: approved.deviceToken,
      usingStoredDeviceToken: true,
    });
    expect(plan.params.auth?.deviceToken).toBe(approved.deviceToken);
  });

  it("offers pairing only for the Gateway serving this page", () => {
    expect(canPairBrowserWithGateway(gatewayUrl, "")).toBe(true);
    expect(canPairBrowserWithGateway(`${gatewayUrl}/team/`, "/team")).toBe(true);
    expect(canPairBrowserWithGateway(`${gatewayUrl}/other`, "/team")).toBe(false);
    expect(canPairBrowserWithGateway(gatewayUrl, "/team")).toBe(false);
    expect(canPairBrowserWithGateway("wss://other.example", "")).toBe(false);
    expect(window.location.protocol).toBe("http:");
    expect(canPairBrowserWithGateway(`wss://${window.location.host}`, "")).toBe(false);
    expect(canPairBrowserWithGateway(`http://${window.location.host}`, "")).toBe(false);
    expect(canPairBrowserWithGateway("", "")).toBe(false);
  });
});
