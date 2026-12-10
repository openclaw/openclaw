import { webcrypto } from "node:crypto";
import type {
  AnyAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
  PluginServiceSessionWorkV1,
} from "openclaw/plugin-sdk/plugin-entry";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserAutofillExtension } from "./autofill-browser.js";
import type { AutofillRequest } from "./autofill-contract.js";
import { decodeConnectionPath } from "./autofill-input.js";
import { autofillClock } from "./autofill-poll.js";
import { registerAutofill } from "./autofill-registration.js";
import { AutofillError, AutofillRelayClient } from "./autofill-relay.js";
import { AutofillService } from "./autofill-service.js";
import { MemoryKeyedStore } from "./memory-store.test-support.js";

type Handler = Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1];
type Options = Parameters<Handler>[0];

const target = { agentId: "main", sessionKey: "agent:main:chat", sessionId: "incarnation" };
const integrationKey =
  "ops_" +
  Buffer.from(
    JSON.stringify({
      ver: 1,
      typ: "oauth_integration_key",
      key: "ab".repeat(32),
      path: "//api.1password.com/oauth-clients/client/accounts/account/users/user",
    }),
  ).toString("base64url");
const input = {
  version: 2 as const,
  goal: "Sign in",
  entries: [
    { type: "login" as const, parameters: { website: "https://example.com" }, reason: "Order" },
  ],
};
const accessRequest = {
  ...input,
  id: "request",
  path: "accounts/account/credential-broker-access-requests/request",
  identity: "identity",
  state: "pending",
  createdAt: "2026-12-09T00:00:00Z",
  entries: [{ ...input.entries[0]!, id: "entry" }],
};
const pending = {
  success: true as const,
  result: { path: "status", state: "pending", resolved: [] },
};
const approved = {
  success: true as const,
  result: {
    path: "status",
    state: "resolved",
    resolved: [{ entryId: "entry", reference: "synthetic-private-reference" }],
  },
};

let now = 0;
beforeEach(() => {
  now = 1_000_000;
  vi.spyOn(autofillClock, "now").mockImplementation(() => now);
  vi.spyOn(autofillClock, "sleep").mockImplementation(async (ms) => {
    now += ms;
  });
  vi.spyOn(BrowserAutofillExtension.prototype, "start").mockResolvedValue();
  vi.spyOn(BrowserAutofillExtension.prototype, "close").mockResolvedValue();
  vi.spyOn(BrowserAutofillExtension.prototype, "createAccessRequest").mockResolvedValue({
    success: true,
    result: { accessRequest, appLink: "onepassword://synthetic-private-link" },
  });
});
afterEach(() => vi.restoreAllMocks());

/** Durable Gateway state: plugin rows and host admissions outlive a restart, memory does not. */
function gatewayState() {
  const stores = new Map<string, MemoryKeyedStore<unknown>>();
  const admissions = new Map<string, Parameters<PluginServiceSessionWorkV1["admit"]>[0]>();
  const unexpected = () => {
    throw new Error("This fixture must not use this store method.");
  };
  const host = {
    recoverable: true,
    revoked: false,
    sessionId: target.sessionId,
    retryAfterMs: undefined as number | undefined,
    runs: 0,
  };
  return {
    admissions,
    host,
    store<T>(namespace: string): PluginStateKeyedStore<T, 2> {
      let store = stores.get(namespace);
      if (!store) {
        store = new MemoryKeyedStore<unknown>(() => now);
        stores.set(namespace, store);
      }
      return Object.assign(store, {
        observe: unexpected,
        compareAndApply: unexpected,
        deleteIfEqual: unexpected,
        entriesInKeyRange: unexpected,
        moveEntriesFrom: unexpected,
        count: unexpected,
      }) as unknown as PluginStateKeyedStore<T, 2>;
    },
    /** One service lifetime's host capability, bound to that service's signal. */
    sessionWork(signal: AbortSignal): PluginServiceSessionWorkV1 {
      return {
        version: 1,
        withCurrent: unexpected,
        async admit(request) {
          admissions.set(request.id, request);
          return { recoverable: host.recoverable, target };
        },
        async run(id, work) {
          host.runs += 1;
          if (!admissions.has(id) || host.revoked) {
            return { status: "unavailable", reason: "no longer authorized" };
          }
          if (host.retryAfterMs !== undefined) {
            return { status: "unavailable", reason: "refreshing", retryAfterMs: host.retryAfterMs };
          }
          const borrow = new AbortController();
          const current = Object.freeze({
            target: Object.freeze({ ...target, sessionId: host.sessionId }),
            signal: AbortSignal.any([signal, borrow.signal]),
            assertCurrent: () => AbortSignal.any([signal, borrow.signal]).throwIfAborted(),
          });
          try {
            return { status: "completed", value: await work(current) };
          } finally {
            borrow.abort();
          }
        },
      };
    },
  };
}
type GatewayState = ReturnType<typeof gatewayState>;

async function seedConnection(state: GatewayState) {
  const identity = decodeConnectionPath(integrationKey);
  await state.store("autofill-connections").register(identity.path, {
    ...identity,
    accessToken: "synthetic-access",
    refreshToken: "synthetic-refresh",
    integrationKey,
    expiresAt: now + 3_600_000,
  });
}

/** One Gateway process: a fresh plugin registration over the shared durable state. */
function fixture(state: GatewayState = gatewayState()) {
  const methods = new Map<string, Handler>();
  const policies = new Map<string, unknown>();
  const services: Parameters<OpenClawPluginApi["registerService"]>[0][] = [];
  let toolFactory: ((context: OpenClawPluginToolContext<2>) => AnyAgentTool) | undefined;
  const config = { agenticAutofill: { enabled: true } };
  const base = createTestPluginApi();
  const eventTarget = Object.freeze({});
  const system = {
    ...base.runtime.system,
    captureSessionEventTarget: vi.fn(async () => eventTarget),
    enqueueSessionEvent: vi.fn(() => ({
      id: "event",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true as const }),
      settled: new Promise<never>(() => {}),
    })),
  } as unknown as typeof base.runtime.system;
  const api = createTestPluginApi({
    pluginConfig: config,
    runtime: {
      ...base.runtime,
      system,
      state: {
        ...base.runtime.state,
        openKeyedStoreV2: <T>({ namespace }: { namespace: string }) => state.store<T>(namespace),
      },
    },
    session: {
      ...base.session,
      controls: { ...base.session.controls, registerControlUiDescriptor: vi.fn() },
    },
    registerTool: vi.fn((tool) => {
      if (typeof tool === "object" && "contextVersion" in tool && tool.contextVersion === 2) {
        toolFactory = (context) => tool.create(context) as AnyAgentTool;
      }
    }),
    inlineView: vi.fn(),
    registerService: (service: (typeof services)[number]) => services.push(service),
    registerGatewayMethod(name: string, handler: Handler, policy: unknown) {
      methods.set(name, handler);
      policies.set(name, policy);
    },
  });
  registerAutofill(api, () => config);
  const handler = methods.get("onepassword.autofill.approval")!;
  const connectView = methods.get("onepassword.autofill.connectView")!;
  const assertCurrent = vi.fn();
  const options: Pick<
    Options,
    "params" | "client" | "hasCurrentClientAuthority" | "sessionAccessAuthority"
  > = {
    params: { requestId: "request", sessionKey: target.sessionKey },
    client: {
      internal: { authenticatedControlUi: true },
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        client: { id: "openclaw-control-ui", version: "test", platform: "test", mode: "webchat" },
        scopes: ["operator.admin"],
      },
    },
    hasCurrentClientAuthority: () => true,
    sessionAccessAuthority: {
      sandboxRequired: false,
      release() {},
      retainSession: () => {
        throw new Error("Checkers must not retain the viewer's session grant.");
      },
      target,
      assertCurrent,
      retain: () => {
        throw new Error("Checkers must not retain the viewer's session grant.");
      },
    },
  };
  /** Start the V3 service; `drain` runs scheduled checker jobs as their deadlines arrive. */
  const start = async () => {
    const lifetime = new AbortController();
    const queue: Array<{ id: string; run: () => void | Promise<unknown> }> = [];
    const scheduler = {
      version: 1 as const,
      signal: lifetime.signal,
      now: () => now,
      schedule: vi.fn(
        (job: { id: string; everyMs?: number; run: () => void | Promise<unknown> }) => {
          if (job.everyMs === undefined) {
            queue.push(job);
          }
          return { cancel() {}, stop: async () => {} };
        },
      ),
      scope: vi.fn(),
      beginClose() {},
      stop: async () => {},
    };
    const context = {
      scheduler,
      sessionWork: state.sessionWork(lifetime.signal),
      config: {},
      stateDir: "/tmp/onepassword-autofill-test",
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    };
    const service = services[0];
    if (service?.apiVersion !== 3) {
      throw new Error("expected the Agentic Autofill V3 service");
    }
    await service.start(context);
    return {
      queue,
      async drain() {
        for (let jobs = 0; queue.length > 0 && !lifetime.signal.aborted; jobs++) {
          if (jobs > 50) {
            throw new Error("checker jobs did not settle");
          }
          await queue.shift()!.run();
        }
      },
      /** A Gateway stop: memory and pending jobs are lost; durable rows remain. */
      async stop() {
        lifetime.abort(new Error("Gateway stopped"));
        await service.stop?.(context);
      },
      abort: () => lifetime.abort(new Error("Gateway stopped")),
    };
  };
  const tool = () => {
    if (!toolFactory) {
      throw new Error("expected the autofill tool");
    }
    return toolFactory({ senderIsOwner: true, ...target, assertInvocationCurrent() {} });
  };
  return {
    api,
    handler,
    connectView,
    start,
    tool,
    options: options as Options,
    policies,
    system,
    eventTarget,
  };
}

const requestRecord = (state: GatewayState) =>
  state.store<AutofillRequest>("autofill-requests").lookup("request");

/** Request logins in a live tool call, then click Open 1Password on the card. */
async function requestAndOpen(f: ReturnType<typeof fixture>) {
  await f.tool().execute("call", { action: "request_logins", requests: input });
  f.options.params = { requestId: "request", action: "opened", sessionKey: target.sessionKey };
  return f.handler(f.options);
}

it("exposes the autofill tool by default once the feature is enabled", () => {
  expect(vi.mocked(fixture().api.registerTool).mock.calls[0]![1]).not.toHaveProperty("optional");
});

it("requires current real Control UI admin and admitted session access before hydrating", async () => {
  const f = fixture();
  const hydrate = vi.spyOn(AutofillService.prototype, "approval").mockResolvedValue({
    goal: "Sign in",
    entries: [],
    state: "pending",
    appLink: "onepassword://synthetic-private",
    expiresAt: 600_000,
  });
  expect(f.policies.get("onepassword.autofill.approval")).toEqual({
    scope: "operator.write",
    sessionAccess: { mode: "write", requiredTool: "onepassword_autofill" },
  });
  await f.handler(f.options);
  expect(hydrate).toHaveBeenCalledWith(
    "request",
    JSON.stringify(["agent:main:chat", "incarnation"]),
    expect.anything(),
  );
  for (const change of [
    () => {
      f.options.client!.connect.scopes = ["operator.read"];
    },
    () => {
      f.options.client!.internal!.syntheticClient = true;
    },
    () => {
      f.options.client!.internal!.authenticatedControlUi = undefined;
    },
    () => {
      f.options.hasCurrentClientAuthority = () => false;
    },
    () => {
      f.options.sessionAccessAuthority = undefined;
    },
  ]) {
    const next = fixture();
    Object.assign(f.options, next.options);
    change();
    expect(await f.handler(f.options)).toEqual({ state: "error", code: "gatewayOwnerRequired" });
  }
  expect(hydrate).toHaveBeenCalledTimes(1);
});

it("rechecks the viewer after awaited hydration before returning the private URL", async () => {
  const f = fixture();
  vi.spyOn(AutofillService.prototype, "approval").mockImplementationOnce(async () => {
    f.options.hasCurrentClientAuthority = () => false;
    return {
      goal: "Sign in",
      entries: [],
      state: "pending",
      appLink: "onepassword://synthetic-private",
      expiresAt: 600_000,
    };
  });
  const result = await f.handler(f.options);
  expect(result).toEqual({ state: "error", code: "gatewayOwnerRequired" });
  expect(JSON.stringify(result)).not.toContain("onepassword://");
});

it("resumes a pending approval after a Gateway restart and wakes the session once approved", async () => {
  const state = gatewayState();
  await seedConnection(state);
  const status = vi.spyOn(BrowserAutofillExtension.prototype, "getAccessRequestStatus");
  const first = fixture(state);
  const before = await first.start();
  expect(await requestAndOpen(first)).toMatchObject({ state: "pending", openedAt: now });
  // Admission happens inside the tool call, before 1Password sees the request.
  const [admitted] = [...state.admissions.values()];
  expect(admitted).toEqual({
    id: expect.stringMatching(/^approval:/),
    agentId: "main",
    sessionKey: "agent:main:chat",
    toolName: "onepassword_autofill",
  });
  expect((await requestRecord(state))?.work).toEqual({ id: admitted!.id, recoverable: true });
  // The first check is still pending when the Gateway stops mid-window.
  status.mockImplementationOnce(async () => {
    before.abort();
    return pending;
  });
  await before.drain();
  await before.stop();
  expect((await requestRecord(state))?.checking).toBe(true);
  // The user approves while the Gateway is down; the restarted service resumes the check.
  status.mockResolvedValue(approved);
  const second = fixture(state);
  await (await second.start()).drain();
  expect(status).toHaveBeenCalledTimes(2);
  expect(first.system.enqueueSessionEvent).not.toHaveBeenCalled();
  expect(second.system.enqueueSessionEvent).toHaveBeenCalledTimes(1);
  const [text, event] = vi.mocked(second.system.enqueueSessionEvent).mock.calls[0]!;
  expect(text).toBe(
    "1Password approved sign-in for example.com. Continue: open the sign-in page and fill it.",
  );
  expect(event).toMatchObject({
    agentId: "main",
    sessionKey: "agent:main:chat",
    idempotencyKey: "onepassword-approval:request",
    expectedTarget: second.eventTarget,
  });
  const settled = await requestRecord(state);
  expect(settled).toMatchObject({ status: { state: "resolved" } });
  expect(settled?.checking).toBeUndefined();
  // The private link stayed in the first process's memory; it never reached durable state.
  expect(JSON.stringify(settled)).not.toContain("onepassword://");
});

it("ends a resumed check quietly when policy was revoked, the session changed or authority stays unavailable", async () => {
  for (const change of [
    (host: GatewayState["host"]) => {
      host.revoked = true;
    },
    (host: GatewayState["host"]) => {
      host.sessionId = "replacement";
    },
    (host: GatewayState["host"]) => {
      host.retryAfterMs = 5000;
    },
  ]) {
    const state = gatewayState();
    await seedConnection(state);
    const status = vi
      .spyOn(BrowserAutofillExtension.prototype, "getAccessRequestStatus")
      .mockResolvedValue(approved);
    const first = fixture(state);
    const before = await first.start();
    await requestAndOpen(first);
    await before.stop();
    change(state.host);
    const runs = state.host.runs;
    const second = fixture(state);
    await (await second.start()).drain();
    expect(status).not.toHaveBeenCalled();
    expect(second.system.enqueueSessionEvent).not.toHaveBeenCalled();
    // Temporary unavailability retries within a bound, never indefinitely.
    expect(state.host.runs - runs).toBe(state.host.retryAfterMs === undefined ? 1 : 13);
    expect(await requestRecord(state)).toMatchObject({ pollingEnded: true });
    expect((await requestRecord(state))?.checking).toBeUndefined();
    status.mockRestore();
  }
});

it("checks once more and ends cleanly when a restart outlasts the approval window", async () => {
  const state = gatewayState();
  await seedConnection(state);
  const status = vi
    .spyOn(BrowserAutofillExtension.prototype, "getAccessRequestStatus")
    .mockResolvedValue(pending);
  const first = fixture(state);
  const before = await first.start();
  await requestAndOpen(first);
  await before.stop();
  now += 600_000;
  const second = fixture(state);
  await (await second.start()).drain();
  expect(status).toHaveBeenCalledTimes(1);
  expect(second.system.enqueueSessionEvent).not.toHaveBeenCalled();
  expect(await requestRecord(state)).toMatchObject({
    status: { state: "pending" },
    pollingEnded: true,
  });
  expect((await requestRecord(state))?.checking).toBeUndefined();
  second.options.params = { requestId: "request", sessionKey: target.sessionKey };
  expect(await second.handler(second.options)).toMatchObject({ state: "expired" });
});

it("keeps a non-recoverable source's request but starts no background checker", async () => {
  const state = gatewayState();
  state.host.recoverable = false;
  await seedConnection(state);
  const status = vi.spyOn(BrowserAutofillExtension.prototype, "getAccessRequestStatus");
  const f = fixture(state);
  const service = await f.start();
  expect(await requestAndOpen(f)).toMatchObject({ state: "pending" });
  expect(service.queue).toEqual([]);
  expect(status).not.toHaveBeenCalled();
  expect(await requestRecord(state)).toMatchObject({ work: { recoverable: false } });
  expect((await requestRecord(state))?.checking).toBeUndefined();
});

async function relaySession(sessionId: string) {
  return {
    sessionId,
    connectUrl: `https://connect.openclaw.ai/1password/start/${sessionId}`,
    confirmationCode: "ABCD-1234",
    pickupToken: "p".repeat(43),
    expiresAt: new Date(now + 600_000).toISOString(),
    privateKey: (
      await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
        "deriveBits",
      ])
    ).privateKey,
  };
}

/** Start consent in a live tool call, then click the card's connect link. */
async function connectAndOpen(f: ReturnType<typeof fixture>, sessionId: string) {
  await f.tool().execute("call", { action: "connect" });
  f.options.params = { sessionId, action: "opened", sessionKey: target.sessionKey };
  return f.connectView(f.options);
}

it("runs one connect checker from the card click and resumes the chat when consent finishes", async () => {
  const state = gatewayState();
  const sessionId = "s".repeat(22);
  vi.spyOn(AutofillRelayClient.prototype, "create").mockImplementation(() =>
    relaySession(sessionId),
  );
  const pickup = vi
    .spyOn(AutofillService.prototype, "pickup")
    .mockResolvedValueOnce({ state: "pending" })
    // One relay blip must not end the check or wake the chat with a failure.
    .mockRejectedValueOnce(new AutofillError("networkError"))
    .mockResolvedValueOnce({ state: "connected" });
  const f = fixture(state);
  const service = await f.start();
  expect(await connectAndOpen(f, sessionId)).toMatchObject({ confirmationCode: "ABCD-1234" });
  expect([...state.admissions.keys()]).toEqual([expect.stringMatching(/^connect:/)]);
  // A second click while the checker runs never starts another relay poller.
  await f.connectView(f.options);
  expect(service.queue).toHaveLength(1);
  await service.drain();
  expect(pickup).toHaveBeenCalledTimes(3);
  const [text, options] = vi.mocked(f.system.enqueueSessionEvent).mock.calls[0]!;
  expect(text).toBe("1Password connected. Continue with the logins this task needs.");
  expect(options).toMatchObject({ idempotencyKey: `onepassword-connect:${sessionId}` });
  expect(await state.store("autofill-connect-checks").entries()).toEqual([]);
  f.options.client!.internal!.authenticatedControlUi = undefined;
  expect(await f.connectView(f.options)).toEqual({ state: "error", code: "gatewayOwnerRequired" });
});

it("ends a pending connect after a restart and tells the chat to connect again", async () => {
  const state = gatewayState();
  const sessionId = "r".repeat(22);
  vi.spyOn(AutofillRelayClient.prototype, "create").mockImplementation(() =>
    relaySession(sessionId),
  );
  const pickup = vi.spyOn(AutofillRelayClient.prototype, "pickup");
  const first = fixture(state);
  const before = await first.start();
  await connectAndOpen(first, sessionId);
  await before.stop();
  // The consent's private key and pickup token stay in memory; nothing durable can resume it.
  const rows = JSON.stringify(await state.store("autofill-connect-checks").entries());
  expect(rows).not.toContain("p".repeat(43));
  expect(rows).not.toContain("privateKey");
  const second = fixture(state);
  await (await second.start()).drain();
  expect(pickup).not.toHaveBeenCalled();
  expect(second.system.enqueueSessionEvent).toHaveBeenCalledTimes(1);
  const [text, event] = vi.mocked(second.system.enqueueSessionEvent).mock.calls[0]!;
  expect(text).toBe(
    "1Password didn't connect: OpenClaw restarted before it finished. Connect again only if the user asks.",
  );
  expect(event).toMatchObject({ idempotencyKey: `onepassword-connect:${sessionId}` });
  second.options.params = { sessionId, sessionKey: target.sessionKey };
  expect(await second.connectView(second.options)).toEqual({
    state: "failed",
    code: "connectInterrupted",
  });
  expect(await state.store("autofill-connect-checks").entries()).toEqual([]);
});

it("retains a settled connect outcome until its notice is published, across a restart", async () => {
  const state = gatewayState();
  const sessionId = "c".repeat(22);
  vi.spyOn(AutofillRelayClient.prototype, "create").mockImplementation(() =>
    relaySession(sessionId),
  );
  vi.spyOn(AutofillService.prototype, "pickup").mockResolvedValue({ state: "connected" });
  const first = fixture(state);
  const before = await first.start();
  await connectAndOpen(first, sessionId);
  // Consent finishes, but the wake cannot be captured; the checker defers it.
  vi.mocked(first.system.captureSessionEventTarget).mockRejectedValueOnce(new Error("busy"));
  await before.queue.shift()!.run();
  expect(before.queue).toHaveLength(1);
  await before.stop();
  const second = fixture(state);
  await (await second.start()).drain();
  expect(vi.mocked(second.system.enqueueSessionEvent).mock.calls.map((call) => call[0])).toEqual([
    "1Password connected. Continue with the logins this task needs.",
  ]);
  second.options.params = { sessionId, sessionKey: target.sessionKey };
  expect(await second.connectView(second.options)).toEqual({ state: "connected" });
});
