import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { runMessageAction } from "../../infra/outbound/message-action-runner.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { revokePluginRecord } from "../../plugins/registry-lifecycle.js";
import { createPluginRegistry } from "../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import { createPluginRecord } from "../../plugins/status.test-fixtures.js";
import { mockPinnedHostnameResolution } from "../../test-helpers/ssrf.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { dispatchChannelMessageAction } from "./message-action-dispatch.js";
import type { ChannelMessageActionContext, ChannelPlugin } from "./types.public.js";

function requestBodyText(body: unknown): string {
  if (typeof body !== "string") {
    throw new Error("expected the request body to be a JSON string");
  }
  return body;
}

const { a2aChannelPlugin } = await loadBundledPluginFacade<{ a2aChannelPlugin: ChannelPlugin }>({
  pluginId: "a2a",
  artifactBasename: "api.js",
});
let fixtureId = 0;

afterEach(() => {
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

function fixture(taskIdOverride?: string) {
  mockPinnedHostnameResolution();
  const sequence = ++fixtureId;
  const taskId = taskIdOverride ?? `host-task-${sequence}`;
  const owner = createPluginRegistry({
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    runtime: {} as PluginRuntime,
    activateGlobalSideEffects: false,
  });
  const record = createPluginRecord({ id: "a2a", origin: "bundled" });
  owner.registry.plugins.push(record);
  const api = owner.createApi(record, { config: {}, registrationMode: "full" });
  api.registerChannel({ plugin: a2aChannelPlugin });
  setActivePluginRegistry(owner.registry);
  let contextId = `fixture-context-${sequence}`;
  let state = "TASK_STATE_WORKING";
  const methods: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const rpc = JSON.parse(requestBodyText(init?.body)) as {
      id: string;
      method: string;
      params: { message?: { contextId: string }; id?: string };
    };
    methods.push(rpc.method);
    if (rpc.params.message) {
      contextId = rpc.params.message.contextId;
    }
    const task = {
      id: taskId,
      contextId,
      status: { state },
      artifacts:
        state === "TASK_STATE_COMPLETED"
          ? [{ parts: [{ text: `Synthetic answer ${sequence}` }] }]
          : [],
    };
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: rpc.method === "SendMessage" ? { task } : task,
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const cardFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    Response.json({
      supportedInterfaces: [
        {
          url: "https://peer.example.test/a2a/v1",
          protocolBinding: "JSONRPC",
          protocolVersion: "1.0",
        },
      ],
    }),
  );
  vi.spyOn(globalThis, "fetch").mockImplementation((url, init) =>
    init?.method === "GET" ? cardFetch(url, init) : fetch(url, init),
  );
  const context: ChannelMessageActionContext = {
    channel: "a2a",
    action: "send",
    params: { to: "peer", message: "Synthetic request" },
    cfg: {
      channels: {
        a2a: {
          enabled: true,
          peers: {
            peer: {
              token: "fixture-inbound",
              outboundToken: "fixture-outbound",
              url: "https://peer.example.test/a2a/v1",
            },
            other: {
              token: "fixture-other-inbound",
              outboundToken: "fixture-outbound",
              url: "https://peer.example.test/a2a/v1",
            },
          },
        },
      },
    },
    accountId: "default",
    requesterAccountId: "telegram-default",
    requesterSenderId: "fixture-human",
    agentId: "main",
    sessionKey: `agent:main:telegram:group:fixture-${sequence}`,
    sessionId: `fixture-session-${sequence}`,
    sessionLifecycleRevision: "before-reset",
    conversationReadOrigin: "delegated",
    toolContext: { currentChannelProvider: "telegram", currentChannelId: "fixture-human-chat" },
    assertDirectAdapterHandoff: () => undefined,
  };
  const readContext: ChannelMessageActionContext = {
    ...context,
    action: "read",
    params: { to: "peer", messageId: taskId },
  };
  return {
    context,
    readContext,
    record,
    registry: owner.registry,
    addSendingHook: (
      handler: (event: { content: string }) => { cancel?: boolean; content?: string },
    ) => {
      api.on("message_sending", handler);
      initializeGlobalHookRunner(owner.registry);
    },
    fetch,
    cardFetch,
    methods,
    complete: () => {
      state = "TASK_STATE_COMPLETED";
    },
  };
}

async function sendThroughCore(ctx: ChannelMessageActionContext, attested = true) {
  const result = await runMessageAction({
    cfg: ctx.cfg,
    action: "send",
    params: { ...ctx.params, channel: "a2a", target: ctx.params.to },
    agentId: ctx.agentId ?? undefined,
    sessionKey: ctx.sessionKey ?? undefined,
    sessionId: ctx.sessionId ?? undefined,
    messageActionSource:
      attested && ctx.agentId && ctx.sessionKey && ctx.sessionId
        ? {
            agentId: ctx.agentId,
            sessionKey: ctx.sessionKey,
            sessionId: ctx.sessionId,
            sessionLifecycleRevision: ctx.sessionLifecycleRevision,
          }
        : undefined,
    defaultAccountId: ctx.accountId ?? undefined,
    gatewayOwnedDelivery: true,
    skipQueue: true,
    dryRun: ctx.dryRun,
    messageActionAuthorization: {
      requesterAccountId: ctx.requesterAccountId ?? undefined,
      toolContext: ctx.toolContext,
    },
    assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
  });
  if (result.kind !== "send") {
    throw new Error("expected a send result");
  }
  const payload = result.payload as {
    deliveryStatus?: string;
    result?: { messageId?: string; meta?: Record<string, unknown> };
  };
  return {
    result,
    details: {
      ...payload.result?.meta,
      messageId: payload.result?.messageId,
    },
  };
}

describe("A2A task reads through real host action admission", () => {
  it("uses the supplied redeemed lifecycle for direct Gateway task reads", async () => {
    const { sendHandlers } = await import("../../gateway/server-methods/send.js");
    const { messageActionClientForTests } =
      await import("../../gateway/server-methods/send.test-helpers.js");
    const { createMessageMethodTestDriver, makeContext } =
      await import("../../gateway/server-methods/send.test-support.js");
    const { runMessageActionRequest } = createMessageMethodTestDriver(() => sendHandlers);
    const { context, readContext, methods } = fixture();
    const { sessionKey, sessionId } = context;
    if (!sessionKey || !sessionId) {
      throw new Error("missing fixture session");
    }
    await sendThroughCore(context);
    const gateway = makeContext(() => context.cfg);
    const read = (revision: string) =>
      runMessageActionRequest(
        {
          channel: "a2a",
          action: "read",
          params: readContext.params,
          agentId: context.agentId,
          sessionKey,
          sessionId,
          idempotencyKey: "same-receipt",
        },
        messageActionClientForTests(
          sessionKey,
          {
            messageActionContext: {
              expiresAtMs: Date.now() + 60_000,
              sessionId,
              toolContext: context.toolContext,
            },
          },
          revision,
        ),
        gateway,
      );
    const current = await read("before-reset");
    expect(current.respond).toHaveBeenCalledTimes(1);
    expect(current.respond.mock.calls[0]?.slice(0, 3)).toEqual([
      true,
      expect.objectContaining({
        to: "peer",
        taskId: readContext.params.messageId,
        state: "working",
        terminal: false,
        inputRequired: false,
        text: "",
      }),
      undefined,
    ]);
    expect(methods).toEqual(["SendMessage", "GetTask"]);
    const replaced = await read("after-reset");
    expect(replaced.respond).toHaveBeenCalledTimes(1);
    expect(replaced.respond.mock.calls[0]?.[0]).toBe(false);
    expect(replaced.respond.mock.calls[0]?.[2]?.message).toMatch(/receipt/i);
    expect(methods).toEqual(["SendMessage", "GetTask"]);
  });

  it.each([
    "v1",
    "legacy",
    "advertised-legacy",
    "advertised-legacy-idless",
    "cardless-legacy",
    "cardless-modern",
    "offline-legacy",
    "offline-modern",
    "cardless-legacy-correlated",
    "offline-legacy-correlated",
    "cardless-legacy-pinned",
    "offline-legacy-pinned",
    "cardless-modern-idless",
    "offline-modern-idless",
    "cardless-modern-idless-legacy-pin",
    "offline-modern-idless-legacy-pin",
    "cardless-modern-pinned",
    "offline-modern-pinned",
  ] as const)("handles a %s HTTP peer through host admission", async (protocol) => {
    const legacy =
      protocol === "legacy" ||
      protocol.startsWith("advertised-legacy") ||
      protocol.startsWith("cardless-legacy") ||
      protocol.startsWith("offline-legacy");
    const pinned = protocol.endsWith("-pinned") || protocol.endsWith("-legacy-pin");
    const pinnedVersion = legacy || protocol.endsWith("-legacy-pin") ? "0.3" : "1.0";
    const ambiguousRejection =
      protocol === "cardless-legacy" ||
      protocol === "offline-legacy" ||
      protocol === "advertised-legacy-idless" ||
      protocol.includes("-modern-idless");
    let cardOffline = false;
    const advertisedLegacy = protocol.startsWith("advertised-legacy");
    const f = fixture(advertisedLegacy ? "legacy-task-1" : undefined);
    vi.restoreAllMocks();
    const taskId = f.readContext.params.messageId;
    const requests: {
      id: string;
      method: string;
      version: string | undefined;
      messageId?: string;
      historyLength?: number;
    }[] = [];
    const cardRequests: {
      path: string | undefined;
      authorization: string | undefined;
      cookie: string | undefined;
    }[] = [];
    let endpoint = "";
    let contextId = "";
    const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method === "GET") {
        cardRequests.push({
          path: req.url,
          authorization: req.headers.authorization,
          cookie: req.headers.cookie,
        });
        if (cardOffline) {
          // A repeat lookup during the delegated read would time out.
          return;
        }
        if (protocol.startsWith("offline-") || protocol.startsWith("cardless-")) {
          res.writeHead(protocol.startsWith("offline-") ? 503 : 404).end();
          return;
        }
        const binding = advertisedLegacy
          ? { url: endpoint, preferredTransport: "JSONRPC", protocolVersion: "0.3.0" }
          : {
              supportedInterfaces: [
                { url: endpoint, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
              ],
            };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ...binding,
            name: "Fixture peer",
            description: "Synthetic A2A HTTP peer",
            version: "1.0.0",
            capabilities: {},
            defaultInputModes: ["text/plain"],
            defaultOutputModes: ["text/plain"],
            skills: [],
          }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id: string;
        method: string;
        params: {
          message?: {
            kind?: string;
            messageId: string;
            contextId: string;
            role: string;
            parts: { kind?: string }[];
          };
          configuration?: { blocking?: boolean; returnImmediately?: boolean };
          historyLength?: number;
        };
      };
      const versionHeader = req.headers["a2a-version"];
      const version = typeof versionHeader === "string" ? versionHeader : undefined;
      requests.push({
        id: rpc.id,
        method: rpc.method,
        version,
        messageId: rpc.params.message?.messageId,
        historyLength: rpc.params.historyLength,
      });
      if (
        (legacy && version === "1.0") ||
        (protocol.endsWith("-modern") && version === "0.3") ||
        protocol === "advertised-legacy-idless" ||
        protocol.includes("-modern-idless")
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: protocol === "legacy" || protocol.endsWith("-correlated") ? rpc.id : undefined,
            error: { code: -32601, message: "Method not found" },
          }),
        );
        return;
      }
      const expectedVersion = legacy ? "0.3" : "1.0";
      const expectedSend = legacy ? "message/send" : "SendMessage";
      const expectedRead = legacy ? "tasks/get" : "GetTask";
      if (
        version !== expectedVersion ||
        req.headers.authorization !== "Bearer fixture-outbound" ||
        ![expectedSend, expectedRead].includes(rpc.method) ||
        (legacy &&
          rpc.params.message &&
          (rpc.params.message.kind !== "message" ||
            rpc.params.message.role !== "user" ||
            rpc.params.message.parts[0]?.kind !== "text" ||
            rpc.params.configuration?.blocking !== false))
      ) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32602, message: "Invalid wire contract" },
          }),
        );
        return;
      }
      contextId = rpc.params.message?.contextId ?? contextId;
      const task = {
        id: taskId,
        contextId,
        status: { state: legacy ? "completed" : "TASK_STATE_COMPLETED" },
        artifacts: [{ parts: [{ text: "Synthetic HTTP answer" }] }],
        ...(rpc.method === expectedRead && rpc.params.historyLength !== 0
          ? { history: "h".repeat(1024 * 1024 + 1) }
          : {}),
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result:
            rpc.method === expectedSend ? (legacy ? { ...task, kind: "task" } : { task }) : task,
        }),
      );
    };
    const peer = createServer((req, res) => {
      void handleRequest(req, res).catch((error: unknown) => {
        res.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    });
    await new Promise<void>((resolve, reject) => {
      peer.once("error", reject);
      peer.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = peer.address();
      if (!address || typeof address === "string") {
        throw new Error("HTTP peer did not bind a TCP port");
      }
      endpoint = `http://127.0.0.1:${address.port}/a2a`;
      const cfg = {
        channels: {
          a2a: {
            enabled: true,
            peers: {
              peer: {
                token: "fixture-inbound",
                outboundToken: "fixture-outbound",
                url: endpoint,
                ...(pinned ? { outboundProtocolVersion: pinnedVersion } : {}),
              },
            },
          },
        },
      };
      const send = { ...f.context, cfg };
      const read = { ...f.readContext, cfg };
      if (ambiguousRejection) {
        await expect(sendThroughCore(send)).rejects.toThrow("Method not found");
        expect(requests.map(({ method, version }) => ({ method, version }))).toEqual([
          pinned || advertisedLegacy
            ? { method: "message/send", version: "0.3" }
            : { method: "SendMessage", version: "1.0" },
        ]);
        expect(cardRequests).toHaveLength(pinned ? 0 : 1);
        await expect(dispatchChannelMessageAction(read)).rejects.toThrow(/receipt/i);
        expect(requests).toHaveLength(1);
        expect(cardRequests).toHaveLength(pinned ? 0 : 1);
        return;
      }
      await expect(sendThroughCore(send)).resolves.toMatchObject({
        details: { messageId: taskId, taskId, readAvailable: true },
      });
      cardOffline = true;
      await expect(dispatchChannelMessageAction(read)).resolves.toMatchObject({
        details: { terminal: true, text: "Synthetic HTTP answer" },
      });
      cardOffline = false;
      await expect(
        dispatchChannelMessageAction({ ...read, sessionKey: "agent:main:other" }),
      ).rejects.toThrow("exact agent/session");
      const expected = legacy
        ? protocol === "legacy" || protocol.endsWith("-correlated")
          ? ["SendMessage", "message/send", "tasks/get"]
          : ["message/send", "tasks/get"]
        : ["SendMessage", "GetTask"];
      expect(requests.map((request) => request.method)).toEqual(expected);
      expect(requests.map((request) => request.version)).toEqual(
        expected.map((method) =>
          method === "message/send" || method === "tasks/get" ? "0.3" : "1.0",
        ),
      );
      if (expected.length === 3) {
        expect(requests[0]?.id).not.toBe(requests[1]?.id);
        expect(requests[0]?.messageId).toEqual(expect.any(String));
        expect(requests[1]?.messageId).toBe(requests[0]?.messageId);
      }
      const anonymousCardRequest = {
        path: "/.well-known/agent-card.json",
        authorization: undefined,
        cookie: undefined,
      };
      expect(cardRequests).toEqual(pinned ? [] : [anonymousCardRequest]);
      expect(
        requests
          .filter((request) => request.method === "GetTask" || request.method === "tasks/get")
          .every((request) => request.historyLength === 0),
      ).toBe(true);
      await expect(
        sendThroughCore({ ...send, sessionKey: "agent:main:other" }),
      ).resolves.toMatchObject({ details: { readAvailable: false } });
      await expect(dispatchChannelMessageAction(read)).rejects.toThrow("exact agent/session");
      expect(requests.map((request) => request.method)).toEqual([
        ...expected,
        ...expected.filter((method) => method === "SendMessage" || method === "message/send"),
      ]);
      expect(cardRequests).toEqual(pinned ? [] : [anonymousCardRequest, anonymousCardRequest]);
    } finally {
      peer.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        peer.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    }
  });

  it.each(["peer-task", "", " ", "unknown", "  UNKNOWN ", "skipped", "suppressed"])(
    "settles an accepted send with task ID %j when the caller closes after peer acceptance",
    async (taskId) => {
      const f = fixture(taskId);
      let callerOpen = true;
      const original = f.fetch.getMockImplementation()!;
      f.fetch.mockImplementationOnce(async (...args) => {
        const response = await original(...args);
        callerOpen = false;
        return response;
      });

      const result = await runMessageAction({
        cfg: f.context.cfg,
        action: "send",
        params: { channel: "a2a", target: "peer", message: "Synthetic request" },
        agentId: f.context.agentId ?? undefined,
        sessionKey: f.context.sessionKey ?? undefined,
        sessionId: f.context.sessionId ?? undefined,
        messageActionSource:
          f.context.agentId && f.context.sessionKey && f.context.sessionId
            ? {
                agentId: f.context.agentId,
                sessionKey: f.context.sessionKey,
                sessionId: f.context.sessionId,
                sessionLifecycleRevision: f.context.sessionLifecycleRevision,
              }
            : undefined,
        defaultAccountId: "default",
        gatewayOwnedDelivery: true,
        skipQueue: true,
        messageActionAuthorization: {
          requesterAccountId: f.context.requesterAccountId ?? undefined,
          toolContext: f.context.toolContext,
        },
        assertDirectAdapterHandoff: () => {
          if (!callerOpen) {
            throw new Error("synthetic caller closed");
          }
        },
      });

      expect(result).toMatchObject({
        kind: "send",
        handledBy: "core",
        payload: {
          taskId,
          readAvailable: taskId.length > 0,
          result: { meta: { taskId, readAvailable: taskId.length > 0 } },
        },
      });
      if (result.kind !== "send") {
        throw new Error("expected a send result");
      }
      const payload = result.payload as { result: { messageId: string; meta: { taskId: string } } };
      const request = JSON.parse(requestBodyText(f.fetch.mock.calls[0]?.[1]?.body)) as {
        params: { message: { messageId: string } };
      };
      expect(payload.result.messageId).toBe(
        taskId === "peer-task" ? taskId : request.params.message.messageId,
      );
      expect(f.methods).toEqual(["SendMessage"]);
    },
  );

  it.each([
    { label: "512 bytes", contextId: "c".repeat(512), readable: true },
    { label: "513 bytes", contextId: "c".repeat(513), readable: false },
    { label: "4096 bytes", contextId: "c".repeat(4096), readable: false },
    { label: "number", contextId: 42, readable: false },
    { label: "null", contextId: null, readable: false },
  ])(
    "keeps accepted sends and bounds peer contexts ($label) in both host results",
    async ({ contextId, readable }) => {
      const f = fixture("accepted-task");
      f.fetch.mockImplementationOnce(async (_url, init) => {
        const { id } = JSON.parse(requestBodyText(init?.body)) as { id: string };
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { task: { id: "accepted-task", contextId } },
        });
      });

      const { result, details } = await sendThroughCore(f.context);
      const accepted = { taskId: "accepted-task", readAvailable: readable };
      expect(result.payload).toMatchObject({ ...accepted, result: { meta: accepted } });
      expect(details.messageId).toBe("accepted-task");
      if (readable) {
        expect(result.payload).toMatchObject({ contextId, result: { meta: { contextId } } });
      } else {
        expect(result.payload).not.toHaveProperty("contextId");
        expect(result.payload).not.toHaveProperty("result.meta.contextId");
        if (typeof contextId === "string") {
          expect(JSON.stringify(result)).not.toContain(contextId);
        }
        await expect(dispatchChannelMessageAction(f.readContext)).rejects.toThrow(/receipt/i);
      }
      expect(f.fetch).toHaveBeenCalledOnce();
    },
  );

  it("does not expose a native send handler that bypasses core delivery", async () => {
    const f = fixture();
    await expect(dispatchChannelMessageAction(f.context)).resolves.toBeNull();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("refuses required delivery before peer I/O", async () => {
    const f = fixture();
    await expect(
      sendThroughCore({
        ...f.context,
        params: { ...f.context.params, bestEffort: false },
      }),
    ).rejects.toThrow(/durable|reconciliation/i);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
    await expect(dispatchChannelMessageAction(f.readContext)).rejects.toThrow(
      "SendMessage receipt",
    );
  });

  it("does not mint a receipt for a dry run or a receiptless sender", async () => {
    const f = fixture();
    const dry = await sendThroughCore({ ...f.context, dryRun: true });
    expect(dry.result.payload).toMatchObject({ dryRun: true });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
    const sent = await sendThroughCore({ ...f.context, sessionId: undefined });
    expect(sent.details).toMatchObject({ readAvailable: false });
    await expect(dispatchChannelMessageAction(f.readContext)).rejects.toThrow(
      "SendMessage receipt",
    );
    expect(f.methods).toEqual(["SendMessage"]);
  });

  it("delivers a complete but unattested sender tuple without granting or retaining read authority", async () => {
    const f = fixture();
    await expect(sendThroughCore(f.context)).resolves.toMatchObject({
      details: { readAvailable: true },
    });
    await expect(sendThroughCore(f.context, false)).resolves.toMatchObject({
      details: { readAvailable: false },
    });
    await expect(dispatchChannelMessageAction(f.readContext)).rejects.toThrow(
      "SendMessage receipt",
    );
    expect(f.methods).toEqual(["SendMessage", "SendMessage"]);
  });

  it("honors message_sending cancellation before A2A I/O and does not grant a receipt", async () => {
    const f = fixture();
    const hook = vi.fn(() => ({ cancel: true }));
    f.addSendingHook(hook);
    const sent = await sendThroughCore(f.context);
    expect(hook).toHaveBeenCalledOnce();
    expect(sent.result.payload).toMatchObject({
      deliveryStatus: "suppressed",
      suppressionReason: "cancelled_by_message_sending_hook",
    });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
    await expect(dispatchChannelMessageAction(f.readContext)).rejects.toThrow(
      "SendMessage receipt",
    );
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("sends only the hook-rewritten text and grants the originating session a receipt", async () => {
    const f = fixture();
    const hook = vi.fn(() => ({ content: "Redacted request" }));
    f.addSendingHook(hook);
    const sent = await sendThroughCore(f.context);
    expect(hook).toHaveBeenCalledOnce();
    expect(sent.details).toMatchObject({ readAvailable: true });
    expect(f.fetch).toHaveBeenCalledOnce();
    const rpc = JSON.parse(requestBodyText(f.fetch.mock.calls[0]?.[1]?.body)) as {
      params: { message: { parts: { text: string }[] } };
    };
    expect(rpc.params.message.parts).toEqual([{ text: "Redacted request" }]);
    await expect(dispatchChannelMessageAction(f.readContext)).resolves.toMatchObject({
      details: { state: "working" },
    });
    await expect(
      dispatchChannelMessageAction({ ...f.readContext, sessionLifecycleRevision: "after-reset" }),
    ).rejects.toThrow("exact agent/session");
    await expect(
      dispatchChannelMessageAction({ ...f.readContext, sessionId: "different-session" }),
    ).rejects.toThrow("exact agent/session");
    expect(f.methods).toEqual(["SendMessage", "GetTask"]);
  });

  it("allows the originating cross-channel session, not a guessed task ID in another session", async () => {
    const f = fixture();
    await expect(sendThroughCore(f.context)).resolves.toMatchObject({
      details: { readAvailable: true },
    });
    await expect(dispatchChannelMessageAction(f.readContext)).resolves.toMatchObject({
      details: { state: "working", terminal: false },
    });
    f.complete();
    await expect(dispatchChannelMessageAction(f.readContext)).resolves.toMatchObject({
      details: {
        state: "completed",
        terminal: true,
        text: expect.stringContaining("Synthetic answer"),
      },
    });
    await expect(
      dispatchChannelMessageAction({
        ...f.readContext,
        sessionKey: "agent:main:other",
        params: {
          ...f.readContext.params,
          sessionKey: f.context.sessionKey,
          sessionId: f.context.sessionId,
          conversationReadOrigin: "direct-operator",
        },
      }),
    ).rejects.toThrow("exact agent/session");
    expect(f.methods).toEqual(["SendMessage", "GetTask", "GetTask"]);
  });

  it.each([
    { sessionKey: "agent:main:telegram:group:other" },
    { sessionId: "another-incarnation" },
    { agentId: "another-agent" },
    { accountId: "another-account" },
    { params: { to: "other" } },
  ])("denies another source or configured peer through host admission: %j", async (overrides) => {
    const f = fixture();
    await sendThroughCore(f.context);
    f.fetch.mockClear();
    f.cardFetch.mockClear();
    await expect(
      dispatchChannelMessageAction({
        ...f.readContext,
        ...overrides,
        params: { ...f.readContext.params, ...overrides.params },
      }),
    ).rejects.toThrow(/exact agent\/session|default account/);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("refuses a read after the admitting plugin is revoked while provider I/O is pending", async () => {
    const f = fixture();
    await sendThroughCore(f.context);
    const started = createDeferred();
    const release = createDeferred();
    const original = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementationOnce(async (...args) => {
      started.resolve(undefined);
      await release.promise;
      return await original(...args);
    });
    const read = dispatchChannelMessageAction(f.readContext);
    await awaitGateBeforeSettlement(started.promise, read, "read settled before provider I/O");
    revokePluginRecord(f.registry, f.record);
    release.resolve(undefined);
    await expect(read).rejects.toThrow(
      "Plugin a2a was reloaded during the read. Retry the action.",
    );
  });

  it("keeps a timed-out read on the original task without sending another message", async () => {
    const f = fixture();
    await sendThroughCore(f.context);
    f.fetch.mockRejectedValueOnce(new DOMException("Synthetic read timeout", "TimeoutError"));
    await expect(dispatchChannelMessageAction(f.readContext)).rejects.toThrow(
      "Synthetic read timeout",
    );
    f.complete();
    await expect(dispatchChannelMessageAction(f.readContext)).resolves.toMatchObject({
      details: {
        state: "completed",
        terminal: true,
        text: expect.stringContaining("Synthetic answer"),
      },
    });
    const requests = f.fetch.mock.calls.map(
      ([, init]) =>
        JSON.parse(requestBodyText(init?.body)) as {
          method: string;
          params: { id?: string };
        },
    );
    expect(requests.map((rpc) => rpc.method)).toEqual(["SendMessage", "GetTask", "GetTask"]);
    expect(requests[1]!.params.id).toBe(requests[2]!.params.id);
  });

  it("rejects an unknown peer or task before any I/O without falling back to send", async () => {
    const f = fixture();
    await sendThroughCore(f.context);
    f.fetch.mockClear();
    f.cardFetch.mockClear();
    for (const params of [
      { to: "unknown-peer", messageId: f.readContext.params.messageId },
      { to: "peer", messageId: "unknown-task" },
    ]) {
      await expect(dispatchChannelMessageAction({ ...f.readContext, params })).rejects.toThrow();
    }
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.cardFetch).not.toHaveBeenCalled();
  });

  it("permits explicit host-attested operator reconciliation without a sender receipt", async () => {
    const f = fixture();
    // The operator's host context, not a params field, supplies this authority.
    await expect(
      dispatchChannelMessageAction({
        ...f.readContext,
        conversationReadOrigin: "direct-operator",
        sessionKey: undefined,
        sessionId: undefined,
      }),
    ).resolves.toMatchObject({ details: { state: "working" } });
    expect(f.methods).toEqual(["GetTask"]);
  });
});
