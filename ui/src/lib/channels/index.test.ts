import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { assert, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { GatewayPendingRequests } from "../../../../packages/gateway-client/src/pending-request.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayEventListener } from "../../api/gateway.ts";
import type { ChannelsPairingListResult, ChannelsStatusSnapshot } from "../../api/types.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { bindUiTimeouts } from "../ui-timeouts.ts";
import { createChannelCapability } from "./index.ts";

type GatewaySnapshot = Parameters<typeof createChannelCapability>[0]["snapshot"];
type LoginResult = { message: string; connected: boolean; qrDataUrl: string };
function loginResult(label: string, connected = false): LoginResult {
  return { message: `${label} login`, connected, qrDataUrl: `data:image/png;base64,${label}-qr` };
}
const capabilities: ReturnType<typeof createChannelCapability>[] = [];
afterEach(() => {
  for (const channels of capabilities.splice(0)) {
    channels.dispose();
  }
});

function createHarness(
  request: GatewayRequestHandler,
  scopes?: string[],
  client: GatewaySnapshot["client"] = createTestGatewayClient(request),
) {
  let snapshot: GatewaySnapshot = {
    client,
    phase: "connected",
    hello: { auth: { role: "operator", scopes } },
  };
  const listeners = new Set<(next: GatewaySnapshot) => void>();
  const eventListeners = new Set<GatewayEventListener>();
  const channels = createChannelCapability({
    get snapshot() {
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeEvents(listener: GatewayEventListener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
  });
  capabilities.push(channels);
  const update = (patch: Partial<GatewaySnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) {
      listener(snapshot);
    }
  };
  return {
    channels,
    update,
    setScopes: (nextScopes: string[]) =>
      update({ hello: { auth: { role: "operator", scopes: nextScopes } } }),
    emitEvent: (event: string) => {
      for (const listener of eventListeners) {
        listener({ type: "event", event, payload: {} });
      }
    },
  };
}

function createChannelsSnapshot(label: string): ChannelsStatusSnapshot {
  return {
    ts: Date.now(),
    channelOrder: ["test"],
    channelLabels: { test: label },
    channels: {},
    channelAccounts: {},
    channelDefaultAccountId: {},
  };
}

function createStaticChannelCapability(request: GatewayRequestHandler) {
  return createHarness(request).channels;
}

describe("channels controller WhatsApp wait", () => {
  it("rejects a stale login result after reconnecting with the same client", async () => {
    const staleWait = createDeferred<LoginResult>();
    const freshWait = createDeferred<LoginResult>();
    let waitCount = 0;
    const request = vi.fn((method: string) => {
      if (method === "web.login.wait") {
        waitCount += 1;
        return waitCount === 1 ? staleWait.promise : freshWait.promise;
      }
      return Promise.resolve(createChannelsSnapshot("fresh"));
    });
    const { channels, update } = createHarness(request);

    const stale = channels.waitWhatsApp();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    update({ phase: "reconnecting" });
    update({ phase: "connected" });

    const fresh = channels.waitWhatsApp();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    freshWait.resolve(loginResult("fresh"));
    await fresh;

    staleWait.resolve(loginResult("stale", true));
    await stale;

    expect(channels.state.whatsappLoginMessage).toBeNull();
    expect(channels.state.whatsappLoginQrDataUrl).toBe("data:image/png;base64,fresh-qr");
    expect(channels.state.whatsappLoginConnected).toBe(false);
    expect(request.mock.calls.filter(([method]) => method === "channels.status")).toHaveLength(1);
  });

  it("keeps an active login wait across pairing-scope changes", async () => {
    const pending = createDeferred<LoginResult>();
    const request = vi.fn((method: string) =>
      method === "web.login.wait"
        ? pending.promise
        : Promise.resolve(createChannelsSnapshot("refreshed")),
    );
    const { channels, setScopes } = createHarness(request, ["operator.pairing"]);

    const wait = channels.waitWhatsApp();
    await vi.waitFor(() => expect(channels.state.whatsappBusy).toBe(true));
    setScopes(["operator.pairing", "operator.read"]);
    expect(channels.state.whatsappBusy).toBe(true);

    pending.resolve({
      message: "login survived scope change",
      connected: false,
      qrDataUrl: "data:image/png;base64,scope-change",
    });
    await wait;

    expect(channels.state.whatsappLoginQrDataUrl).toBe("data:image/png;base64,scope-change");
    expect(channels.state.whatsappBusy).toBe(false);
  });

  it("rejects an active login result when admin access is revoked", async () => {
    const pending = createDeferred<LoginResult>();
    const request = vi.fn(() => pending.promise);
    const { channels, setScopes } = createHarness(request, ["operator.admin", "operator.pairing"]);
    channels.state.whatsappLoginQrDataUrl = "data:image/png;base64,existing";
    channels.state.whatsappLoginSessionKey = "existing-session";

    const wait = channels.waitWhatsApp();
    await vi.waitFor(() => expect(channels.state.whatsappBusy).toBe(true));
    setScopes(["operator.pairing"]);
    expect(channels.state.whatsappBusy).toBe(false);
    expect(channels.state.whatsappLoginQrDataUrl).toBeNull();
    expect(channels.state.whatsappLoginSessionKey).toBeNull();

    pending.resolve(loginResult("stale", true));
    await wait;

    expect(channels.state.whatsappLoginMessage).toBeNull();
    expect(channels.state.whatsappLoginQrDataUrl).toBeNull();
  });

  it("does not apply or refresh a login result after its capability is disposed", async () => {
    const pending = createDeferred<LoginResult>();
    const request = vi.fn(() => pending.promise);
    const channels = createStaticChannelCapability(request);

    const wait = channels.waitWhatsApp();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    channels.dispose();
    pending.resolve(loginResult("stale", true));
    await wait;

    expect(channels.state.whatsappLoginMessage).toBeNull();
    expect(channels.state.whatsappLoginQrDataUrl).toBeNull();
    expect(request).toHaveBeenCalledOnce();

    await channels.waitWhatsApp();
    expect(request).toHaveBeenCalledOnce();
  });
});

describe("channels controller WhatsApp linking", () => {
  const waitParams = (request: ReturnType<typeof vi.fn>) =>
    request.mock.calls
      .filter(([method]) => method === "web.login.wait")
      .map(([, params]) => params);

  it.each([false, true])(
    "retries a QR refused before setup only while still open (closed=%s)",
    async (closed) => {
      const busy = Object.assign(new Error("Setup is busy"), {
        gatewayCode: "UNAVAILABLE",
        details: { code: "SETUP_ADMISSION_BUSY" },
      });
      const start = vi.fn().mockRejectedValueOnce(busy).mockResolvedValue({ connected: true });
      const channels = createStaticChannelCapability(async (method) =>
        method === "web.login.start" ? start() : createChannelsSnapshot("ready"),
      );
      const pending = channels.startWhatsApp(false, "work");
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      if (closed) {
        channels.stopWhatsAppLogin();
      }
      await pending;
      expect(start).toHaveBeenCalledTimes(closed ? 1 : 2);
      expect(channels.state.whatsappLoginConnected).toBe(closed ? null : true);
    },
  );

  it("uses the remaining configured QR startup budget beyond six busy admissions", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    onTestFinished(
      bindUiTimeouts((key) => (key === "ui.whatsapp.login-start" ? 30_001 : undefined)),
    );
    const budgets: unknown[] = [];
    const channels = createStaticChannelCapability(async (method, params, options) => {
      if (method !== "web.login.start") {
        return createChannelsSnapshot("ready");
      }
      budgets.push([params, options?.timeoutMs]);
      if (budgets.length < 7) {
        throw Object.assign(new Error("busy"), {
          gatewayCode: "UNAVAILABLE",
          details: { code: "SETUP_ADMISSION_BUSY" },
        });
      }
      return { connected: true };
    });
    const pending = channels.startWhatsApp(false);
    await vi.runAllTimersAsync();
    await pending;
    expect(budgets).toEqual(
      [30_001, 29_701, 29_101, 27_901, 25_901, 23_901, 21_901].map((remaining) => [
        expect.objectContaining({ timeoutMs: remaining }),
        remaining + 5_000,
      ]),
    );
    expect(channels.state.whatsappLoginConnected).toBe(true);
  });

  it.each([
    { configured: undefined, server: 30_000, transport: 45_000 },
    { configured: 750, server: 750, transport: 10_000 },
    { configured: 30_000, server: 30_000, transport: 35_000 },
    { configured: 60_000, server: 60_000, transport: 65_000 },
  ])(
    "delivers or retires a QR start reply (configured=$configured)",
    async ({ configured, server, transport }) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      onTestFinished(
        bindUiTimeouts((key) => (key === "ui.whatsapp.login-start" ? configured : undefined)),
      );
      const wire = new GatewayPendingRequests({
        createRequestId: () => "start",
        requestTimeoutMs: 45_000,
      });
      const send = vi.fn();
      const channels = createStaticChannelCapability((method, params, options) =>
        method === "web.login.start"
          ? wire.request({ send }, method, params, options)
          : createChannelsSnapshot("ready"),
      );
      const starting = channels.startWhatsApp(true, "work");
      const frame = JSON.parse(send.mock.calls[0]![0]);
      expect(frame).toMatchObject({
        method: "web.login.start",
        params: { channel: "whatsapp", force: true, accountId: "work", timeoutMs: server },
      });
      await vi.advanceTimersByTimeAsync(Math.max(server, 5_000) + 25);
      wire.handleResponse({ type: "res", id: frame.id, ok: true, payload: { connected: true } });
      await starting;
      expect(channels.state.whatsappLoginConnected).toBe(true);
      expect(wire.hasPending).toBe(false);

      const stalled = channels.startWhatsApp(false);
      await vi.advanceTimersByTimeAsync(transport - 1);
      expect(wire.hasPending).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await stalled;
      expect(channels.state.whatsappLoginMessage).toMatch(/timed out/);
      expect(wire.hasPending).toBe(false);
    },
  );

  it("does not spend the QR start reply grace on another busy admission", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    onTestFinished(bindUiTimeouts((key) => (key === "ui.whatsapp.login-start" ? 750 : undefined)));
    const wire = new GatewayPendingRequests({ createRequestId: () => "busy" });
    const send = vi.fn();
    const channels = createStaticChannelCapability((method, params, options) =>
      wire.request({ send }, method, params, options),
    );
    const starting = channels.startWhatsApp(false);
    const { id } = JSON.parse(send.mock.calls[0]![0]);
    await vi.advanceTimersByTimeAsync(751);
    expect(wire.hasPending).toBe(true);
    wire.handleResponse({
      type: "res",
      id,
      ok: false,
      error: { code: "UNAVAILABLE", message: "busy", details: { code: "SETUP_ADMISSION_BUSY" } },
    });
    await vi.runAllTimersAsync();
    await starting;
    expect(send).toHaveBeenCalledTimes(1);
    expect(channels.state.whatsappLoginMessage).toMatch(/WhatsApp login timed out/);
    expect(wire.hasPending).toBe(false);
  });

  it("watches the shown code, follows a new code and stops once linked", async () => {
    const waits = [
      { connected: false, message: "QR refreshed.", qrDataUrl: "data:image/png;base64,second" },
      { connected: true, message: "Linked!" },
    ];
    const request = vi.fn(async (method: string) => {
      if (method === "web.login.start") {
        return { message: "Scan", qrDataUrl: "data:image/png;base64,first" };
      }
      if (method === "web.login.wait") {
        return waits.shift();
      }
      return createChannelsSnapshot("linked");
    });
    const channels = createStaticChannelCapability(request);
    const shown: Array<string | null> = [];
    channels.subscribe((state) => shown.push(state.whatsappLoginQrDataUrl));

    await channels.startWhatsApp(false);
    await vi.waitFor(() => expect(channels.state.whatsappLoginConnected).toBe(true));

    expect(waitParams(request)).toEqual([
      { channel: "whatsapp", timeoutMs: 180_000, currentQrDataUrl: "data:image/png;base64,first" },
      { channel: "whatsapp", timeoutMs: 180_000, currentQrDataUrl: "data:image/png;base64,second" },
    ]);
    expect(shown).toContain("data:image/png;base64,second");
    expect(channels.state).toMatchObject({ whatsappLoginQrDataUrl: null, whatsappBusy: false });
    await vi.waitFor(() =>
      expect(request.mock.calls.filter(([method]) => method === "channels.status")).toHaveLength(2),
    );
  });

  it("keeps Relink and Logout available while it waits for a scan", async () => {
    const pending = createDeferred<LoginResult>();
    const request = vi.fn((method: string) =>
      method === "web.login.start"
        ? Promise.resolve({ message: "Scan", qrDataUrl: "data:image/png;base64,first" })
        : method === "web.login.wait"
          ? pending.promise
          : Promise.resolve(createChannelsSnapshot("status")),
    );
    const channels = createStaticChannelCapability(request);

    await channels.startWhatsApp(false);
    await vi.waitFor(() => expect(waitParams(request)).toHaveLength(1));

    expect(channels.state).toMatchObject({
      whatsappBusy: false,
      whatsappLoginQrDataUrl: "data:image/png;base64,first",
    });
    pending.resolve(loginResult("ignored", false));
  });

  it.each([
    {
      code: "qr-expired",
      message: "The WhatsApp QR code expired. Start a new login to get another code.",
    },
    {
      code: "wait-timeout",
      message:
        "OpenClaw couldn’t confirm the WhatsApp connection yet. Check again, or get a new QR code if it expired.",
    },
  ])("offers a new QR when the wait ends: $code", async ({ code, message }) => {
    registerSettingsEnglish();
    const request = vi.fn(async (method: string) =>
      method === "web.login.start"
        ? { message: "Scan", qrDataUrl: "data:image/png;base64,first" }
        : method === "web.login.wait"
          ? {
              connected: false,
              code,
              message,
            }
          : createChannelsSnapshot("status"),
    );
    const channels = createStaticChannelCapability(request);

    await channels.startWhatsApp(false);
    await vi.waitFor(() => expect(channels.state.whatsappLoginQrDataUrl).toBeNull());

    expect(waitParams(request)).toHaveLength(1);
    expect(channels.state).toMatchObject({
      whatsappLoginConnected: false,
      whatsappLoginExpired: true,
      whatsappLoginMessage: "This QR code expired. Show a new one to keep linking.",
      whatsappBusy: false,
    });
  });

  it.each([750, 200_000])(
    "receives the final WhatsApp wait-timeout reply after a %i ms server wait",
    async (budget) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      onTestFinished(
        bindUiTimeouts((key) => (key === "ui.whatsapp.login-wait" ? budget : undefined)),
      );
      const queue = new GatewayPendingRequests({ createRequestId: () => "wait" });
      const send = vi.fn();
      const channels = createStaticChannelCapability((method, params, options) =>
        method === "web.login.wait"
          ? queue.request({ send }, method, params, { ...options, expectFinal: true })
          : createChannelsSnapshot("ready"),
      );
      const waiting = channels.waitWhatsApp("work");
      await vi.advanceTimersByTimeAsync(0);
      const frame = send.mock.calls[0]?.[0];
      assert(typeof frame === "string");
      const { id, params } = JSON.parse(frame);
      expect(params).toMatchObject({ channel: "whatsapp", accountId: "work", timeoutMs: budget });
      queue.handleResponse({ type: "res", id, ok: true, payload: { status: "accepted" } });
      await vi.advanceTimersByTimeAsync(Math.max(budget, 1000) + 25);
      queue.handleResponse({
        type: "res",
        id,
        ok: true,
        payload: {
          connected: false,
          code: "wait-timeout",
          message: "Could not confirm the connection.",
        },
      });
      await waiting;
      expect(channels.state).toMatchObject({
        whatsappLoginExpired: true,
        whatsappLoginConnected: false,
      });
      expect(queue.hasPending).toBe(false);
    },
  );

  it("forgets a watched code when setup closes", async () => {
    const pending = createDeferred<LoginResult>();
    const request = vi.fn((method: string) =>
      method === "web.login.start"
        ? Promise.resolve({ message: "Scan", qrDataUrl: "data:image/png;base64,first" })
        : method === "web.login.wait"
          ? pending.promise
          : Promise.resolve(createChannelsSnapshot("status")),
    );
    const channels = createStaticChannelCapability(request);

    await channels.startWhatsApp(false);
    await vi.waitFor(() => expect(waitParams(request)).toHaveLength(1));
    channels.stopWhatsAppLogin();
    expect(channels.state).toMatchObject({ whatsappLoginQrDataUrl: null, whatsappBusy: false });

    pending.resolve(loginResult("late", true));
    await Promise.resolve();

    expect(channels.state.whatsappLoginConnected).toBeNull();
    expect(waitParams(request)).toHaveLength(1);
  });
});

describe("channels controller WhatsApp provider selection", () => {
  it("carries the provider session key from login start into wait", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "web.login.start") {
        return { message: "scan", sessionKey: "opaque-session" };
      }
      if (method === "web.login.wait") {
        return { connected: true, message: "connected" };
      }
      return createChannelsSnapshot("refreshed");
    });
    const channels = createStaticChannelCapability(request);

    await channels.startWhatsApp(false);
    await channels.waitWhatsApp();

    expect(request).toHaveBeenCalledWith(
      "web.login.start",
      expect.objectContaining({ channel: "whatsapp" }),
      { signal: expect.any(AbortSignal), defaultTimeout: true },
    );
    expect(request).toHaveBeenCalledWith(
      "web.login.wait",
      expect.objectContaining({ channel: "whatsapp", sessionKey: "opaque-session" }),
      { signal: expect.any(AbortSignal) },
    );
    expect(channels.state.whatsappLoginSessionKey).toBeNull();
  });
});

describe("channels controller WhatsApp logout", () => {
  it.each([false, true])(
    "clears login state only with confirmed clearance: %s",
    async (cleared) => {
      const request = vi.fn(async (method: string) =>
        method === "channels.logout"
          ? { cleared, loggedOut: cleared }
          : createChannelsSnapshot("refreshed"),
      );
      const channels = createStaticChannelCapability(request);
      channels.state.whatsappLoginMessage = "Scan this QR.";
      channels.state.whatsappLoginQrDataUrl = "data:image/png;base64,current-qr";
      channels.state.whatsappLoginConnected = true;

      const accountId = cleared ? undefined : "work";
      await channels.logoutWhatsApp(accountId);

      expect(request).toHaveBeenCalledWith("channels.logout", {
        channel: "whatsapp",
        ...(accountId ? { accountId } : {}),
      });
      expect(request.mock.calls.filter(([method]) => method === "channels.status")).toHaveLength(1);
      expect(channels.state).toMatchObject({
        whatsappLoginMessage: cleared
          ? "Signed out."
          : "No saved WhatsApp session was cleared. It may already be gone or need manual cleanup.",
        whatsappLoginQrDataUrl: cleared ? null : "data:image/png;base64,current-qr",
        whatsappLoginConnected: cleared ? null : true,
        whatsappBusy: false,
      });
    },
  );
});

describe("channels controller WhatsApp mutation failures", () => {
  it.each(["web.login.start", "web.login.wait"])(
    "publishes rejected %s without probing status",
    async (method) => {
      const request = vi.fn(async (requestedMethod: string) => {
        if (requestedMethod === method) {
          throw new Error("WhatsApp request rejected");
        }
        return createChannelsSnapshot("unexpected refresh");
      });
      const channels = createStaticChannelCapability(request);
      channels.state.whatsappLoginQrDataUrl = "data:image/png;base64,current-qr";
      channels.state.whatsappLoginConnected = true;
      const updates: Array<{ busy: boolean; message: string | null }> = [];
      channels.subscribe((state) => {
        updates.push({ busy: state.whatsappBusy, message: state.whatsappLoginMessage });
      });

      await (method === "web.login.start"
        ? channels.startWhatsApp(false)
        : channels.waitWhatsApp());

      expect(
        request.mock.calls.filter(([requestedMethod]) => requestedMethod === "channels.status"),
      ).toHaveLength(0);
      expect(request.mock.calls.filter(([name]) => name === method)).toHaveLength(1);
      expect(updates.at(-1)).toEqual({ busy: false, message: "WhatsApp request rejected" });
      expect(channels.state.whatsappLoginQrDataUrl).toBeNull();
      expect(channels.state.whatsappLoginConnected).toBeNull();
    },
  );
});

describe("channels controller DM pairing", () => {
  const pairingTarget = { channel: "whatsapp", accountId: "personal", requestId: "request-1" };
  const approvalParams = { ...pairingTarget, notify: false, bootstrapCommandOwner: false };
  const approved = {
    requestId: "request-1",
    senderId: "+1555",
    notification: "not-requested" as const,
    commandOwnerBootstrap: "not-requested" as const,
    identityLink: "not-requested" as const,
  };
  const emptyPairing: ChannelsPairingListResult = {
    accounts: [],
    requests: [],
    commandOwnerConfigured: true,
    limits: { pendingPerAccount: 3, ttlMs: 3_600_000 },
  };
  const pendingPairing: ChannelsPairingListResult = {
    ...emptyPairing,
    accounts: [
      {
        channel: "whatsapp",
        channelLabel: "WhatsApp",
        accountId: "personal",
        notifySupported: true,
      },
    ],
    requests: [
      {
        ...pairingTarget,
        channelLabel: "WhatsApp",
        senderId: "+1555",
        senderLabel: "Phone number",
        createdAt: "2026-07-20T10:00:00.000Z",
        lastSeenAt: "2026-07-20T10:00:00.000Z",
        expiresAt: "2026-07-20T11:00:00.000Z",
        notifySupported: true,
      },
    ],
  };

  it("keeps reviews and friend requests visible when either refresh fails", async () => {
    const review = { id: "held", peer: "mira", direction: "outbound", reason: "Private details" };
    let unavailable = "channels.pairing.list";
    const { channels, update } = createHarness(async (method) => {
      if (method === unavailable) {
        throw new Error("offline");
      }
      return method === "reef.reviews.list" ? [review] : pendingPairing;
    });
    update({
      hello: {
        auth: { role: "operator", scopes: ["operator.admin"] },
        features: { methods: ["reef.reviews.list"] },
      },
    });
    await channels.refreshPairing({ background: true });
    expect(channels.state.reefReviews).toEqual([review]);
    unavailable = "reef.reviews.list";
    await channels.refreshPairing({ background: true });
    expect(channels.state.pairingSnapshot).toEqual(pendingPairing);
    expect(channels.state.reefReviews).toEqual([review]);
  });

  it("does not bring back a handled Reef review from an older list or a different account", async () => {
    const review = { id: "held", peer: "mira", direction: "outbound", reason: "Private details" };
    const late = Promise.withResolvers<(typeof review)[]>();
    const pairingRead = Promise.withResolvers<typeof pendingPairing>();
    let reads = 0;
    const { channels, update, setScopes } = createHarness(async (method) => {
      if (method === "reef.reviews.list") {
        return ++reads === 2 ? late.promise : [review];
      }
      if (method === "reef.reviews.decide") {
        return reads === 1 ? { decided: false, error: "Retry approval" } : { decided: true };
      }
      return reads === 2 ? pairingRead.promise : emptyPairing;
    });
    update({
      hello: {
        auth: { role: "operator", scopes: ["operator.admin"] },
        features: { methods: ["reef.reviews.list"] },
      },
    });
    await channels.refreshPairing();
    expect(channels.state.reefReviews).toEqual([review]);
    await expect(channels.decideReefReview(review.id, true)).resolves.toMatchObject({
      error: "Retry approval",
    });
    expect(channels.state.reefReviews).toEqual([review]);
    const refresh = channels.refreshPairing();
    await channels.decideReefReview(review.id, false);
    pairingRead.resolve(pendingPairing);
    await refresh;
    expect(channels.state.pairingSnapshot?.requests).toHaveLength(1);
    late.resolve([review]);
    await late.promise;
    expect(channels.state.reefReviews).toEqual([]);
    await channels.refreshPairing();
    setScopes(["operator.pairing"]);
    expect(channels.state.reefReviews).toBeUndefined();
  });

  it("loads pending requests and refreshes after dismissal", async () => {
    let listCount = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "channels.pairing.list") {
        listCount += 1;
        return listCount === 1 ? pendingPairing : emptyPairing;
      }
      return {};
    });
    const channels = createStaticChannelCapability(request);

    await channels.refreshPairing();
    expect(channels.state.pairingSnapshot?.requests).toHaveLength(1);

    await expect(channels.dismissPairing(pairingTarget)).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith("channels.pairing.dismiss", pairingTarget);
    expect(channels.state.pairingSnapshot?.requests).toEqual([]);
    expect(channels.state.pairingBusy).toBeNull();
  });

  it("keeps the row resolved when refresh fails and blocks polling during mutation", async () => {
    const approvalResult = createDeferred<typeof approved>();
    let listCount = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "channels.pairing.list") {
        listCount += 1;
        if (listCount === 1) {
          return pendingPairing;
        }
        throw new Error("refresh unavailable");
      }
      return approvalResult.promise;
    });
    const channels = createStaticChannelCapability(request);
    await channels.refreshPairing();

    const approval = channels.approvePairing(approvalParams);
    await vi.waitFor(() => expect(channels.state.pairingBusy?.requestId).toBe("request-1"));
    await channels.refreshPairing();
    expect(listCount).toBe(1);

    approvalResult.resolve(approved);
    await expect(approval).resolves.toEqual(approved);

    expect(channels.state.pairingSnapshot?.requests).toEqual([]);
    expect(channels.state.pairingLoading).toBe(false);
  });

  it("does not let a pre-approval list restore the resolved request", async () => {
    const staleList = createDeferred<ChannelsPairingListResult>();
    const freshList = createDeferred<ChannelsPairingListResult>();
    let listCount = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "channels.pairing.list") {
        listCount += 1;
        return listCount === 1 ? staleList.promise : freshList.promise;
      }
      return approved;
    });
    const channels = createStaticChannelCapability(request);

    const staleRefresh = channels.refreshPairing();
    await channels.refreshPairing();
    expect(listCount).toBe(1);
    const approval = channels.approvePairing(approvalParams);
    await vi.waitFor(() => expect(listCount).toBe(2));
    freshList.resolve(emptyPairing);
    await approval;

    staleList.resolve(pendingPairing);
    await staleRefresh;

    expect(channels.state.pairingSnapshot?.requests).toEqual([]);
  });

  it.each(["disconnect", "authorization", "dispose"] as const)(
    "retires pairing loading and drops late data after %s",
    async (change) => {
      const pending = createDeferred<ChannelsPairingListResult>();
      const request = vi.fn().mockReturnValue(pending.promise);
      const { channels, update, setScopes } = createHarness(request, ["operator.pairing"]);
      const refresh = channels.refreshPairing();
      expect(channels.state.pairingLoading).toBe(true);

      if (change === "disconnect") {
        update({ phase: "reconnecting" });
      } else if (change === "authorization") {
        setScopes([]);
      } else {
        channels.dispose();
      }
      expect(channels.state.pairingLoading).toBe(false);
      pending.resolve(pendingPairing);
      await refresh;
      expect(channels.state.pairingSnapshot).toBeNull();
    },
  );

  it("retains sender metadata on disconnect and clears it on pairing-scope changes", () => {
    const { channels, update, setScopes } = createHarness(vi.fn(), ["operator.pairing"]);
    channels.state.pairingSnapshot = pendingPairing;

    update({ phase: "reconnecting" });
    expect(channels.state.pairingSnapshot).toBe(pendingPairing);

    update({ phase: "connected" });
    setScopes(["operator.read"]);
    expect(channels.state.pairingSnapshot).toBeNull();

    channels.state.pairingSnapshot = pendingPairing;
    update({ client: createTestGatewayClient(vi.fn()) });
    expect(channels.state.pairingSnapshot).toBeNull();
  });

  it("ignores a pairing mutation result from an earlier authorization epoch", async () => {
    const approval = createDeferred<typeof approved>();
    const request = vi.fn(async (method: string) => {
      if (method === "channels.pairing.approve") {
        return approval.promise;
      }
      return emptyPairing;
    });
    const { channels, setScopes } = createHarness(request, ["operator.pairing"]);
    channels.state.pairingSnapshot = pendingPairing;

    const pendingApproval = channels.approvePairing(approvalParams);
    await vi.waitFor(() => expect(channels.state.pairingBusy?.requestId).toBe("request-1"));
    setScopes(["operator.pairing", "operator.read"]);
    channels.state.pairingSnapshot = pendingPairing;

    approval.resolve(approved);

    await expect(pendingApproval).resolves.toBeNull();
    expect(channels.state.pairingSnapshot).toBe(pendingPairing);
    expect(request.mock.calls.filter(([method]) => method === "channels.pairing.list")).toEqual([]);
  });
});

describe("channel refresh sequencing", () => {
  it.each([
    { probe: true, configured: undefined, server: 8_000, transport: 30_000 },
    { probe: true, configured: 750, server: 750, transport: 5_750 },
    { probe: true, configured: 20_000, server: 20_000, transport: 25_000 },
    { probe: false, configured: undefined, server: 8_000, transport: 30_000 },
    { probe: false, configured: 750, server: 8_000, transport: 30_000 },
    { probe: false, configured: 60_000, server: 8_000, transport: 30_000 },
  ])(
    "publishes status within its own request budget (probe=$probe, configured=$configured)",
    async ({ probe, configured, server, transport }) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      onTestFinished(
        bindUiTimeouts((key) => (key === "ui.channels.probe" ? configured : undefined)),
      );
      const wire = new GatewayPendingRequests({
        createRequestId: () => "probe",
        requestTimeoutMs: 30_000,
      });
      const send = vi.fn();
      const channels = createStaticChannelCapability((method, params, options) =>
        wire.request({ send }, method, params, options),
      );
      const first = channels.refresh(probe);
      const { id, method, params } = JSON.parse(send.mock.calls[0]![0]);
      await vi.advanceTimersByTimeAsync(Math.max(server, 1000) + 25);
      const snapshot = createChannelsSnapshot("unhealthy");
      wire.handleResponse({ type: "res", id, ok: true, payload: snapshot });
      await first;
      expect(channels.state.channelsError).toBeNull();
      expect(channels.state.channelsSnapshot).toEqual(snapshot);

      expect({ method, params }).toEqual({
        method: "channels.status",
        params: { probe, timeoutMs: server },
      });

      const stalled = channels.refresh(probe);
      await vi.advanceTimersByTimeAsync(transport - 1);
      expect(wire.hasPending).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await stalled;
      expect(wire.hasPending).toBe(false);
      expect(channels.state.channelsError).toMatch(/timed out/);
    },
  );

  it.each(["pending", "settling"] as const)(
    "coalesces config changes ahead of a probe while the status read is %s",
    async (probeTiming) => {
      const pending = createDeferred<ChannelsStatusSnapshot>();
      const slowProbe = createDeferred<ChannelsStatusSnapshot>();
      const configured = createChannelsSnapshot("configured");
      const request = vi
        .fn()
        .mockImplementation((_method: string, params: { probe: boolean }) =>
          params.probe ? slowProbe.promise : Promise.resolve(configured),
        )
        .mockReturnValueOnce(pending.promise);
      const { channels, emitEvent } = createHarness(request, undefined, { request });
      const refresh = channels.refresh();
      const initialRead = channels.state.channelsRead!;

      emitEvent("config.changed");
      channels.invalidateStatus();
      emitEvent("config.changed");
      expect(request).toHaveBeenCalledOnce();
      const probe =
        probeTiming === "pending"
          ? channels.refresh(true)
          : pending.promise.then(() => channels.refresh(true));
      expect(channels.state.channelsRead).toBe(initialRead);
      try {
        pending.resolve(createChannelsSnapshot("before save"));
        await pending.promise;
        expect(channels.state.channelsSnapshot).toBeNull();
        await refresh;

        expect(channels.state.channelsSnapshot).toBe(configured);
        expect(channels.state.channelsLoading).toBe(false);
        expect(channels.state.channelsRead).not.toBe(initialRead);
        await expect(initialRead.completion).resolves.toBeNull();
        await expect(channels.state.channelsRead!.completion).resolves.toBeNull();
        expect(request).toHaveBeenCalledTimes(2);
        expect(request).toHaveBeenLastCalledWith("channels.status", {
          probe: false,
          timeoutMs: 8000,
        });
      } finally {
        slowProbe.resolve(createChannelsSnapshot("probe"));
        await probe;
      }
    },
  );

  it.each(["reconnect", "read access", "dispose"] as const)(
    "retires a pending config refresh after %s changes",
    async (transition) => {
      const pending = createDeferred<ChannelsStatusSnapshot>();
      const request = vi.fn().mockReturnValue(pending.promise);
      const { channels, update, setScopes, emitEvent } = createHarness(request, ["operator.read"]);
      const refresh = channels.refresh();
      const receipt = channels.state.channelsRead!;
      emitEvent("config.changed");

      if (transition === "reconnect") {
        update({ phase: "reconnecting" });
        update({ phase: "connected" });
      } else if (transition === "read access") {
        setScopes(["operator.pairing"]);
      } else {
        channels.dispose();
        emitEvent("config.changed");
      }
      await expect(receipt.completion).resolves.toBeNull();
      expect(channels.state.channelsRead).toBeNull();
      if (transition !== "dispose") {
        expect(channels.state.channelsLoading).toBe(false);
      }
      expect(channels.state.channelsSnapshot).toBeNull();
      pending.resolve(createChannelsSnapshot("retired"));
      await refresh;

      expect(request).toHaveBeenCalledOnce();
      expect(channels.state.channelsSnapshot).toBeNull();
    },
  );

  it.each(["offline", "missing scope: operator.read"])(
    "only publishes permission errors from an invalidated status read: %s",
    async (message) => {
      const cached = createChannelsSnapshot("cached");
      const pending = createDeferred<ChannelsStatusSnapshot>();
      const latest = createDeferred<ChannelsStatusSnapshot>();
      const request = vi
        .fn()
        .mockResolvedValueOnce(cached)
        .mockReturnValueOnce(pending.promise)
        .mockReturnValueOnce(latest.promise);
      const { channels, emitEvent } = createHarness(request);
      await channels.refresh();
      const refresh = channels.refresh();
      const receipt = channels.state.channelsRead!;
      channels.invalidateStatus();
      emitEvent("config.changed");
      pending.reject(
        message === "offline"
          ? new Error(message)
          : new GatewayProtocolRequestError({
              code: "FORBIDDEN",
              message,
              details: {
                code: "MISSING_SCOPE",
                missingScope: "operator.read",
                requiredScopes: ["operator.read"],
              },
            }),
      );
      const error = await receipt.completion;
      expect(channels.state.channelsRead).not.toBe(receipt);
      expect(channels.state.channelsError).toBe(error);
      if (message === "offline") {
        expect(error).toBeNull();
        expect(channels.state.channelsSnapshot).toBe(cached);
      } else {
        expect(error).toContain("read access to channel status");
        expect(channels.state.channelsSnapshot).toBeNull();
      }
      latest.reject(new Error("latest failure"));
      await refresh;
      expect(channels.state.channelsError).toBe("latest failure");
      await expect(channels.state.channelsRead!.completion).resolves.toBe("latest failure");
    },
  );

  it("shows the read-access denial without asking the Gateway for channel status", async () => {
    const request = vi.fn(async (_method: string) => createChannelsSnapshot("refused"));
    const { channels } = createHarness(request, ["operator.sessions.read", "operator.pairing"]);

    await channels.refresh();

    expect(request.mock.calls.some(([method]) => method === "channels.status")).toBe(false);
    expect(channels.state.channelsSnapshot).toBeNull();
    expect(channels.state.channelsError).toBe(
      "This connection doesn’t have read access to channel status. Ask the person who manages your access to grant it.",
    );
  });

  it("clears a failed request generation on reconnect so status can recover", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("status unavailable"))
      .mockResolvedValueOnce(createChannelsSnapshot("recovered"));
    const { channels, update } = createHarness(request);

    await channels.refresh();
    expect(channels.state.channelsError).toBe("status unavailable");
    await expect(channels.state.channelsRead!.completion).resolves.toBe("status unavailable");

    update({ phase: "reconnecting" });
    update({ phase: "connected" });

    expect(channels.state.channelsError).toBeNull();
    await channels.refresh();
    expect(channels.state.channelsSnapshot?.channelLabels.test).toBe("recovered");
    await expect(channels.state.channelsRead!.completion).resolves.toBeNull();
  });

  it("refreshes accepted config without waiting for a stale slow probe", async () => {
    const slowProbe = createDeferred<ChannelsStatusSnapshot | null>();
    const fastRuntime = createDeferred<ChannelsStatusSnapshot | null>();
    const request = vi.fn(async (_method: string, params?: unknown) =>
      (params as { probe?: boolean } | undefined)?.probe ? slowProbe.promise : fastRuntime.promise,
    );
    const { channels, emitEvent } = createHarness(request);
    const runtimeLoaded = createDeferred();
    const fresh = createChannelsSnapshot("fresh");
    channels.subscribe((state) => {
      if (state.channelsSnapshot === fresh && !state.channelsLoading) {
        runtimeLoaded.resolve();
      }
    });

    const probeLoad = channels.refresh(true);
    const probeReceipt = channels.state.channelsRead!;
    await channels.refresh(true);
    expect(channels.state.channelsRead).toBe(probeReceipt);
    emitEvent("config.changed");
    expect(request).toHaveBeenCalledTimes(2);
    const runtimeReceipt = channels.state.channelsRead!;
    expect(runtimeReceipt).not.toBe(probeReceipt);
    await expect(probeReceipt.completion).resolves.toBeNull();

    fastRuntime.resolve(fresh);
    await runtimeLoaded.promise;
    await expect(runtimeReceipt.completion).resolves.toBeNull();
    slowProbe.resolve(createChannelsSnapshot("stale"));
    await probeLoad;

    expect(channels.state.channelsSnapshot?.channelLabels.test).toBe("fresh");
    expect(channels.state.channelsLoading).toBe(false);
  });
});
