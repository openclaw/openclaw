import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { resolveGatewayClientBootstrap } from "../gateway/client-bootstrap.js";
import { OpenClawChannelBridge } from "./channel-bridge.js";
import type { QueueEvent, SessionMessagePayload } from "./channel-shared.js";

const startup = vi.hoisted(() => ({
  options: null as Record<string, unknown> | null,
  request: vi.fn(async (_method: string, _params: unknown) => ({ ok: true })),
}));
// mock-isolation: Startup owns endpoint facts and hello delivery without real Gateway IO.
vi.mock("../gateway/client-bootstrap.js", () => ({
  resolveGatewayClientBootstrap: vi.fn<typeof resolveGatewayClientBootstrap>(async () => ({
    url: "wss://127.0.0.1:18789",
    urlSource: "local loopback",
    connectionDetails: {
      url: "wss://127.0.0.1:18789",
      urlSource: "local loopback",
      message: "Gateway target: wss://127.0.0.1:18789",
    },
    tlsFingerprint: "sha256:local",
    auth: { token: undefined, password: undefined },
  })),
}));
// mock-isolation: Capture startup callbacks without opening a real Gateway connection.
vi.mock("../gateway/client.js", () => ({
  GatewayClient: class {
    constructor(options: Record<string, unknown>) {
      startup.options = options;
    }
    start(): void {}
    request = startup.request;
    async stopAndWait(): Promise<void> {}
  },
}));
// mock-isolation: Startup ordering uses explicit hello delivery, not real event-loop timing.
vi.mock("../../packages/gateway-client/src/readiness.js", () => ({
  startGatewayClientWhenEventLoopReady: vi.fn(async (client: { start: () => void }) => {
    client.start();
    return { ready: true, aborted: false, elapsedMs: 0, maxDriftMs: 0, checks: 1 };
  }),
}));
// mock-isolation: The bridge fixture needs scope constants without loading plugin policy state.
vi.mock("../gateway/method-scopes.js", () => ({
  APPROVALS_SCOPE: "operator.approvals",
  READ_SCOPE: "operator.read",
  WRITE_SCOPE: "operator.write",
}));

const ONE_MINUTE_MS = 60 * 1_000;
const ONE_HOUR_MS = 60 * ONE_MINUTE_MS;
const SWEEP_INTERVAL_MS = 5 * ONE_MINUTE_MS;
const APPROVAL_DEFAULT_TTL_MS = 30 * ONE_MINUTE_MS;

type BridgeInternals = Pick<
  OpenClawChannelBridge,
  | "handleClaudePermissionRequest"
  | "listPendingApprovals"
  | "respondToApproval"
  | "close"
  | "start"
  | "waitUntilReady"
  | "listConversations"
> & {
  queue: QueueEvent[];
  pendingClaudePermissions: Map<string, unknown>;
  pendingApprovals: Map<string, unknown>;
  pendingSweepInterval: NodeJS.Timeout | null;
  handleGatewayEvent: (event: GatewayEvent) => Promise<void>;
  dispatchGatewayEvent: (event: GatewayEvent) => Promise<void>;
  handleSessionMessageEvent: (payload: SessionMessagePayload) => Promise<void>;
  server: { server: { notification: (n: unknown) => Promise<void> } } | null;
};
type GatewayEvent = { event: string; payload?: Record<string, unknown> };

beforeEach(() => {
  startup.options = null;
  startup.request.mockClear();
});

const bridges: BridgeInternals[] = [];
let subject: BridgeInternals;
const permissionRequest = {
  requestId: "abcde",
  toolName: "Bash",
  description: "run npm test",
  inputPreview: "{}",
};

function makeBridge(verbose = false): BridgeInternals {
  const bridge = new OpenClawChannelBridge(
    {},
    { claudeChannelMode: "off", verbose },
  ) as unknown as BridgeInternals;
  bridges.push(bridge);
  return bridge;
}

function permissionReply(senderIsOwner = true, role = "user") {
  return {
    sessionKey: "agent:main:telegram:group:-100123",
    senderIsOwner,
    message: { role, content: [{ type: "text", text: "yes abcde" }] },
  };
}

function expectDrained(bridge: BridgeInternals) {
  expect(bridge.pendingClaudePermissions.size).toBe(0);
  expect(bridge.pendingApprovals.size).toBe(0);
  expect(bridge.pendingSweepInterval).toBeNull();
}

function requestApproval(bridge: BridgeInternals, payload: Record<string, unknown>, kind = "exec") {
  return bridge.handleGatewayEvent({ event: `${kind}.approval.requested`, payload });
}

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

test.each([
  { kind: "exec", decision: "allow-once" },
  { kind: "plugin", decision: "deny" },
] as const)(
  "waits for subscription before resolving $kind approvals",
  async ({ kind, decision }) => {
    const bridge = makeBridge();
    const result = bridge
      .respondToApproval({ kind, id: "pending-approval", decision })
      .catch((error: unknown) => error);
    const onStarted = vi.fn();
    const started = bridge.start().then(onStarted);
    await vi.waitFor(() => expect(startup.options).not.toBeNull());
    expect(onStarted).not.toHaveBeenCalled();
    expect(startup.options).toMatchObject({ tlsFingerprint: "sha256:local" });
    expect(startup.options?.notifyOnStartupRetry).not.toBe(true);
    expect(startup.request).not.toHaveBeenCalled();
    const onHelloOk = startup.options?.onHelloOk;
    if (typeof onHelloOk !== "function") {
      throw new Error("Expected Gateway hello callback");
    }
    onHelloOk();
    await started;
    expect(await result).toEqual({ ok: true });
    expect(startup.request.mock.calls).toEqual([
      ["sessions.subscribe", { includeMessageBodies: true }],
      [`${kind}.approval.resolve`, { id: "pending-approval", decision }],
    ]);
  },
);

test.each(["authentication", "shutdown"] as const)(
  "does not send an approval when readiness ends with %s",
  async (outcome) => {
    const bridge = makeBridge();
    const result = bridge
      .respondToApproval({ kind: "exec", id: "pending-approval", decision: "allow-once" })
      .catch((error: unknown) => error);
    const started = bridge.start().catch((error: unknown) => error);
    await vi.waitFor(() => expect(startup.options).not.toBeNull());
    if (outcome === "authentication") {
      const onConnectError = startup.options?.onConnectError;
      if (typeof onConnectError !== "function") {
        throw new Error("Expected Gateway connection-error callback");
      }
      onConnectError(new Error("unauthorized: invalid token"));
    } else {
      await bridge.close();
    }
    await started;
    expect(await result).toEqual(
      new Error(
        outcome === "authentication"
          ? "unauthorized: invalid token"
          : "Gateway client is not ready",
      ),
    );
    expect(startup.request).not.toHaveBeenCalled();
  },
);

test("fails a tool call loudly when the Gateway accepts the connection but never answers", async () => {
  vi.useFakeTimers();
  vi.stubEnv("OPENCLAW_CONNECT_CHALLENGE_TIMEOUT_MS", "45000");
  const bridge = makeBridge();
  const started = bridge.start();
  await vi.waitFor(() => expect(startup.options).not.toBeNull());

  const call = bridge.listConversations({ limit: 1 });
  const rejected = expect(call).rejects.toThrow(
    /did not complete its handshake.*within 240s.*never answered/,
  );
  await vi.advanceTimersByTimeAsync(240_000);
  await rejected;

  const onHelloOk = startup.options?.onHelloOk;
  if (typeof onHelloOk !== "function") {
    throw new Error("Expected Gateway hello callback");
  }
  onHelloOk();
  await expect(started).resolves.toBeUndefined();
  await expect(bridge.waitUntilReady()).resolves.toBeUndefined();
});

describe("OpenClawChannelBridge", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    subject = makeBridge();
  });
  test.each([
    { name: "non-owner", senderIsOwner: false, role: "user" },
    { name: "missing owner metadata", senderIsOwner: undefined, role: "user" },
    { name: "assistant message", senderIsOwner: true, role: "assistant" },
  ])("does not resolve a pending permission from a $name reply", async (reply) => {
    const notification = vi.fn(async () => undefined);
    subject.server = { server: { notification } };
    await subject.handleClaudePermissionRequest(permissionRequest);

    await subject.handleSessionMessageEvent({
      ...permissionReply(true, reply.role),
      senderIsOwner: reply.senderIsOwner,
    });

    expect(notification).not.toHaveBeenCalled();
    expect(subject.pendingClaudePermissions.has("abcde")).toBe(true);
    expect(subject.queue.at(-1)).toMatchObject({ type: "message", text: "yes abcde" });
  });

  test("keeps a permission retryable until its notification is delivered", async () => {
    const notification = vi
      .fn<(notification: unknown) => Promise<void>>()
      .mockRejectedValueOnce(new Error("transport closed"))
      .mockResolvedValueOnce(undefined);
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    subject.server = { server: { notification } };
    const reply = permissionReply();
    await subject.handleClaudePermissionRequest(permissionRequest);

    await subject.handleSessionMessageEvent(reply);
    await subject.handleSessionMessageEvent(reply);
    expect(notification).toHaveBeenCalledTimes(2);
    expect(writeSpy.mock.calls).toEqual([
      ["openclaw mcp: notification notifications/claude/channel/permission failed\n"],
    ]);

    await subject.handleSessionMessageEvent(reply);
    expect(notification).toHaveBeenCalledTimes(2);
  });
  test.each([
    ["permission", ONE_HOUR_MS],
    ["plugin", APPROVAL_DEFAULT_TTL_MS],
    ["exec", APPROVAL_DEFAULT_TTL_MS],
    ["early", ONE_MINUTE_MS],
  ] as const)("expires %s state and restarts the idle sweeper", async (kind, ttl) => {
    expect(subject.pendingSweepInterval).toBeNull();
    vi.advanceTimersByTime(SWEEP_INTERVAL_MS * 4);
    expect(vi.getTimerCount()).toBe(0);
    if (kind === "permission") {
      await subject.handleClaudePermissionRequest(permissionRequest);
    } else {
      const payload =
        kind === "early"
          ? { id: "approval", createdAtMs: 0, expiresAtMs: Date.now() + ttl }
          : kind === "plugin"
            ? { id: "approval", createdAtMs: 0 }
            : { id: "approval" };
      await requestApproval(subject, payload, kind === "early" ? "exec" : kind);
    }
    const pending =
      kind === "permission" ? subject.pendingClaudePermissions : subject.pendingApprovals;
    expect(pending.size).toBe(1);
    expect(subject.pendingSweepInterval).not.toBeNull();
    vi.advanceTimersByTime(ttl - ONE_MINUTE_MS);
    expect(pending.size).toBe(1);
    vi.advanceTimersByTime(
      kind === "early" ? 2 * ONE_MINUTE_MS : SWEEP_INTERVAL_MS + ONE_MINUTE_MS,
    );
    if (kind === "early") {
      expect(subject.listPendingApprovals()).toHaveLength(0);
    }
    expectDrained(subject);
    expect(vi.getTimerCount()).toBe(0);
    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "fghij" });
    expect(subject.pendingSweepInterval).not.toBeNull();
  });
  test("close drains pending state and prevents new requests from restarting it", async () => {
    await subject.handleClaudePermissionRequest(permissionRequest);
    await requestApproval(subject, { id: "approval-1", createdAtMs: 0, expiresAtMs: ONE_HOUR_MS });
    expect(subject.pendingClaudePermissions.size).toBe(1);
    expect(subject.pendingApprovals.size).toBe(1);
    expect(subject.pendingSweepInterval).not.toBeNull();

    await subject.close();

    expectDrained(subject);
    expect(vi.getTimerCount()).toBe(0);
    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "fghij" });
    await requestApproval(subject, { id: "approval-after-close" });
    expectDrained(subject);
  });

  test("refuses new Claude permission requests past the pending limit", async () => {
    const notification = vi.fn(async () => undefined);
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    subject.server = { server: { notification } };
    await subject.handleClaudePermissionRequest(permissionRequest);
    for (let index = 1; index < 1_000; index += 1) {
      await subject.handleClaudePermissionRequest({
        ...permissionRequest,
        requestId: `req-${index}`,
      });
    }
    expect(subject.pendingClaudePermissions.size).toBe(1_000);
    expect(subject.queue).toHaveLength(1_000);

    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "zzzzz" });

    expect(subject.pendingClaudePermissions.size).toBe(1_000);
    expect(subject.pendingClaudePermissions.has("zzzzz")).toBe(false);
    expect(subject.queue).toHaveLength(1_000);
    expect(
      subject.queue.every(
        (event) =>
          event.type !== "claude_permission_request" ||
          subject.pendingClaudePermissions.has(event.requestId),
      ),
    ).toBe(true);
    expect(writeSpy.mock.calls.map(([chunk]) => String(chunk))).toEqual([
      "openclaw mcp: not forwarding Claude permission requests to chat: 1000 already pending; answer them in Claude's local terminal prompt\n",
    ]);

    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "yyyyy" });
    expect(subject.pendingClaudePermissions.has("yyyyy")).toBe(false);
    expect(writeSpy).toHaveBeenCalledTimes(1);

    const cursorBeforeDuplicate = subject.queue.at(-1)?.cursor;
    await subject.handleClaudePermissionRequest(permissionRequest);
    expect(subject.pendingClaudePermissions.size).toBe(1_000);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(subject.queue.at(-1)).toMatchObject({
      type: "claude_permission_request",
      requestId: "abcde",
    });
    expect(subject.queue.at(-1)?.cursor).toBeGreaterThan(cursorBeforeDuplicate ?? 0);

    await subject.handleSessionMessageEvent({
      sessionKey: "agent:main:telegram:group:-100123",
      senderIsOwner: true,
      message: { role: "user", content: [{ type: "text", text: "yes zzzzz" }] },
    });
    expect(notification).not.toHaveBeenCalled();
    await subject.handleSessionMessageEvent(permissionReply());
    expect(notification).toHaveBeenCalledTimes(1);
    expect(subject.pendingClaudePermissions.size).toBe(999);

    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "zzzzz" });
    expect(subject.pendingClaudePermissions.has("zzzzz")).toBe(true);
    expect(subject.pendingClaudePermissions.size).toBe(1_000);

    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "yyyyy" });
    expect(subject.pendingClaudePermissions.has("yyyyy")).toBe(false);
    expect(writeSpy).toHaveBeenCalledTimes(2);

    await subject.close();
    expectDrained(subject);
  });

  test("skips the pending limit warning while stderr is backpressured", async () => {
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const drainSpy = vi.spyOn(process.stderr, "writableNeedDrain", "get").mockReturnValue(true);
    for (let index = 0; index < 1_000; index += 1) {
      await subject.handleClaudePermissionRequest({
        ...permissionRequest,
        requestId: `req-${index}`,
      });
    }

    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "zzzzz" });
    expect(subject.pendingClaudePermissions.has("zzzzz")).toBe(false);
    expect(writeSpy).not.toHaveBeenCalled();

    drainSpy.mockReturnValue(false);
    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "yyyyy" });
    expect(subject.pendingClaudePermissions.has("yyyyy")).toBe(false);
    expect(writeSpy).toHaveBeenCalledTimes(1);
  });

  test("re-arms the limit warning when expiry frees exactly one slot", async () => {
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "first" });
    vi.setSystemTime(30 * ONE_MINUTE_MS);
    for (let index = 1; index < 1_000; index += 1) {
      await subject.handleClaudePermissionRequest({
        ...permissionRequest,
        requestId: `req-${index}`,
      });
    }
    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "zzzzz" });
    expect(writeSpy).toHaveBeenCalledTimes(1);

    vi.setSystemTime(ONE_HOUR_MS + ONE_MINUTE_MS);
    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "yyyyy" });
    expect(subject.pendingClaudePermissions.has("first")).toBe(false);
    expect(subject.pendingClaudePermissions.has("yyyyy")).toBe(true);
    expect(subject.pendingClaudePermissions.size).toBe(1_000);

    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "xxxxx" });
    expect(subject.pendingClaudePermissions.has("xxxxx")).toBe(false);
    expect(writeSpy).toHaveBeenCalledTimes(2);
  });

  test("expired pending permissions do not block admission at the limit", async () => {
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    for (let index = 0; index < 1_000; index += 1) {
      await subject.handleClaudePermissionRequest({
        ...permissionRequest,
        requestId: `req-${index}`,
      });
    }
    expect(subject.pendingClaudePermissions.size).toBe(1_000);
    vi.setSystemTime(ONE_HOUR_MS + ONE_MINUTE_MS);

    await subject.handleClaudePermissionRequest({ ...permissionRequest, requestId: "zzzzz" });

    expect(subject.pendingClaudePermissions.has("zzzzz")).toBe(true);
    expect(subject.pendingClaudePermissions.size).toBe(1);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  test("a rejected gateway event includes error detail with verbose on", async () => {
    subject = makeBridge(true);
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(subject, "handleGatewayEvent").mockRejectedValue(new Error("handler boom"));
    await subject.dispatchGatewayEvent({ event: "exec.approval.requested", payload: {} });

    expect(writeSpy.mock.calls.map(([chunk]) => String(chunk))).toEqual([
      "openclaw mcp: gateway event exec.approval.requested failed\n",
      "openclaw mcp: gateway event exec.approval.requested error: Error: handler boom\n",
    ]);
  });
});
