import { EventEmitter, once } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../../../packages/gateway-protocol/src/client-info.js";
import { createOperationalRunInstanceRef } from "../../../agents/admitted-run-context.js";
import {
  getActiveDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import {
  getActiveGatewayRootWorkCount,
  tryBeginGatewayRootWorkAdmission,
} from "../../../process/gateway-work-admission.js";
import { createDeferredCore, type Deferred } from "../../../shared/deferred.js";
import { acquireTestPortBlock } from "../../../test-utils/port-claims.js";
import type { AgentRuntimeIdentity } from "../../agent-runtime-identity-token.js";
import { createPluginGatewayMethodDescriptor } from "../../methods/descriptor.js";
import {
  connectOk,
  installGatewayTestHooks,
  onceMessage,
  startTestGatewayServer,
  trackConnectChallengeNonce,
} from "../../test-helpers.js";
import {
  resetTestPluginRegistry,
  setTestPluginRegistry,
} from "../../test-helpers.plugin-registry.js";
import type { GatewayWsClient } from "../ws-types.js";
import { createRequestGate } from "./authenticated-request-dispatch.fixtures.test-support.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
  requestFrame,
} from "./authenticated-request-dispatch.test-support.js";
import type { GatewayWsMessageHandlerParams } from "./message-handler-types.js";

const TRACEPARENTS = {
  first: "00-11111111111111111111111111111111-1111111111111111-01",
  second: "00-22222222222222222222222222222222-2222222222222222-00",
} as const;
const CLIENTS = {
  ui: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: GATEWAY_CLIENT_MODES.UI },
  cli: { id: GATEWAY_CLIENT_IDS.CLI, mode: GATEWAY_CLIENT_MODES.CLI },
};
type TraceObservation = {
  before: DiagnosticTraceContext | undefined;
  after?: DiagnosticTraceContext;
};
type Handler = NonNullable<GatewayWsMessageHandlerParams["extraHandlers"][string]>;
const traceRequest = (id: string, traceparent?: string, method = "test.trace") => ({
  ...requestFrame(id, method),
  ...(traceparent ? { traceparent } : {}),
});

installGatewayTestHooks({ scope: "suite" });

function createClient(): GatewayWsClient {
  return createOperatorWsClient({ connId: "conn-trace-test" });
}

function createTestAgentRuntimeIdentity(runId: string): AgentRuntimeIdentity {
  const operationalRunInstance = createOperationalRunInstanceRef(runId);
  return {
    kind: "agentRuntime",
    agentId: "main",
    sessionKey: "agent:main:test",
    operationalRunInstance,
    delegatedAuthority: {
      kind: "local",
      operationalRunInstance,
      lifecycleGeneration: `generation-${runId}`,
      claimId: `claim-${runId}`,
    },
  };
}

function createDispatcher(handler: Handler, context: Record<string, unknown> = {}) {
  return createDispatchTestHarness({
    connId: "conn-trace-test",
    extraHandlers: { "test.trace": handler },
    buildRequestContext: () => ({ getRuntimeConfig: () => ({}), ...context }),
  });
}

function createAuthorityScenario(change: string, handler: Handler) {
  let generation = "current";
  const client = createClient();
  if (change === "shared-auth") {
    client.usesSharedGatewayAuth = true;
    client.sharedGatewaySessionGeneration = generation;
  }
  return {
    client,
    harness: createDispatchTestHarness({
      extraHandlers: { "test.trace": handler },
      getRequiredSharedGatewaySessionGeneration: () => generation,
    }),
    revoke(this: void) {
      if (change === "shared-auth") {
        generation = "rotated";
      } else {
        Object.assign(client, { invalidated: true, invalidatedReason: "device-token-revoked" });
      }
    },
  };
}

function expectAuthorityClosed(
  harness: ReturnType<typeof createDispatchTestHarness>,
  id: string,
  reason: string,
) {
  expect(harness.close).toHaveBeenCalledWith(4001, reason);
  expect(harness.send).not.toHaveBeenCalledWith(expect.objectContaining({ id, ok: true }));
}

async function warmDispatcher(
  harness: ReturnType<typeof createDispatchTestHarness>,
  client: GatewayWsClient,
): Promise<void> {
  await harness.dispatcher.dispatch(traceRequest("warmup"), client);
  await harness.awaitResponseFrame("warmup");
}

async function openAuthenticatedTraceSocket(port: number, token: string, traceparent: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  trackConnectChallengeNonce(ws);
  await once(ws, "open");
  try {
    await connectOk(ws, { token, traceparent });
    return ws;
  } catch (error) {
    ws.terminate();
    throw error;
  }
}

async function sendTraceRequest(
  ws: WebSocket,
  id: string,
  traceparent?: string,
  method = "test.trace",
): Promise<{ ok: boolean; error?: unknown }> {
  const response = onceMessage<{ type: "res"; id: string; ok: boolean; error?: unknown }>(
    ws,
    (value) => value.type === "res" && value.id === id,
  );
  ws.send(JSON.stringify(traceRequest(id, traceparent, method)));
  return await response;
}

async function startTraceServer(method: string, handler: Handler) {
  const registry = createEmptyPluginRegistry();
  registry.gatewayHandlers[method] = handler;
  registry.gatewayMethodDescriptors.push(
    createPluginGatewayMethodDescriptor({
      pluginId: "request-dispatch-proof",
      name: method,
      handler,
    }),
  );
  setTestPluginRegistry(registry);
  const token = "gateway-request-trace-test-token";
  const portClaim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
  const server = await startTestGatewayServer(portClaim, {
    auth: { mode: "token", token },
    bind: "loopback",
    controlUiEnabled: false,
  });
  return {
    server,
    port: portClaim.port,
    token,
    connect: (connectTraceparent: string) =>
      openAuthenticatedTraceSocket(portClaim.port, token, connectTraceparent),
  };
}

describe("authenticated WebSocket request trace dispatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { stage: "before dispatch", admitted: false },
    { stage: "before response", admitted: true },
  ] as const)("checks runtime authority once $stage", async ({ stage, admitted }) => {
    let authorityActive = admitted;
    const gate = createRequestGate();
    const handler = vi.fn(async ({ respond }) => {
      await gate.wait();
      respond(true, { exposed: true }, undefined);
    });
    const validateAgentRuntimeApprovalAuthority = vi.fn(() => authorityActive);
    const harness = createDispatcher(handler, { validateAgentRuntimeApprovalAuthority });
    const client = createClient();
    const agentRuntimeIdentity = createTestAgentRuntimeIdentity(stage);
    client.internal = { agentRuntimeIdentity };
    const dispatch = harness.dispatcher.dispatch(traceRequest(stage), client);
    try {
      if (admitted) {
        await gate.entered;
        expect(handler).toHaveBeenCalledOnce();
        authorityActive = false;
      }
    } finally {
      gate.release();
      await dispatch;
    }

    const response = admitted
      ? { id: stage, ok: true, payload: { exposed: true } }
      : {
          id: stage,
          ok: false,
          error: expect.objectContaining({
            message:
              "This agent run has ended, so it cannot start new Gateway requests. Start a new turn to retry.",
          }),
        };
    expect(await harness.awaitResponseFrame(stage)).toMatchObject(response);
    expect(harness.send).toHaveBeenCalledWith(expect.objectContaining(response));
    expect(harness.close).not.toHaveBeenCalled();
    expect(validateAgentRuntimeApprovalAuthority).toHaveBeenCalledWith(agentRuntimeIdentity);
    if (!admitted) {
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it.each([
    { change: "shared-auth", closeReason: "gateway auth changed" },
    { change: "invalidated", closeReason: "client invalidated: device-token-revoked" },
  ] as const)("revalidates $change authority after waiting to start", async (testCase) => {
    let pendingStarted = false;
    const { client, harness, revoke } = createAuthorityScenario(
      testCase.change,
      ({ req, respond }) => {
        pendingStarted ||= req.id === "pending";
        respond(true, { completed: req.id });
      },
    );
    await warmDispatcher(harness, client);
    const dispatch = harness.dispatcher.dispatch(traceRequest("pending"), client);
    expect(pendingStarted).toBe(false);
    revoke();
    await dispatch;
    expect(pendingStarted).toBe(false);
    expectAuthorityClosed(harness, "pending", testCase.closeReason);
  });

  it.each([
    { change: "shared-auth", closeReason: "gateway auth changed" },
    { change: "invalidated", closeReason: "client invalidated: device-token-revoked" },
  ] as const)("exposes live $change authority to an active handler", async (testCase) => {
    let observedAuthority: boolean | undefined;
    const gate = createRequestGate();
    const handler: Handler = async ({ hasCurrentClientAuthority }) => {
      await gate.wait();
      observedAuthority = hasCurrentClientAuthority?.();
    };
    const { client, harness, revoke } = createAuthorityScenario(testCase.change, handler);
    const dispatch = harness.dispatcher.dispatch(traceRequest("active"), client);
    await gate.during(dispatch, revoke);
    expect(observedAuthority).toBe(false);
    expectAuthorityClosed(harness, "active", testCase.closeReason);
  });

  it.each([
    ["ordinary UI node invocation", "node.invoke", CLIENTS.ui, false],
    ["CLI node invocation", "node.invoke", CLIENTS.cli, true],
    ["session companion ask", "sessions.companion.ask", CLIENTS.ui, true],
  ] as const)(
    "preserves pending %s disconnect policy",
    async (_label, method, clientInfo, cancel) => {
      const socket = new EventEmitter();
      let disconnected = false;
      let pendingStarted = false;
      let pendingSignal: AbortSignal | undefined;
      const handler: Handler = ({ req, respond, signal }) => {
        if (req.id === "pending") {
          pendingStarted = true;
          pendingSignal = signal;
        }
        respond(true, { completed: req.id });
      };
      const client = createOperatorWsClient({ socket, clientInfo });
      const harness = createDispatchTestHarness({
        isClosed: () => disconnected,
        extraHandlers: { "test.trace": handler, [method]: handler },
      });
      await warmDispatcher(harness, client);
      const dispatch = harness.dispatcher.dispatch(
        traceRequest("pending", undefined, method),
        client,
      );
      expect(pendingStarted).toBe(false);
      disconnected = true;
      socket.emit("close", 1000, Buffer.alloc(0));

      await dispatch;
      expect(pendingStarted).toBe(!cancel);
      if (!cancel) {
        expect(await harness.awaitResponseFrame("pending")).toMatchObject({ ok: true });
        expect(pendingSignal).toBeUndefined();
      } else {
        expect(harness.send).not.toHaveBeenCalledWith(expect.objectContaining({ id: "pending" }));
      }
      expect(socket.listenerCount("close")).toBe(0);
    },
  );

  it.each([
    ["ollama.pull.start", { provider: "llmman" }, true],
    ["worktrees.restore", { id: "work" }, true],
    ["sessions.companion.ask", { sessionKey: "demo", question: "Are we ready?" }, true],
    ["wizard.next", { sessionId: "setup" }, true],
    ["web.login.wait", { channel: "whatsapp", timeoutMs: 180_000 }, true],
    ["openclaw.setup.verify", {}, true],
    ["openclaw.chat", { message: "Hello" }, true],
    ["openclaw.setup.activate", { provider: "local" }, true],
    ["openclaw.setup.auto", {}, true],
    ["sessions.dispatch", { key: "demo", target: { kind: "profile", profileId: "demo" } }, true],
    ["sessions.move", { key: "demo", target: { kind: "gateway" } }, true],
    ["sessions.reclaim", { key: "demo" }, true],
    ["environments.adoptSuggestedProfile", { id: "demo" }, true],
    ["sessions.compact", { key: "agent:main:main" }, true],
    ["sessions.compact", { key: "agent:main:main", maxLines: 20 }, false],
    ["skills.install", { name: "example", installId: "local" }, true],
    ["plugins.install", { spec: "example" }, true],
    ["browser.request", { target: "host", method: "POST", path: "/dashboard" }, true],
    [
      "browser.dashboard.request",
      { method: "POST", path: "/dashboard", body: { resume: true } },
      true,
    ],
    ["talk.session.close", { sessionId: "demo" }, true],
    ["agent.wait", { runId: "demo", timeoutMs: 120_000 }, true],
    ["question.waitAnswer", { id: "demo" }, true],
    ["exec.approval.waitDecision", { id: "demo" }, true],
    ["plugin.approval.waitDecision", { id: "demo" }, true],
    ["device.scopes.waitUpgrade", { requestId: "demo" }, true],
    ["terminal.upload", { sessionId: "demo", name: "example.txt", contentBase64: "YQ==" }, true],
    ["tts.speak", { text: "Hello" }, true],
    ["update.report", { action: "submit", attemptId: "demo", previewDigest: "test" }, true],
    ["update.report", { action: "preview" }, false],
    ["agents.avatar.generate", { agentId: "main", prompt: "A lighthouse" }, true],
    ["projects.add", { gitUrl: "https://example.test/team/demo.git" }, true],
    ["projects.add", { path: "demo" }, false],
    ["browser.request", { method: "POST", path: "/download" }, true],
    ["browser.dashboard.request", { method: "POST", path: "/download" }, true],
    ["browser.request", { method: "GET", path: "/tabs" }, false],
    ["browser.request", { method: "GET", path: "/dashboard" }, false],
    ["browser.dashboard.request", { method: "DELETE", path: "/dashboard" }, false],
    ["talk.session.close", { sessionId: "demo", discard: true }, false],
    ["agent.wait", { runId: "demo" }, false],
    ["agent.wait", { runId: "demo", timeoutMs: 30_000 }, false],
    ["question.waitAnswer", { id: "demo", timeoutMs: 5_000 }, false],
    ["talk.session.close", { sessionId: "demo", disposition: "detach" }, false],
    ["test.trace", {}, false],
  ] as const)(
    "limits intermediate responses to opted-in long operations: %s %j",
    async (method, params, long) => {
      for (const supports of [false, true]) {
        const client = createOperatorWsClient({
          socket: new EventEmitter(),
          clientInfo: CLIENTS.ui,
        });
        if (supports) {
          client.connect.caps = [
            "long-operation-receipts-v1",
            ...(method === "tts.speak" ? ["tts-speak-receipts-v1"] : []),
          ];
        }
        const gate = createRequestGate();
        const handler: Handler = async ({ respond }) => {
          await gate.wait();
          respond(true, { done: true });
        };
        const { dispatcher, send } = createDispatchTestHarness({
          extraHandlers: { [method]: handler },
        });
        const running = dispatcher.dispatch(requestFrame("job", method, params), client);
        await gate.during(running, () => {
          const expectsReceipt = long && supports;
          expect(send).toHaveBeenCalledTimes(expectsReceipt ? 1 : 0);
          if (expectsReceipt) {
            expect(send).toHaveBeenCalledWith(
              expect.objectContaining({
                type: "res",
                id: "job",
                ok: true,
                payload: { status: "accepted" },
              }),
            );
          }
        });
        expect(send).toHaveBeenCalledTimes(long && supports ? 2 : 1);
        expect(send).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: "job", ok: true, payload: { done: true } }),
        );
      }
    },
  );

  it("reports a handler error after accepting an opted-in long request", async () => {
    const client = createOperatorWsClient({ socket: new EventEmitter(), clientInfo: CLIENTS.ui });
    client.connect.caps = ["long-operation-receipts-v1"];
    const failure = { code: "UNAVAILABLE", message: "No answer" };
    const { dispatcher, send } = createDispatchTestHarness({
      extraHandlers: {
        "sessions.companion.ask": ({ respond }) => respond(false, undefined, failure),
      },
    });
    await dispatcher.dispatch(
      requestFrame("job", "sessions.companion.ask", {
        sessionKey: "demo",
        question: "Are we ready?",
      }),
      client,
    );
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: "job", ok: true, payload: { status: "accepted" } }),
    );
    expect(send).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: "job", ok: false, error: failure }),
    );
  });

  it("prepares the expected profile inside the request trace that reaches the handler", async () => {
    let profileTrace: DiagnosticTraceContext | undefined;
    let handlerTrace: DiagnosticTraceContext | undefined;
    const harness = createDispatcher(({ respond }) => {
      handlerTrace = getActiveDiagnosticTraceContext();
      respond(true, {}, undefined);
    });
    const client = createClient();
    client.authenticatedGitHubIdentitySync = async () => {
      profileTrace ??= getActiveDiagnosticTraceContext() ?? { traceId: "none" };
      throw new Error("profile catalog unavailable");
    };
    await harness.dispatcher.dispatch(
      { ...traceRequest("profile", TRACEPARENTS.first), expectedProfileId: "profile-1" },
      client,
    );

    expect(profileTrace?.traceId).toBe("11111111111111111111111111111111");
    expect(profileTrace?.parentSpanId).toBe("1111111111111111");
    if (handlerTrace) {
      expect(handlerTrace.spanId).toBe(profileTrace?.spanId);
    }
  });

  it("gives concurrent requests their own root admission", async () => {
    const gate = createRequestGate();
    const bothObserved = createDeferredCore();
    let entered = 0;
    const { dispatcher } = createDispatcher(async () => {
      if (++entered === 2) {
        bothObserved.resolve();
      }
      await gate.wait();
    });
    const client = createClient();

    const parent = tryBeginGatewayRootWorkAdmission();
    if (!parent) {
      throw new Error("expected open parent work admission");
    }
    const dispatches = parent.run(() =>
      Promise.all(["first", "second"].map((id) => dispatcher.dispatch(traceRequest(id), client))),
    );
    try {
      await bothObserved.promise;
      expect(getActiveGatewayRootWorkCount()).toBe(3);
    } finally {
      gate.release();
      parent.release();
      await dispatches;
    }
  });

  it("preserves request isolation through a real authenticated WebSocket session", async () => {
    const observed = new Map<string, TraceObservation>();
    const bothConcurrentObserved = createDeferredCore();
    let requestBarrier: Deferred | undefined;
    const { server, connect } = await startTraceServer("test.trace", async ({ req, respond }) => {
      const observation: TraceObservation = { before: getActiveDiagnosticTraceContext() };
      observed.set(req.id, observation);
      if (observed.has("concurrent-first") && observed.has("concurrent-second")) {
        bothConcurrentObserved.resolve();
      }
      await requestBarrier?.promise;
      observation.after = getActiveDiagnosticTraceContext();
      respond(true, { traced: true });
    });
    let ws: WebSocket | undefined;
    try {
      ws = await connect(TRACEPARENTS.first);

      await expect(sendTraceRequest(ws, "untraced-after-connect")).resolves.toMatchObject({
        ok: true,
      });
      const afterConnect = observed.get("untraced-after-connect")?.before;
      expect(afterConnect).toBeDefined();
      expect(afterConnect?.traceId).not.toBe("11111111111111111111111111111111");

      requestBarrier = createDeferredCore();
      const first = sendTraceRequest(ws, "concurrent-first", TRACEPARENTS.first);
      const second = sendTraceRequest(ws, "concurrent-second", TRACEPARENTS.second);
      await bothConcurrentObserved.promise;
      requestBarrier.resolve();
      await expect(Promise.all([first, second])).resolves.toMatchObject([
        { ok: true },
        { ok: true },
      ]);

      const firstObservation = observed.get("concurrent-first");
      const secondObservation = observed.get("concurrent-second");
      expect(firstObservation?.before).toMatchObject({
        traceId: "11111111111111111111111111111111",
        parentSpanId: "1111111111111111",
        traceFlags: "01",
      });
      expect(secondObservation?.before).toMatchObject({
        traceId: "22222222222222222222222222222222",
        parentSpanId: "2222222222222222",
        traceFlags: "00",
      });
      expect(firstObservation?.before?.spanId).not.toBe("1111111111111111");
      expect(firstObservation?.after).toEqual(firstObservation?.before);
      expect(secondObservation?.after).toEqual(secondObservation?.before);
    } finally {
      ws?.terminate();
      await server.close();
      resetTestPluginRegistry();
    }
  });

  it("negotiates model pull receipts per socket and still delivers the final response", async () => {
    const cap = "long-operation-receipts-v1";
    const method = "ollama.pull.start";
    const { server, port, token } = await startTraceServer(method, ({ respond }) => {
      respond(true, { outcome: "succeeded" });
    });
    try {
      for (const offered of [true, false]) {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        trackConnectChallengeNonce(ws);
        try {
          await once(ws, "open");
          const hello = await connectOk(ws, { token, caps: offered ? [cap] : [] });
          expect(hello).toMatchObject({
            features: {
              capabilities: offered
                ? expect.arrayContaining([cap])
                : expect.not.arrayContaining([cap]),
            },
          });
          const frames: unknown[] = [];
          const finished = onceMessage<{
            type: string;
            id: string;
            ok: boolean;
            payload?: { outcome?: string };
          }>(ws, (frame) => {
            if (frame.type !== "res" || frame.id !== "pull") {
              return false;
            }
            frames.push({ ok: frame.ok, payload: frame.payload });
            return frame.payload?.outcome === "succeeded";
          });
          ws.send(
            JSON.stringify(
              requestFrame("pull", method, {
                pullId: "example",
                provider: "ollama",
                model: "test",
              }),
            ),
          );
          await finished;
          expect(frames).toEqual([
            ...(offered ? [{ ok: true, payload: { status: "accepted" } }] : []),
            { ok: true, payload: { outcome: "succeeded" } },
          ]);
        } finally {
          ws.terminate();
        }
      }
    } finally {
      await server.close();
      resetTestPluginRegistry();
    }
  });

  it("sends a tts.speak receipt only to clients that opt in to speech receipts", async () => {
    const receiptCases: Array<{ caps: string[]; speechOptIn: boolean }> = [
      { caps: ["long-operation-receipts-v1"], speechOptIn: false },
      { caps: ["long-operation-receipts-v1", "tts-speak-receipts-v1"], speechOptIn: true },
    ];
    for (const { caps, speechOptIn } of receiptCases) {
      const client = createOperatorWsClient({
        socket: new EventEmitter(),
        clientInfo: CLIENTS.ui,
      });
      client.connect.caps = [...caps];
      const gate = createRequestGate();
      const { dispatcher, send } = createDispatchTestHarness({
        extraHandlers: {
          "tts.speak": async ({ respond }) => {
            await gate.wait();
            respond(true, { audioBase64: "YQ==", mimeType: "audio/mpeg" });
          },
        },
      });
      const running = dispatcher.dispatch(
        requestFrame("speak", "tts.speak", { text: "Hello" }),
        client,
      );
      await gate.during(running, () => {
        expect(send).toHaveBeenCalledTimes(speechOptIn ? 1 : 0);
        if (speechOptIn) {
          expect(send).toHaveBeenCalledWith(
            expect.objectContaining({
              id: "speak",
              ok: true,
              payload: { status: "accepted" },
            }),
          );
        }
      });
      expect(send).toHaveBeenCalledTimes(speechOptIn ? 2 : 1);
      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: "speak",
          ok: true,
          payload: { audioBase64: "YQ==", mimeType: "audio/mpeg" },
        }),
      );
    }
  });

  it("echoes the speech receipt capability only when offered", async () => {
    const { server, port, token } = await startTraceServer("test.trace", ({ respond }) => {
      respond(true, {});
    });
    try {
      for (const offered of [false, true]) {
        const caps = offered
          ? ["long-operation-receipts-v1", "tts-speak-receipts-v1"]
          : ["long-operation-receipts-v1"];
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        trackConnectChallengeNonce(ws);
        try {
          await once(ws, "open");
          const hello = await connectOk(ws, { token, caps });
          expect(hello).toMatchObject({
            features: {
              capabilities: offered
                ? expect.arrayContaining(["tts-speak-receipts-v1"])
                : expect.not.arrayContaining(["tts-speak-receipts-v1"]),
            },
          });
        } finally {
          ws.terminate();
        }
      }
    } finally {
      await server.close();
      resetTestPluginRegistry();
    }
  });

  it("resumes projected presence only on a successful reset sent to the current socket", async () => {
    const { clients, dispatcher, send } = createDispatchTestHarness();
    const client = createOperatorWsClient({
      scopes: ["operator.sessions.read"],
      clientInfo: CLIENTS.ui,
    });
    client.connect.caps = ["hello-presence-self", "presence-deltas", "presence-on-demand"];
    client.presenceDeferred = true;
    clients.add(client);
    const snapshot = (id: string) => requestFrame(id, "system-presence", { snapshot: true });
    send.mockReturnValueOnce({ kind: "serialization", error: new Error("synthetic failure") });
    await dispatcher.dispatch(snapshot("failed"), client);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false }));
    expect(client.presenceDeferred).toBe(true);
    const internal = vi.fn(() => ({ kind: "sent" as const }));
    await dispatcher.dispatch(snapshot("internal"), client, undefined, internal);
    expect(internal).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    expect(client.presenceDeferred).toBe(true);
    const writes: Array<(error?: Error) => void> = [];
    send.mockImplementation((_frame, observeWrite) => {
      if (observeWrite) {
        writes.push(observeWrite(200));
      }
      return { kind: "sent" };
    });
    await dispatcher.dispatch(snapshot("queued"), client);
    expect(client.presenceDeferred).toBe(false);
    expect(client.presenceSnapshot).toBeDefined();
    writes.at(-1)?.(new Error("reset write failed"));
    expect(client.presenceDeferred).toBe(true);
    expect(client.presenceSnapshot).toBeUndefined();
    await dispatcher.dispatch(snapshot("retry"), client);
    writes.at(-1)?.();
    expect(client.presenceDeferred).toBe(false);
    const rows = [...client.presenceSnapshot!.rows.values()];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row).not.toHaveProperty("host");
      expect(row).not.toHaveProperty("deviceId");
    }
  });

  it("returns a typed error when a handler response cannot be serialized", async () => {
    let invalidSerializationAttempts = 0;
    let healthySerializationAttempts = 0;
    const { server, connect } = await startTraceServer("test.serialize", ({ req, respond }) => {
      const invalid = req.id === "invalid-payload";
      respond(true, {
        toJSON: () => {
          if (invalid) {
            invalidSerializationAttempts += 1;
            return { value: 1n };
          }
          if (++healthySerializationAttempts > 1) {
            throw new Error("healthy response serialized more than once");
          }
          return { value: 1 };
        },
      });
    });
    let ws: WebSocket | undefined;
    try {
      ws = await connect(TRACEPARENTS.first);
      await expect(
        sendTraceRequest(ws, "invalid-payload", undefined, "test.serialize"),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE", message: "response serialization failed" },
      });
      expect(invalidSerializationAttempts).toBe(1);
      await expect(
        onceMessage(ws, (value) => value.type === "res" && value.id === "invalid-payload", 100),
      ).rejects.toThrow("timeout");

      await expect(
        sendTraceRequest(ws, "healthy-after-error", undefined, "test.serialize"),
      ).resolves.toMatchObject({ ok: true });
      expect(healthySerializationAttempts).toBe(1);
    } finally {
      ws?.terminate();
      await server.close();
      resetTestPluginRegistry();
    }
  });
});
