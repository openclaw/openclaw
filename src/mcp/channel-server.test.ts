import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "../../packages/gateway-client/src/request-error.js";
import { LOGIN_APPROVAL_WARNING } from "../infra/exec-approvals-core.js";
import { createDeferredCore } from "../shared/deferred.js";
import { OpenClawChannelBridge } from "./channel-bridge.js";
import { serveOpenClawChannelMcp } from "./channel-server.js";
import type { SessionMessagePayload } from "./channel-shared.js";

const transportState = vi.hoisted((): { next?: InMemoryTransport } => ({}));
// mock-isolation: Channel fixtures read empty config without starting a config owner.
vi.mock("../config/config.js", () => ({
  captureRuntimeConfigAsyncReader: () => async () => ({}),
}));

vi.mock("@modelcontextprotocol/server/stdio", () => ({
  StdioServerTransport: vi.fn(function () {
    if (!transportState.next) {
      throw new Error("MCP test transport was not prepared");
    }
    return transportState.next;
  }),
}));

const route = { channel: "telegram", to: "-100123", accountId: "acct-1" };
const inlineImage = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "abc" },
};
const resources: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(resources.splice(0).map((resource) => resource.close()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function createBridge() {
  const bridge = new OpenClawChannelBridge({}, { claudeChannelMode: "off", verbose: false });
  resources.push(bridge);
  return bridge;
}

function receiveMessage(bridge: OpenClawChannelBridge, payload: SessionMessagePayload) {
  return (
    bridge as unknown as {
      handleSessionMessageEvent: (payload: SessionMessagePayload) => Promise<void>;
    }
  ).handleSessionMessageEvent(payload);
}

function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  return client.callTool({ name, arguments: args });
}

function gatewayResponses(responses: Record<string, unknown>) {
  return vi.fn(async (method: string) => {
    if (!(method in responses)) {
      throw new Error(`unexpected gateway method ${method}`);
    }
    return responses[method];
  });
}

const channelParams = z.object({ content: z.string(), meta: z.record(z.string(), z.string()) });

const permissionParams = z.object({
  request_id: z.string(),
  behavior: z.enum(["allow", "deny"]),
});

function notifications<T>(client: Client, method: string, params: z.ZodType<T>) {
  const received: T[] = [];
  client.setNotificationHandler(method, { params }, (value) => {
    received.push(value);
  });
  return received;
}

async function connectMcpWithoutGateway(claudeChannelMode: "on" | "off" = "off") {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  transportState.next = serverTransport;
  const started = createDeferredCore<OpenClawChannelBridge>();
  const startSpy = vi
    .spyOn(OpenClawChannelBridge.prototype, "start")
    .mockImplementation(async function (this: OpenClawChannelBridge) {
      started.resolve(this);
    });
  const serving = serveOpenClawChannelMcp({
    claudeChannelMode,
    verbose: false,
  });
  void serving.catch(started.reject);
  const bridge = await started.promise;
  startSpy.mockRestore();
  const client = new Client({ name: "mcp-test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  const mcp = {
    client,
    bridge,
    receive: receiveMessage.bind(null, bridge),
    call: call.bind(null, client),
    close: async () => {
      await client.close();
      await serverTransport.close();
      await serving;
    },
  };
  resources.push(mcp);
  return mcp;
}

function userMessage(
  text: unknown,
  overrides: Partial<SessionMessagePayload> = {},
): SessionMessagePayload {
  return {
    sessionKey: "agent:main:main",
    senderIsOwner: true,
    lastChannel: "imessage",
    lastTo: "+15551234567",
    message: { role: "user", content: text, timestamp: Date.now() },
    ...overrides,
  };
}

function attachReadyGateway(
  bridge: OpenClawChannelBridge,
  gatewayRequest: ReturnType<typeof vi.fn>,
) {
  const bridgeInternals = bridge as unknown as {
    gateway: { request: typeof gatewayRequest; stopAndWait: () => Promise<void> };
  };
  bridgeInternals.gateway = {
    request: gatewayRequest,
    stopAndWait: async () => {},
  };
  vi.spyOn(bridge, "waitUntilReady").mockResolvedValue();
}

async function flushMcpNotifications() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("openclaw channel mcp server", () => {
  test.each([2, 4])("pages through sessions for up to %i routed conversations", async (limit) => {
    const mcp = await connectMcpWithoutGateway();
    const skipped = [{ key: "other", lastChannel: "discord", lastTo: "123" }, { key: "unrouted" }];
    const first = { key: "first", deliveryContext: route };
    const matches = [
      first,
      { key: "second", deliveryContext: route },
      { key: "third", deliveryContext: route },
    ];
    const request = vi
      .fn()
      .mockResolvedValueOnce({ sessions: skipped, hasMore: true, nextOffset: 2 })
      .mockResolvedValueOnce({ sessions: [first], hasMore: true, nextOffset: 3 })
      .mockResolvedValueOnce({ sessions: matches, hasMore: limit === 2, nextOffset: 6 });
    attachReadyGateway(mcp.bridge, request);

    const result = await mcp.call("conversations_list", { channel: "telegram", limit });
    expect(result.structuredContent).toMatchObject({
      conversations: matches.slice(0, limit).map(({ key }) => ({ sessionKey: key })),
    });
    expect(request.mock.calls.map(([, params]) => [params.offset, params.limit])).toEqual([
      [undefined, limit],
      [2, 50],
      [3, 50],
    ]);
  });

  test.each([
    { sessions: [{ key: "unrouted" }], nextOffset: 0 },
    { sessions: [{ key: "unrouted" }], nextOffset: 1.5 },
    { sessions: [{ key: "unrouted" }], nextOffset: Number.NaN },
    { sessions: [{ key: "unrouted" }] },
    { sessions: [], nextOffset: 1 },
  ])("stops on a non-advancing or empty page %j", async (page) => {
    const mcp = await connectMcpWithoutGateway();
    const request = vi.fn().mockResolvedValueOnce({ ...page, hasMore: true });
    attachReadyGateway(mcp.bridge, request);
    expect((await mcp.call("conversations_list")).structuredContent).toEqual({ conversations: [] });
    expect(request).toHaveBeenCalledTimes(1);
  });

  test("returns conversation and message payloads in primary MCP content", async () => {
    const sessionKey = "agent:main:telegram:direct:1";
    const mcp = await connectMcpWithoutGateway();
    const delivery = { channel: "telegram", to: "123", accountId: "one", threadId: "topic" };
    const fallback = { to: "+15551230000", accountId: "two", threadId: 42 };
    const transcript = [
      { id: "msg-1", role: "assistant", content: "transcript" },
      {
        __openclaw: { id: "attachment" },
        role: "assistant",
        content: [{ type: "text", text: "attached image" }, inlineImage],
      },
    ];
    const gatewayRequest = gatewayResponses({
      "sessions.list": {
        sessions: [
          { key: sessionKey, deliveryContext: delivery, lastMessagePreview: "hello" },
          { key: "agent:main:main", channel: "imessage", deliveryContext: fallback },
        ],
      },
      "sessions.get": { messages: transcript },
    });
    attachReadyGateway(mcp.bridge, gatewayRequest);

    const conversations = (await mcp.call("conversations_list", {})) as {
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: { conversations: unknown[] };
    };
    expect(conversations.content?.[0]?.text).toContain(`"sessionKey": "${sessionKey}"`);
    expect(conversations.content?.[0]?.text).toContain(`"lastMessagePreview": "hello"`);
    expect(conversations.structuredContent?.conversations).toMatchObject([
      { sessionKey, ...delivery },
      { sessionKey: "agent:main:main", channel: "imessage", ...fallback },
    ]);

    const messages = (await mcp.call("messages_read", { session_key: sessionKey })) as {
      content?: Array<{ type: string; text?: string }>;
    };
    expect(messages.content?.[0]?.text).toContain(`"id": "msg-1"`);
    expect(messages.content?.[0]?.text).toContain("transcript");
    expect(messages).toHaveProperty("structuredContent.messages", transcript);
  });

  test.each([
    { content: "text-only transcript content", attachments: [] },
    {
      content: [{ type: "text", text: "attached image" }, inlineImage],
      attachments: [inlineImage],
    },
  ])(
    "fetches canonical media and $attachments without scanning recent history",
    async ({ content, attachments }) => {
      const mcp = await connectMcpWithoutGateway();
      const media = {
        url: "media://inbound/photo.png",
        contentType: "image/png",
        kind: "image",
        fileName: "photo.png",
        sizeBytes: 123,
      };
      const gatewayRequest = gatewayResponses({
        "chat.message.get": {
          ok: true,
          message: { id: "media-1", role: "user", content, __openclaw: { media: [media] } },
        },
      });
      attachReadyGateway(mcp.bridge, gatewayRequest);

      const result = await mcp.call("attachments_fetch", {
        session_key: "agent:main:main",
        message_id: "media-1",
      });

      expect(result.structuredContent).toHaveProperty("attachments", [
        ...attachments,
        { type: "openclaw_media", media: { ...media, transcribed: false } },
      ]);
      expect(gatewayRequest).toHaveBeenCalledWith("chat.message.get", {
        sessionKey: "agent:main:main",
        messageId: "media-1",
      });
      expect(gatewayRequest).toHaveBeenCalledTimes(1);
    },
  );

  test("emits Claude channel and permission notifications", async () => {
    const sessionKey = "agent:main:main";
    const mcp = await connectMcpWithoutGateway("on");
    const channels = notifications(mcp.client, "notifications/claude/channel", channelParams);
    const permissions = notifications(
      mcp.client,
      "notifications/claude/channel/permission",
      permissionParams,
    );

    await mcp.receive(
      userMessage([{ type: "text", text: "hello Claude" }], { messageId: "msg-user-1" }),
    );

    await flushMcpNotifications();
    const meta = { session_key: sessionKey, channel: "imessage", to: "+15551234567" };
    expect(channels).toMatchObject([
      {
        content: "hello Claude",
        meta: { ...meta, message_id: "msg-user-1" },
      },
    ]);

    await mcp.client.notification({
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "abcde",
        tool_name: "Bash",
        description: "run npm test",
        input_preview: '{"cmd":"npm test"}',
      },
    });

    await mcp.receive(
      userMessage([{ type: "text", text: "yes abcde" }], { messageId: "msg-user-2" }),
    );

    await flushMcpNotifications();
    expect(permissions).toEqual([{ request_id: "abcde", behavior: "allow" }]);

    await mcp.receive(
      userMessage("plain turn", { messageId: "msg-user-3", senderIsOwner: undefined }),
    );

    await flushMcpNotifications();
    expect(channels).toHaveLength(2);
    expect(channels[1]).toMatchObject({
      content: "plain turn",
      meta: { session_key: sessionKey, message_id: "msg-user-3" },
    });
  });

  test.each(["get", "send"] as const)(
    "%s uses the described conversation route",
    async (action) => {
      const sessionKey = "agent:main:main";
      const bridge = createBridge();
      const preview = "Use `[[reply_to_current]]` literally.";
      const gatewayRequest = vi.fn(async (method: string, _params: unknown) => {
        if (method === "sessions.describe") {
          return {
            session: {
              key: sessionKey,
              deliveryContext: { ...route, threadId: 42 },
              lastMessagePreview: preview,
            },
          };
        }
        if (action === "send" && method === "send") {
          return { ok: true };
        }
        throw new Error(`unexpected gateway method ${method}`);
      });
      attachReadyGateway(bridge, gatewayRequest);
      if (action === "get") {
        expect(await bridge.getConversation(sessionKey)).toMatchObject({
          sessionKey,
          ...route,
          threadId: 42,
          lastMessagePreview: preview,
        });
      } else {
        await bridge.sendMessage({ sessionKey, text: "reply from mcp" });
      }
      const expectedCalls: unknown[][] = [
        [
          "sessions.describe",
          { key: sessionKey, includeDerivedTitles: true, includeLastMessage: true },
        ],
      ];
      if (action === "send") {
        expectedCalls.push([
          "send",
          {
            ...route,
            threadId: "42",
            sessionKey,
            message: "reply from mcp",
            idempotencyKey: expect.any(String),
          },
        ]);
      }
      expect(gatewayRequest.mock.calls).toEqual(expectedCalls);
    },
  );

  test.each([
    {
      kind: "exec",
      reason: "APPROVAL_NOT_FOUND",
      message: "unknown or expired approval id",
      remediation: "Re-request the action; pending approvals are cleared after expiry or restart.",
    },
    {
      kind: "plugin",
      reason: "APPROVAL_ALREADY_RESOLVED",
      message: "approval already resolved",
      remediation: undefined,
    },
  ] as const)(
    "preserves safe $reason recovery for text and structured clients",
    async ({ kind, reason, message, remediation }) => {
      const mcp = await connectMcpWithoutGateway();
      const secret = "synthetic-mcp-secret-123456789012345";
      const gatewayRequest = vi.fn();
      attachReadyGateway(mcp.bridge, gatewayRequest);
      const respond = (text: string, recovery?: string) => {
        gatewayRequest.mockRejectedValueOnce(
          new GatewayClientRequestError({
            code: "INVALID_REQUEST",
            message: text,
            details: { reason, remediation: recovery, privateDetail: secret },
          }),
        );
        return mcp.call("permissions_respond", { kind, id: "not-actionable", decision: "deny" });
      };
      expect(await respond(message, remediation)).toEqual({
        isError: true,
        content: [{ type: "text", text: [message, remediation].filter(Boolean).join("\n\n") }],
        structuredContent: {
          error: {
            code: "INVALID_REQUEST",
            reason,
            message,
            ...(remediation ? { remediation } : {}),
          },
        },
      });
      expect(gatewayRequest).toHaveBeenCalledExactlyOnceWith(`${kind}.approval.resolve`, {
        id: "not-actionable",
        decision: "deny",
      });
      const redacted = await respond(
        `${message}; api_key=${secret}`,
        `Re-request the action; api_key=${secret}`,
      );
      expect(redacted.isError).toBe(true);
      const serialized = JSON.stringify(redacted);
      expect(serialized).toContain(message);
      expect(serialized).toContain("Re-request the action");
      expect(serialized).not.toContain(secret);
    },
  );

  test("binds explicit MCP login decisions to the current masked list entry", async () => {
    const mcp = await connectMcpWithoutGateway();
    const id = "login-1";
    const details = {
      id,
      loginOperation: "a".repeat(64),
      sessionKey: "agent:main:main",
      runId: "run",
      host: "node",
      agentId: "main",
      nodeId: "node-1",
      commandText: "/bin/bash -lc 'echo   ok'",
      warningText: LOGIN_APPROVAL_WARNING,
      cwd: "/work",
      scope: {
        kind: "standing-grant",
        command: "private-value",
        automation: "Nightly",
        expiresInDays: 7,
      },
      allowedDecisions: ["allow-once", "deny"],
      expiresAtMs: Date.now() + 60000,
    };
    const gatewayRequest = vi.fn(async (method: string) =>
      method === "exec.approval.get" ? { ...details } : { ok: true },
    );
    attachReadyGateway(mcp.bridge, gatewayRequest);
    const event = {
      event: "exec.approval.requested",
      payload: {
        id,
        expiresAtMs: details.expiresAtMs,
        request: { ...details, systemRunPlan: { argv: ["private-value"] } },
      },
    };
    const receive = () => mcp.bridge["handleGatewayEvent"]({ type: "event", ...event });
    await receive();
    const choice = { id, kind: "exec", decision: "allow-once" };
    const respond = () => mcp.call("permissions_respond", choice);
    const timeout = (method: string) =>
      new GatewayClientRequestTimeoutError({ method, timeoutMs: 1000, requestSent: true });
    const expectReadOnlyFailure = async () => {
      const before = gatewayRequest.mock.calls.length;
      expect((await respond()).isError).toBe(true);
      expect(gatewayRequest.mock.calls.slice(before)).toEqual([["exec.approval.get", { id }]]);
    };
    expect((await respond()).isError).toBe(true);
    const listed = await mcp.call("permissions_list_open");
    expect(listed.structuredContent).toMatchObject({
      approvals: [
        {
          id,
          kind: "exec",
          request: {
            ...details,
            warningText: LOGIN_APPROVAL_WARNING.split("\n\n")[0],
            scope: "Job “Nightly” · Standing grant term: 7 days (revocable)",
          },
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain("private-value");
    for (const args of [
      { ...choice, kind: "plugin" },
      { ...choice, decision: "allow-always" },
    ]) {
      expect((await mcp.call("permissions_respond", args)).isError).toBe(true);
    }
    gatewayRequest.mockRejectedValueOnce(timeout("exec.approval.get"));
    await expectReadOnlyFailure();
    details.runId = "replacement";
    await expectReadOnlyFailure();
    details.runId = "run";
    await mcp.call("permissions_list_open");
    await receive();
    expect((await respond()).isError).toBe(true);
    const expires = details.expiresAtMs;
    details.expiresAtMs = event.payload.expiresAtMs = Date.now() - 1;
    await receive();
    expect((await mcp.call("permissions_list_open")).structuredContent).toEqual({ approvals: [] });
    gatewayRequest.mockRejectedValueOnce(
      new GatewayClientRequestError({
        code: "INVALID_REQUEST",
        message: "unknown or expired approval id",
        details: { reason: "APPROVAL_NOT_FOUND" },
      }),
    );
    expect(await respond()).toMatchObject({
      isError: true,
      structuredContent: { error: { reason: "APPROVAL_NOT_FOUND" } },
    });
    expect(gatewayRequest).toHaveBeenLastCalledWith("exec.approval.resolve", {
      id,
      decision: "allow-once",
    });
    details.expiresAtMs = event.payload.expiresAtMs = expires;
    await receive();
    await mcp.call("permissions_list_open");
    details.warningText = "partial";
    const partial = await mcp.call("permissions_list_open");
    expect(partial.structuredContent).toMatchObject({
      approvals: [{ request: { allowedDecisions: ["deny"] } }],
    });
    details.warningText = LOGIN_APPROVAL_WARNING;
    expect((await respond()).isError).toBe(true);
    const deny = { id, kind: "exec", decision: "deny" };
    expect((await mcp.call("permissions_respond", deny)).structuredContent).toEqual({
      result: { ok: true },
    });

    await receive();
    await mcp.call("permissions_list_open");
    gatewayRequest.mockRejectedValueOnce(timeout("exec.approval.get"));
    const interrupted = await mcp.call("permissions_list_open");
    expect(interrupted.structuredContent).toMatchObject({
      approvals: [{ request: { allowedDecisions: ["deny"] } }],
    });
    expect((await respond()).structuredContent).toEqual({ result: { ok: true } });
    expect((await respond()).isError).toBe(true);

    await receive();
    await mcp.call("permissions_list_open");
    const holdLookup = () => {
      const started = createDeferredCore();
      const lookup = createDeferredCore<typeof details>();
      gatewayRequest.mockImplementationOnce(() => {
        started.resolve();
        return lookup.promise;
      });
      return { started: started.promise, release: () => lookup.resolve({ ...details }) };
    };
    const listing = holdLookup();
    const refresh = mcp.call("permissions_list_open");
    await listing.started;
    gatewayRequest.mockRejectedValueOnce(timeout("exec.approval.get"));
    await expectReadOnlyFailure();
    const checking = holdLookup();
    const retry = respond();
    await checking.started;
    const duringLookup = await mcp.call("permissions_list_open");
    const duplicate = await respond();
    checking.release();
    const approved = await retry;
    listing.release();
    expect((await refresh).isError).not.toBe(true);
    expect(duringLookup.structuredContent).toMatchObject({
      approvals: [{ id, request: { allowedDecisions: ["deny"] } }],
    });
    expect(duplicate.isError).toBe(true);
    expect(approved.structuredContent).toEqual({ result: { ok: true } });
    expect((await respond()).isError).toBe(true);

    await receive();
    await mcp.call("permissions_list_open");
    const resolving = createDeferredCore();
    const response = createDeferredCore<never>();
    gatewayRequest.mockResolvedValueOnce({ ...details }).mockImplementationOnce(() => {
      resolving.resolve();
      return response.promise;
    });
    const submitted = respond();
    await resolving.promise;
    const during = await mcp.call("permissions_list_open");
    response.reject(timeout("exec.approval.resolve"));
    expect((await submitted).isError).toBe(true);
    for (const list of [during, await mcp.call("permissions_list_open")]) {
      expect(list.structuredContent).toMatchObject({
        approvals: [{ id, request: { allowedDecisions: ["deny"] } }],
      });
    }
    expect((await respond()).isError).toBe(true);
    const resolution = ["exec.approval.resolve", { id, decision: "allow-once" }];
    expect(gatewayRequest.mock.calls.filter(([method]) => method.endsWith(".resolve"))).toEqual([
      resolution,
      ["exec.approval.resolve", { id, decision: "deny" }],
      resolution,
      resolution,
      resolution,
    ]);
  });

  test("leaves unrelated approval refusals on the existing MCP error path", async () => {
    const mcp = await connectMcpWithoutGateway();
    attachReadyGateway(
      mcp.bridge,
      vi.fn().mockRejectedValue(
        new GatewayClientRequestError({
          code: "FORBIDDEN",
          message: "missing scope: operator.approvals",
          details: { reason: "APPROVAL_NOT_FOUND", remediation: "must not be projected" },
        }),
      ),
    );
    const response = await mcp.call("permissions_respond", {
      kind: "exec",
      id: "not-actionable",
      decision: "allow-once",
    });
    expect(response.isError).toBe(true);
    expect(response.content).toEqual([{ type: "text", text: "missing scope: operator.approvals" }]);
    expect(response.structuredContent).toBeUndefined();
  });

  test("rejects oversized limits and timeouts at the MCP input boundary", async () => {
    const mcp = await connectMcpWithoutGateway();
    attachReadyGateway(
      mcp.bridge,
      vi.fn(async () => ({ sessions: [], messages: [] })),
    );
    for (const request of [
      { name: "conversations_list", arguments: { limit: 501 } },
      { name: "messages_read", arguments: { session_key: "agent:main:main", limit: 201 } },
      { name: "events_poll", arguments: { limit: 201 } },
      { name: "events_wait", arguments: { timeout_ms: 3_000_000_000 } },
    ]) {
      const result = await mcp.client.callTool(request);
      expect(result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("Input validation error") }],
      });
    }
  });

  test("waits for queued events through the MCP tool", async () => {
    const mcp = await connectMcpWithoutGateway();
    await mcp.receive({
      sessionKey: "agent:main:main",
      lastChannel: "telegram",
      lastTo: "-100123",
      lastAccountId: "acct-1",
      lastThreadId: 42,
      messageId: "msg-2",
      messageSeq: 1,
      message: { role: "user", content: [{ type: "text", text: "live message" }] },
    });

    const waited = await mcp.call("events_wait", {
      session_key: "agent:main:main",
      after_cursor: 0,
      timeout_ms: 250,
    });
    expect(waited.structuredContent).toHaveProperty(
      "event",
      expect.objectContaining({
        type: "message",
        sessionKey: "agent:main:main",
        messageId: "msg-2",
        role: "user",
        text: "live message",
      }),
    );
  });

  test("reports cursor gaps and wakes filtered waits as queue eviction occurs", async () => {
    const mcp = await connectMcpWithoutGateway();
    const pendingFilteredWait = mcp.call("events_wait", {
      after_cursor: 0,
      session_key: "filtered",
      timeout_ms: 300_000,
    });
    await mcp.call("events_poll", { after_cursor: 0, session_key: "filtered" });
    for (let index = 1; index <= 1_001; index += 1) {
      await mcp.receive({
        sessionKey: "agent:main:main",
        message: { role: "user", content: `event ${index}` },
      });
    }

    const filteredWait = await Promise.race([
      pendingFilteredWait,
      new Promise<undefined>((resolve) => {
        setImmediate(() => resolve(undefined));
      }),
    ]);
    expect(filteredWait?.structuredContent).toEqual({
      event: null,
      gap: { requested_after_cursor: 0, oldest_available_cursor: 2 },
    });

    const polled = await mcp.call("events_poll", { after_cursor: 0, limit: 1 });
    expect(polled.structuredContent).toMatchObject({
      gap: { requested_after_cursor: 0, oldest_available_cursor: 2 },
      next_cursor: 2,
    });

    const filteredPoll = await mcp.call("events_poll", {
      after_cursor: 0,
      session_key: "filtered",
    });
    expect(filteredPoll.structuredContent).toEqual({
      events: [],
      gap: { requested_after_cursor: 0, oldest_available_cursor: 2 },
      next_cursor: 1,
    });

    const waited = await mcp.call("events_wait", { after_cursor: 0, timeout_ms: 250 });
    expect(waited.structuredContent).toMatchObject({
      gap: { requested_after_cursor: 0, oldest_available_cursor: 2 },
      event: { cursor: 2 },
    });
  });

  test("cancels an events_wait bridge waiter through the MCP request signal", async () => {
    vi.useFakeTimers();
    const mcp = await connectMcpWithoutGateway();
    const timerBaseline = vi.getTimerCount();
    const controller = new AbortController();
    const waiting = mcp.client.callTool(
      { name: "events_wait", arguments: { after_cursor: 0, timeout_ms: 300_000 } },
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(timerBaseline));

    controller.abort("client cancelled");
    await expect(waiting).rejects.toThrow();
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(timerBaseline));
  });
});
