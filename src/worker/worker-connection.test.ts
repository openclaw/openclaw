import { EventEmitter, once } from "node:events";
import { createServer as createHttpsServer } from "node:https";
import net from "node:net";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getInternalToolExecutionPreparer } from "../../packages/agent-core/src/internal-hooks.js";
import {
  WebSocket,
  WebSocketServer,
} from "../../packages/gateway-client/src/websocket.test-support.js";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import {
  type WorkerConnectParams,
  WorkerConnectRequestFrameSchema,
  WORKER_PROTOCOL_FEATURES,
  WORKER_RPC_SET_VERSION,
  WORKER_PUBLIC_INGRESS_PATH,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type {
  WorkerInferenceEventFrame,
  WorkerInferenceTerminalFrame,
} from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import { wrapToolWithBeforeToolCallHook } from "../agents/agent-tools.before-tool-call.js";
import { PRESENCE_QUERY_TIMEOUT_MS } from "../agents/tools/presence-tool-contract.js";
import { toolSurfaceWithPathScopePolicy } from "./worker-admission-rejection.test-support.js";
import {
  WorkerAdmissionDeadlineExceededError,
  WorkerAdmissionError,
  WorkerConnectionInterruptedError,
  WorkerConnectionStoppedError,
  WorkerFencedError,
  type WorkerConnectionOptions,
} from "./worker-connection-contract.js";
import { WorkerConnectionEndpointError } from "./worker-connection-endpoint.js";
import { WorkerConnectionFrameDispatcher } from "./worker-connection-frames.js";
import { registerWorkerGatewayToolTransportTests } from "./worker-connection-gateway-tools.suite.js";
import { createWorkerConnection, type WorkerConnectionState } from "./worker-connection.js";
import { createWorkerToolAdmission } from "./worker-tool-admission.js";

const FRAME_CONNECT_PARAMS: WorkerConnectParams = {
  minProtocol: 1,
  maxProtocol: 1,
  client: {
    id: GATEWAY_CLIENT_IDS.WORKER,
    version: "listener-isolation-test",
    platform: process.platform,
    mode: GATEWAY_CLIENT_MODES.WORKER,
  },
  role: "worker",
  admission: {
    environmentId: "listener-isolation-test",
    credential: "listener-isolation-credential",
    ownerEpoch: 1,
    rpcSetVersion: WORKER_RPC_SET_VERSION,
    handshake: {
      bundleHash: "a".repeat(64),
      openclawVersion: "listener-isolation-test",
      protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    },
    sessionId: "session-1",
    runId: "run-1",
  },
};

const activeConnections: ReturnType<typeof createWorkerConnection>[] = [];
const servers: WebSocketServer[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(activeConnections.splice(0).map((connection) => connection.stop()));
  await Promise.all(servers.splice(0).map(closeServer));
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function makeConnection(options: Partial<WorkerConnectionOptions> = {}) {
  const connection = createWorkerConnection({
    endpoint: { kind: "unix", socketPath: "/tmp/worker-listener-isolation.sock" },
    connectParams: FRAME_CONNECT_PARAMS,
    ...options,
  });
  activeConnections.push(connection);
  return connection;
}

function reply(socket: WebSocket, id: string, payload: unknown) {
  socket.send(JSON.stringify({ type: "res", id, ok: true, payload }));
}

function sendWorkerHello(
  socket: WebSocket,
  id: string,
  admission: WorkerConnectParams["admission"],
  extra: Record<string, unknown> = {},
) {
  reply(socket, id, {
    type: "worker-hello-ok",
    environmentId: admission.environmentId,
    sessionId: admission.sessionId,
    ownerEpoch: admission.ownerEpoch,
    rpcSetVersion: admission.rpcSetVersion,
    protocolFeatures: [...admission.handshake.protocolFeatures],
    credentialExpiresAtMs: Date.now() + 60_000,
    policy: { heartbeatIntervalMs: 60_000, maxPayload: 25 * 1024 * 1024 },
    ...extra,
  });
}

async function listen() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  servers.push(server);
  return { server, endpoint: await listeningEndpoint(server) };
}

async function listeningEndpoint(server: WebSocketServer | net.Server, secure = false) {
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test gateway did not allocate a TCP port");
  }
  return {
    kind: "websocket" as const,
    url: `${secure ? "wss" : "ws"}://127.0.0.1:${address.port}${WORKER_PUBLIC_INGRESS_PATH}`,
  };
}

function acceptHello(server: WebSocketServer, overrides: Record<string, unknown> = {}) {
  const admitted = createDeferred<WebSocket>();
  server.once("connection", (peer) => {
    peer.once("message", (data) => {
      try {
        const frame: unknown = JSON.parse(rawDataToString(data));
        if (!Value.Check(WorkerConnectRequestFrameSchema, frame)) {
          throw new Error("expected the worker admission request");
        }
        sendWorkerHello(peer, frame.id, FRAME_CONNECT_PARAMS.admission, overrides);
        admitted.resolve(peer);
      } catch (error) {
        admitted.reject(error);
      }
    });
  });
  return admitted.promise;
}

/** Answer the admission request with a hello that carries a foreign response id. */
function acceptHelloWithForeignId(server: WebSocketServer) {
  const admitted = createDeferred<WebSocket>();
  server.once("connection", (peer) => {
    peer.once("message", (data) => {
      try {
        const frame: unknown = JSON.parse(rawDataToString(data));
        if (!Value.Check(WorkerConnectRequestFrameSchema, frame)) {
          throw new Error("expected the worker admission request");
        }
        sendWorkerHello(peer, `${frame.id}-foreign`, FRAME_CONNECT_PARAMS.admission);
        admitted.resolve(peer);
      } catch (error) {
        admitted.reject(error);
      }
    });
  });
  return admitted.promise;
}

async function closeServer(server: WebSocketServer) {
  for (const peer of server.clients) {
    peer.terminate();
  }
  await closeListener(server);
}

function closeListener(server: WebSocketServer | net.Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function interruptReadyPeer(
  connection: ReturnType<typeof createWorkerConnection>,
  peer: WebSocket,
) {
  const changed = createDeferred<WorkerConnectionState>();
  const unsubscribe = connection.onStateChange((state) => {
    if (state.kind !== "ready") {
      unsubscribe();
      changed.resolve(state);
    }
  });
  peer.terminate();
  return changed.promise;
}

it.each(["open", "closing", "replaced"] as const)(
  "starts a prepared placement tool only on the admitting socket (%s)",
  async (state) => {
    const { server, endpoint } = await listen();
    const admitted = acceptHello(server);
    let socket: WebSocket | undefined;
    const connection = makeConnection({
      endpoint,
      reconnectBackoff: { initialMs: 1, maxMs: 1, factor: 1, jitter: 0 },
      createSocket: (url) => (socket = new WebSocket(url)),
    });
    const [peer] = await Promise.all([admitted, connection.start()]);
    const requests: string[] = [];
    peer.on("message", (data) => {
      const frame = JSON.parse(rawDataToString(data));
      requests.push(frame.method);
      reply(peer, frame.id, { outcome: "allow", params: { command: "approved" } });
    });
    const execute = vi.fn(async (_id: string, _args: unknown) => ({ content: [], details: {} }));
    const reportToolAttempt = vi.fn();
    const tool = wrapToolWithBeforeToolCallHook(
      {
        name: "exec",
        label: "Exec",
        description: "Execute a command",
        parameters: { type: "object", properties: { command: { type: "string" } } },
        execute,
      },
      {
        runId: "run-1",
        sessionId: "session-1",
        sessionKey: "worker:session-1",
        reportToolAttempt,
        admitToolCall: createWorkerToolAdmission(connection, { runId: "run-1" }),
      },
    );
    const prepared = await getInternalToolExecutionPreparer(tool)!({
      toolCallId: "prepared",
      args: { command: "original" },
    });
    if (prepared.kind !== "ready") {
      throw new Error("Expected a prepared placement tool");
    }
    const started = vi.fn();
    try {
      if (state === "closing") {
        socket!.close();
        expect(socket!.readyState).toBe(WebSocket.CLOSING);
        expect(connection.state.kind).toBe("ready");
      } else if (state === "replaced") {
        const replacement = acceptHello(server);
        await interruptReadyPeer(connection, peer);
        await Promise.all([replacement, connection.waitForReady()]);
      }
      if (state === "open") {
        await prepared.execute(started);
        expect(started).toHaveBeenCalledOnce();
        expect(execute).toHaveBeenCalledOnce();
        expect(execute.mock.calls[0]?.[1]).toEqual({ command: "approved" });
      } else {
        await expect(prepared.execute(started)).rejects.toMatchObject({
          name: "BeforeToolCallFailureError",
          disposition: "failed",
        });
        expect(started).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        expect(reportToolAttempt).not.toHaveBeenCalled();
      }
      expect(requests).toEqual(["worker.tool.admit"]);
    } finally {
      prepared.dispose();
    }
  },
);

it("denies a slow tool call and consumes only its first late reply on the same socket", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHello(server);
  const connection = makeConnection({ endpoint });
  const [peer] = await Promise.all([admitted, connection.start()]);
  const assertCurrent = connection.captureToolAdmissionAuthority();
  const admit = createWorkerToolAdmission(connection, { runId: "run-1" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  const request = once(peer, "message");
  const decision = admit({ toolName: "exec", toolCallId: "slow", params: {} });
  const [data] = await request;
  const { id } = JSON.parse(rawDataToString(data));
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(decision).resolves.toMatchObject({ blocked: true, disposition: "timed_out" });
  assertCurrent();

  // A successful heartbeat proves the worker processed the preceding late allow.
  peer.once("message", (message) => {
    const pulse = JSON.parse(rawDataToString(message));
    reply(peer, pulse.id, { receivedAtMs: 1, status: "ok", ownerEpoch: 1 });
  });
  reply(peer, id, { outcome: "allow" });
  await expect(
    connection.rpc.request("heartbeat", { sentAtMs: 1, status: "busy" }),
  ).resolves.toMatchObject({ ok: true });
  assertCurrent();

  const closed = once(peer, "close");
  reply(peer, id, { outcome: "allow" });
  await expect(closed).resolves.toEqual([1008, Buffer.from("invalid-frame")]);
});

it("bounds unacknowledged observations while normal RPCs continue on the same socket", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHello(server);
  const connection = makeConnection({ endpoint, requestTimeoutMs: 100 });
  const [peer] = await Promise.all([admitted, connection.start()]);
  using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  const frames: string[] = [];
  peer.on("message", (data) => {
    const frame = JSON.parse(rawDataToString(data)) as { id: string; method: string };
    if (frame.method === "worker.model.observe") {
      frames.push(frame.id);
    } else if (frame.method === "worker.heartbeat") {
      reply(peer, frame.id, { receivedAtMs: 1, status: "ok", ownerEpoch: 1 });
    }
  });
  const observation = {
    modelCallId: "00112233-4455-4677-8899-aabbccddeeff",
    runEpoch: 1,
    occurredAtMs: 1,
    stage: "started" as const,
  };
  for (let i = 0; i < 20; i++) {
    connection.rpc.sendModelObservation(observation);
  }
  const heartbeat = () => connection.rpc.request("heartbeat", { sentAtMs: 1, status: "busy" });
  await expect(heartbeat()).resolves.toMatchObject({ ok: true });
  expect(frames).toHaveLength(8);
  expect(warning).toHaveBeenCalledOnce();
  // A malformed observation ACK returns its slot and never closes the turn socket.
  reply(peer, frames[0]!, { recorded: false });
  await heartbeat();
  connection.rpc.sendModelObservation({ ...observation, stage: "succeeded" });
  await expect(heartbeat()).resolves.toMatchObject({ ok: true });
  expect(frames).toHaveLength(9);
  expect(connection.state.kind).toBe("ready");
});

it("cancels only the dispatched admissions and keeps the socket available for later tools", async () => {
  const { server, endpoint } = await listen();
  const admitted = new Promise<WebSocket>((resolve) => {
    server.once("connection", (socket) => {
      socket.once("message", (data) => {
        const frame = JSON.parse(rawDataToString(data));
        sendWorkerHello(socket, frame.id, frame.params.admission, {
          admitToolCalls: true,
          admitToolCallsInteractive: true,
        });
        resolve(socket);
      });
    });
  });
  const connection = makeConnection({ endpoint });
  const [peer] = await Promise.all([admitted, connection.start()]);
  const full = createDeferred();
  const calls: string[] = [];
  const cancelled: string[] = [];
  const ids = new Map<string, string>();
  peer.on("message", (data) => {
    const { method, id, params } = JSON.parse(rawDataToString(data));
    if (method === "worker.tool.admit.cancel") {
      cancelled.push(ids.get(params.requestId)!);
      reply(peer, id, { cancelled: true });
      // The original request still gets a terminal reply, even if it raced cancellation.
      reply(peer, params.requestId, { outcome: "allow" });
    } else if (method === "worker.tool.admit") {
      calls.push(params.toolCallId);
      ids.set(id, params.toolCallId);
      if (calls.length === 4) {
        full.resolve();
      } else if (params.toolCallId === "next") {
        reply(peer, id, { outcome: "allow" });
      }
    } else if (method === "worker.heartbeat") {
      reply(peer, id, { receivedAtMs: 1, status: "ok", ownerEpoch: 1 });
    }
  });
  const request = (toolCallId: string, signal?: AbortSignal) =>
    connection.admitToolCall({ runId: "run-1", toolName: "exec", toolCallId }, { signal });
  const running = new AbortController();
  const pending = Promise.allSettled(["a", "b", "c", "d"].map((id) => request(id, running.signal)));
  await full.promise;
  const queued = new AbortController();
  const abandoned = request("queued", queued.signal);
  queued.abort();
  await expect(abandoned).rejects.toThrow();
  running.abort();
  expect((await pending).every((result) => result.status === "rejected")).toBe(true);
  await connection.rpc.request("heartbeat", { sentAtMs: 1, status: "busy" });
  expect(cancelled).toEqual(["a", "b", "c", "d"]);
  await expect(request("next")).resolves.toMatchObject({ ok: true });
  expect(calls).toEqual(["a", "b", "c", "d", "next"]);
  expect(connection.state.kind).toBe("ready");
});

it("does not send worker.tool.admit.cancel when connected to a v1-only Gateway", async () => {
  const { server, endpoint } = await listen();
  // A v1-only Gateway echoes the worker's protocolFeatures but omits admitToolCallsInteractive.
  const admitted = new Promise<WebSocket>((resolve) => {
    server.once("connection", (socket) => {
      socket.once("message", (data) => {
        const frame = JSON.parse(rawDataToString(data));
        sendWorkerHello(socket, frame.id, frame.params.admission, { admitToolCalls: true });
        resolve(socket);
      });
    });
  });
  const connection = makeConnection({ endpoint });
  const [peer] = await Promise.all([admitted, connection.start()]);
  const methods: string[] = [];
  const arrived = createDeferred<string>();
  peer.on("message", (data) => {
    const { method, id } = JSON.parse(rawDataToString(data));
    methods.push(method);
    if (method === "worker.tool.admit") {
      arrived.resolve(id);
    } else if (method === "worker.heartbeat") {
      reply(peer, id, { receivedAtMs: 1, status: "ok", ownerEpoch: 1 });
    }
  });
  const abort = new AbortController();
  const pending = connection.admitToolCall(
    { runId: "run-1", toolName: "exec", toolCallId: "c-v1" },
    { signal: abort.signal },
  );
  const reqId = await arrived.promise;
  abort.abort();
  await expect(pending).rejects.toThrow();
  reply(peer, reqId, { outcome: "allow" });
  await connection.rpc.request("heartbeat", { sentAtMs: 1, status: "busy" });
  expect(methods).not.toContain("worker.tool.admit.cancel");
  expect(connection.state.kind).toBe("ready");
});

it("allows the trusted and regular policy approvals their separate wait windows", async () => {
  const { server, endpoint } = await listen();
  const admitted = new Promise<WebSocket>((resolve) => {
    server.once("connection", (socket) => {
      socket.once("message", (data) => {
        const frame = JSON.parse(rawDataToString(data));
        sendWorkerHello(socket, frame.id, frame.params.admission, {
          admitToolCalls: true,
          admitToolCallsInteractive: true,
        });
        resolve(socket);
      });
    });
  });
  const connection = makeConnection({ endpoint });
  const [peer] = await Promise.all([admitted, connection.start()]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const received = once(peer, "message");
  const pending = connection.admitToolCall({
    runId: "run-1",
    toolName: "exec",
    toolCallId: "slow",
  });
  const result = pending.catch((error: unknown) => error);
  const [data] = await received;
  await vi.advanceTimersByTimeAsync(2 * 310_000);
  reply(peer, JSON.parse(rawDataToString(data)).id, { outcome: "allow" });
  expect(await result).toMatchObject({ ok: true, payload: { outcome: "allow" } });
});

it("keeps a presence read pending through both cold geolocation download windows", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHello(server);
  const connection = makeConnection({ endpoint });
  const [peer] = await Promise.all([admitted, connection.start()]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const received = once(peer, "message");
  const pending = connection.invokeGatewayTool(
    {
      generation: "presence-surface",
      toolId: "presence",
      toolCallId: "cold-presence",
      arguments: { action: "list", include: ["location"] },
    },
    { timeoutMs: PRESENCE_QUERY_TIMEOUT_MS },
  );
  let settled = false;
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const [data] = await received;
  const frame = JSON.parse(rawDataToString(data));
  await vi.advanceTimersByTimeAsync(240_001);
  expect(settled).toBe(false);
  reply(peer, frame.id, { content: [], details: { status: "ok" } });
  await expect(pending).resolves.toMatchObject({ ok: true });
});
it("settles admitted heartbeat work before stop releases cleanup", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHello(server);
  const entered = createDeferred<() => void>();
  const release = createDeferred();
  const connection = makeConnection({
    endpoint,
    onHeartbeat: async (_result, assertCurrent) => {
      entered.resolve(assertCurrent);
      await release.promise;
    },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const [peer] = await Promise.all([admitted, connection.start()]);
    const heartbeat = once(peer, "message");
    await vi.advanceTimersByTimeAsync(60_000);
    const [data] = await heartbeat;
    const frame = JSON.parse(rawDataToString(data));
    reply(peer, frame.id, {
      receivedAtMs: Date.now(),
      status: "ok",
      ownerEpoch: FRAME_CONNECT_PARAMS.admission.ownerEpoch,
    });
    const assertCurrent = await entered.promise;
    let stopped = false;
    const stopping = connection.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.state.kind).toBe("stopped");
    expect(assertCurrent).toThrow(WorkerConnectionInterruptedError);
    expect(stopped).toBe(false);
    release.resolve();
    await stopping;
    expect(stopped).toBe(true);
  } finally {
    release.resolve();
  }
});

it("preserves the typed computer screenshot response allowance above 64 KiB", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test gateway did not allocate a TCP port");
  }
  const admitted = createDeferred<WebSocket>();
  server.once("connection", (peer) => {
    peer.once("message", (data) => {
      const frame: unknown = JSON.parse(rawDataToString(data));
      if (!Value.Check(WorkerConnectRequestFrameSchema, frame)) {
        admitted.reject(new Error("expected worker admission"));
        return;
      }
      sendWorkerHello(peer, frame.id, FRAME_CONNECT_PARAMS.admission);
      admitted.resolve(peer);
    });
  });
  const connection = createWorkerConnection({
    endpoint: {
      kind: "websocket",
      url: `ws://127.0.0.1:${address.port}${WORKER_PUBLIC_INGRESS_PATH}`,
    },
    connectParams: FRAME_CONNECT_PARAMS,
  });
  try {
    const [peer] = await Promise.all([admitted.promise, connection.start()]);
    const received = once(peer, "message");
    const pending = connection.requestComputer({ command: "screen.snapshot", paramsJson: "{}" });
    const [data] = await received;
    const request: unknown = JSON.parse(rawDataToString(data));
    if (!request || typeof request !== "object" || !("id" in request)) {
      throw new Error("expected computer request");
    }
    const resultJson = JSON.stringify({ screenshot: "x".repeat(128 * 1024) });
    peer.send(JSON.stringify({ type: "res", id: request.id, ok: true, payload: { resultJson } }));
    await expect(pending).resolves.toMatchObject({ ok: true, payload: { resultJson } });
    expect(peer.readyState).toBe(WebSocket.OPEN);
  } finally {
    await connection.stop();
    for (const peer of server.clients) {
      peer.terminate();
    }
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
function createFrameDispatcher() {
  return new WorkerConnectionFrameDispatcher({
    connectParams: () => FRAME_CONNECT_PARAMS,
    requestTimeoutMs: 1_000,
    isReady: () => false,
    socket: () => undefined,
    isTerminal: () => false,
    terminalError: () => new Error("not terminal"),
    interruptReadySocket: () => undefined,
  });
}

const inferenceIdentity = {
  runEpoch: 1,
  sessionId: "session-1",
  runId: "run-1",
  turnId: "turn-1",
};
const inferenceEventFrame = (seq: number): WorkerInferenceEventFrame => ({
  type: "event",
  event: "worker.inference.event",
  payload: {
    ...inferenceIdentity,
    seq,
    event: { type: "text_delta", contentIndex: 0, delta: `chunk-${seq}` },
  },
});
const inferenceTerminalFrame = (seq: number): WorkerInferenceTerminalFrame => ({
  type: "event",
  event: "worker.inference.terminal",
  payload: {
    ...inferenceIdentity,
    seq,
    outcome: { type: "error", reason: "provider-error", message: `failure-${seq}` },
  },
});

describe("worker connection endpoint failures", () => {
  it("rejects a TLS pin mismatch before upgrade without retrying admission", async () => {
    const server = createHttpsServer({ key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM });
    const websocketServer = new WebSocketServer({ server });
    const peers = new Set<net.Socket>();
    let connections = 0;
    let httpBytes = 0;
    const peerClosed = createDeferred();
    server.on("connection", (peer) => {
      connections += 1;
      peers.add(peer);
      peer.once("close", () => {
        peers.delete(peer);
        peerClosed.resolve();
      });
    });
    server.on("secureConnection", (peer) => {
      peer.on("data", (data: Buffer) => {
        httpBytes += data.length;
      });
    });
    cleanups.push(async () => {
      for (const peer of peers) {
        peer.destroy();
      }
      await closeServer(websocketServer);
      await closeListener(server);
    });
    server.listen(0, "127.0.0.1");
    const endpoint = await listeningEndpoint(server, true);
    const connection = makeConnection({
      endpoint: {
        ...endpoint,
        tlsFingerprint: "ab".repeat(32),
        cloudflareAccess: { clientId: "fixture-client-id", clientSecret: "fixture-client-secret" },
      },
      admissionTimeoutMs: 1_000,
      admissionDeadlineMs: 3_000,
      reconnectBackoff: { initialMs: 10, maxMs: 10, factor: 1, jitter: 0 },
    });
    const states: WorkerConnectionState["kind"][] = [];
    connection.onStateChange((state) => states.push(state.kind));

    const error = await connection.start().catch((cause: unknown) => cause);
    await peerClosed.promise;
    expect(error).toBeInstanceOf(WorkerConnectionEndpointError);
    expect(error).toMatchObject({ message: "gateway tls fingerprint mismatch" });
    expect(states).toEqual(["connecting", "failed"]);
    await expect(connection.waitForExit()).resolves.toEqual({ kind: "failed", error });
    expect({ connections, httpBytes }).toEqual({
      connections: 1,
      httpBytes: 0,
    });
  });

  it.each([
    ["no hello", 0],
    ["redacted connect failure", 0],
    ["no hello", -60_000],
    ["no hello", 60_000],
  ] as const)(
    "retains the last %s diagnosis at the admission deadline (wall-clock shift: %dms)",
    async (scenario, wallClockShiftMs) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const sockets: EventEmitter[] = [];
      const diagnostics: Array<Error | undefined> = [];
      const endpointUrl =
        "wss://fixture-user:fixture-password@gateway.example:8443/private/__openclaw__/worker?token=fixture-token";
      const connection = makeConnection({
        endpoint: {
          kind: "websocket",
          url: endpointUrl,
          cloudflareAccess: {
            clientId: "fixture-client-id",
            clientSecret: "fixture-client-secret",
          },
        },
        admissionTimeoutMs: 300,
        admissionDeadlineMs: 1_000,
        reconnectBackoff: { initialMs: 100, maxMs: 100, factor: 1, jitter: 0 },
        onConnectionFailure: (error) => diagnostics.push(error),
        createSocket: () => {
          const socket = Object.assign(new EventEmitter(), {
            readyState: 0,
            send: () => {},
            close: () => socket.emit("close", 1006, Buffer.alloc(0)),
            terminate: () => socket.emit("close", 1006, Buffer.alloc(0)),
          });
          sockets.push(socket);
          setTimeout(() => {
            if (scenario === "redacted connect failure") {
              const detail = `Opening handshake has timed out ${FRAME_CONNECT_PARAMS.admission.credential} fixture-client-secret ${endpointUrl} ${"x".repeat(4_096)}`;
              socket.emit("error", new Error(sockets.length === 1 ? "ECONNREFUSED" : detail));
              socket.emit("close", 1006, Buffer.alloc(0));
            } else {
              socket.readyState = 1;
              socket.emit("open");
            }
          }, 0);
          return socket as unknown as WebSocket;
        },
      });
      const expected =
        scenario === "redacted connect failure"
          ? "connect failed: Opening handshake has timed out"
          : "no hello within deadline";
      const starting = connection.start().catch((error: unknown) => error);
      vi.setSystemTime(Date.now() + wallClockShiftMs);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(connection.state.kind).toBe("failed");
      const error = await starting;
      expect(error).toBeInstanceOf(WorkerAdmissionDeadlineExceededError);
      for (const part of [expected, "gateway.example:8443", `after ${sockets.length} attempts`]) {
        expect(error).toMatchObject({ message: expect.stringContaining(part) });
      }
      expect(sockets.length).toBeGreaterThan(1);
      expect(diagnostics.at(-1)).toBe(error);
      const message = (error as Error).message;
      expect(message.length).toBeLessThan(400);
      for (const secret of [
        "fixture-user",
        "fixture-password",
        "fixture-token",
        "fixture-client-secret",
        FRAME_CONNECT_PARAMS.admission.credential,
      ]) {
        expect(message).not.toContain(secret);
      }
      await expect(connection.waitForExit()).resolves.toEqual({ kind: "failed", error });
    },
  );

  it("does not report local cancellation as a gateway connection failure", async () => {
    const accepted = createDeferred<net.Socket>();
    const server = net.createServer(accepted.resolve);
    cleanups.push(() => closeListener(server));
    server.listen(0, "127.0.0.1");
    const endpoint = await listeningEndpoint(server);
    const failures: Error[] = [];
    const connection = makeConnection({
      endpoint,
      onConnectionFailure: (error) => {
        if (error) {
          failures.push(error);
        }
      },
    });
    const starting = connection.start();
    const peer = await accepted.promise;
    cleanups.unshift(async () => {
      peer.destroy();
    });

    await connection.stop();
    await expect(starting).rejects.toBeInstanceOf(WorkerConnectionStoppedError);
    expect(failures).toEqual([]);
  });

  it.each([
    ...(["stopped", "fenced"] as const).flatMap((terminal) =>
      (["late hello", "ready state observer", "ready observer", "completed startup"] as const).map(
        (boundary) => ({ terminal, boundary }),
      ),
    ),
    { terminal: "failed", boundary: "invalid frame" } as const,
  ])("keeps $terminal workers closed after $boundary", async ({ terminal, boundary }) => {
    const { server, endpoint } = await listen();
    let clientClosed = Promise.resolve();
    let peerClosed = Promise.resolve();
    const connection = makeConnection({
      endpoint,
      createSocket: (url, options) => {
        const socket = new WebSocket(url, options);
        clientClosed = once(socket, "close").then(() => {});
        return socket;
      },
    });
    const terminate = () => {
      if (terminal === "stopped") {
        void connection.stop();
      } else {
        connection.fence("owner-epoch-mismatch");
      }
    };
    if (boundary === "ready state observer") {
      connection.onStateChange((state) => {
        if (state.kind === "ready") {
          terminate();
        }
      });
    } else if (boundary === "ready observer") {
      connection.onReady(terminate);
    }
    const ready = vi.fn();
    connection.onReady(ready);
    server.on("connection", (socket, request) => {
      peerClosed = once(socket, "close").then(() => {});
      socket.once("message", (data) => {
        const frame = JSON.parse(rawDataToString(data)) as { id: string };
        // Coalesce the invalid frame and hello to exercise already-buffered delivery.
        request.socket.cork();
        if (boundary === "late hello") {
          terminate();
        } else if (boundary === "invalid frame") {
          socket.send("{");
        }
        // The real socket can deliver this in-flight hello before its close handshake ends.
        sendWorkerHello(socket, frame.id, FRAME_CONNECT_PARAMS.admission);
        request.socket.uncork();
      });
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pendingReady = Promise.allSettled([connection.waitForReady(), connection.waitForReady()]);
    if (boundary === "completed startup") {
      await connection.start();
      ready.mockClear();
      terminate();
    }
    const result = await connection.start().catch((error: unknown) => error);
    await Promise.all([clientClosed, peerClosed]);
    const terminalError = {
      stopped: WorkerConnectionStoppedError,
      fenced: WorkerFencedError,
      failed: WorkerAdmissionError,
    }[terminal];
    expect.soft(result).toBeInstanceOf(terminalError);
    for (const outcome of await pendingReady) {
      if (boundary === "ready observer" || boundary === "completed startup") {
        expect.soft(outcome.status).toBe("fulfilled");
      } else {
        expect.soft(outcome).toMatchObject({
          status: "rejected",
          reason: expect.any(terminalError),
        });
      }
    }
    expect.soft(connection.state.kind).toBe(terminal);
    expect.soft(ready).not.toHaveBeenCalled();
    expect.soft(vi.getTimerCount()).toBe(0);
  });
});

it("backs off repeatedly admitted but disconnected sockets within one retry budget", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { server, endpoint } = await listen();
  const peers: WebSocket[] = [];
  server.on("connection", (peer) => {
    peers.push(peer);
    peer.once("message", (data) => {
      const frame = JSON.parse(rawDataToString(data)) as { id: string };
      sendWorkerHello(peer, frame.id, FRAME_CONNECT_PARAMS.admission);
    });
  });
  const connection = makeConnection({
    endpoint,
    admissionDeadlineMs: 650,
    reconnectBackoff: { initialMs: 100, maxMs: 400, factor: 2, jitter: 0 },
  });
  await connection.start();

  for (const [attempt, delayMs] of [
    [1, 100],
    [2, 200],
  ] as const) {
    expect(await interruptReadyPeer(connection, peers.at(-1)!)).toMatchObject({
      kind: "reconnecting",
      attempt,
    });
    expect(peers).toHaveLength(attempt);
    await vi.advanceTimersByTimeAsync(delayMs - 1);
    expect(peers).toHaveLength(attempt);
    const ready = connection.waitForReady();
    await vi.advanceTimersByTimeAsync(1);
    await ready;
    expect(peers).toHaveLength(attempt + 1);
  }

  expect(await interruptReadyPeer(connection, peers.at(-1)!)).toMatchObject({
    kind: "reconnecting",
    attempt: 3,
  });
  // The next backoff cannot outlive the remaining admission budget.
  await vi.advanceTimersByTimeAsync(350);
  await expect(connection.waitForExit()).resolves.toMatchObject({
    kind: "failed",
    error: expect.any(WorkerAdmissionDeadlineExceededError),
  });
  expect(peers).toHaveLength(3);
});

it("clears an unstable reconnect streak after a successful heartbeat", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { server, endpoint } = await listen();
  const heartbeatAccepted = createDeferred();
  const releaseHeartbeat = createDeferred();
  const connection = makeConnection({
    endpoint,
    // The original budget expires before the readmitted socket's heartbeat.
    admissionDeadlineMs: 60_050,
    reconnectBackoff: { initialMs: 100, maxMs: 400, factor: 2, jitter: 0 },
    onHeartbeat: async () => {
      heartbeatAccepted.resolve();
      await releaseHeartbeat.promise;
    },
  });
  try {
    const admitted = acceptHello(server);
    const [first] = await Promise.all([admitted, connection.start()]);
    expect(await interruptReadyPeer(connection, first)).toMatchObject({
      kind: "reconnecting",
      attempt: 1,
    });

    const readmitted = acceptHello(server);
    const ready = connection.waitForReady();
    await vi.advanceTimersByTimeAsync(100);
    const [peer] = await Promise.all([readmitted, ready]);
    const heartbeat = once(peer, "message");
    await vi.advanceTimersByTimeAsync(60_000);
    const [data] = await heartbeat;
    const frame = JSON.parse(rawDataToString(data));
    reply(peer, frame.id, {
      receivedAtMs: Date.now(),
      status: "ok",
      ownerEpoch: FRAME_CONNECT_PARAMS.admission.ownerEpoch,
    });
    await heartbeatAccepted.promise;
    expect(await interruptReadyPeer(connection, peer)).toMatchObject({
      kind: "reconnecting",
      attempt: 1,
    });
  } finally {
    releaseHeartbeat.resolve();
  }
});

it("isolates listener failures and binds terminal errors during nested transitions", async () => {
  const connection = makeConnection({
    connectParams: {
      ...FRAME_CONNECT_PARAMS,
      admission: { ...FRAME_CONNECT_PARAMS.admission, sessionId: null, runId: null },
    },
  });
  const observed: WorkerConnectionState["kind"][] = [];
  const throwing = vi.fn(() => {
    throw new Error("induced observer failure");
  });
  connection.onStateChange(throwing);
  connection.onStateChange((state) => observed.push(state.kind));
  const terminalErrors: Error[] = [];
  connection.onStateChange((state) => {
    if (state.kind === "fenced") {
      void connection.stop();
    }
  });
  connection.onTerminalError((error) => terminalErrors.push(error));

  connection.fence("owner-epoch-mismatch");

  expect(terminalErrors).toEqual([
    new WorkerConnectionStoppedError(),
    new WorkerFencedError("owner-epoch-mismatch"),
  ]);
  await expect(connection.waitForExit()).resolves.toEqual({
    kind: "fenced",
    reason: "owner-epoch-mismatch",
  });
  await expect(connection.stop()).resolves.toBeUndefined();
  expect(connection.state).toEqual({ kind: "stopped" });
  expect(throwing).toHaveBeenCalledTimes(2);
  expect(observed).toEqual(["fenced", "stopped"]);
});

describe("WorkerConnection inference callback isolation", () => {
  it.each([
    ["invalid payload", { ...inferenceEventFrame(1), payload: {} }],
    [
      "wrong session",
      {
        ...inferenceEventFrame(1),
        payload: { ...inferenceEventFrame(1).payload, sessionId: "other" },
      },
    ],
    [
      "wrong epoch",
      {
        ...inferenceTerminalFrame(1),
        payload: { ...inferenceTerminalFrame(1).payload, runEpoch: 2 },
      },
    ],
  ])("rejects %s before notifying the inference callback", (_label, frame) => {
    const dispatcher = createFrameDispatcher();
    const listener = vi.fn();
    dispatcher.onInferenceFrame = listener;
    const close = vi.fn();
    const socket = { readyState: WebSocket.OPEN, close };

    dispatcher.dispatchReadyFrame(frame, socket);

    expect(close).toHaveBeenCalledWith(1008, "invalid-frame");
    expect(listener).not.toHaveBeenCalled();
  });

  it.each(["event", "terminal"] as const)(
    "continues %s delivery after observer failures",
    (kind) => {
      const dispatcher = createFrameDispatcher();
      const makeFrame = kind === "event" ? inferenceEventFrame : inferenceTerminalFrame;
      const observed: number[] = [];
      const socket = { readyState: WebSocket.OPEN, close: vi.fn() };
      dispatcher.onInferenceFrame = () => {
        throw new Error("induced observer failure");
      };
      expect(() => dispatcher.dispatchReadyFrame(makeFrame(1), socket)).not.toThrow();
      dispatcher.onInferenceFrame = (frame) => {
        observed.push(frame.payload.seq);
      };
      for (const seq of [1, 2]) {
        dispatcher.dispatchReadyFrame(makeFrame(seq), socket);
      }
      expect(observed).toEqual([1, 2]);
    },
  );
});

it("admits a Gateway that announces an unknown optional hello field", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHello(server, { futureHelloField: "v2" });
  using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  const connection = makeConnection({ endpoint });
  await Promise.all([admitted, connection.start()]);
  expect(connection.state.kind).toBe("ready");
  expect(warning).toHaveBeenCalledWith(
    "worker admission response carried unknown hello fields: futureHelloField",
  );
});

it("still rejects a hello whose known field has the wrong type", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHello(server, { ownerEpoch: "1" });
  const connection = makeConnection({ endpoint });
  const error = await connection.start().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkerAdmissionError);
  expect(error).toMatchObject({ reason: "invalid-handshake" });
  await expect(connection.waitForExit()).resolves.toMatchObject({ kind: "failed" });
  await admitted;
});

it("admits a Gateway that announces an unknown field inside the hello policy", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHello(server, {
    policy: { heartbeatIntervalMs: 60_000, maxPayload: 25 * 1024 * 1024, futurePolicyKey: true },
  });
  using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  const connection = makeConnection({ endpoint });
  await Promise.all([admitted, connection.start()]);
  expect(connection.state.kind).toBe("ready");
  expect(warning).toHaveBeenCalledWith(
    "worker admission response carried unknown hello fields: policy.futurePolicyKey",
  );
});

/** Admission rejection records this worker wrote, recovered from the stderr stream it owns. */
function rejectionRecords(calls: readonly unknown[][]): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const [chunk] of calls) {
    if (typeof chunk !== "string") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(chunk);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as { record?: unknown }).record === "worker-admission-rejection"
      ) {
        records.push(parsed as Record<string, unknown>);
      }
    } catch {
      // A diagnostic line that is not a record; the worker writes other text to stderr too.
    }
  }
  return records;
}

it("admits a matching hello without recording a rejection", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHello(server);
  using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  using stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const connection = makeConnection({ endpoint });
  await Promise.all([admitted, connection.start()]);
  expect(connection.state.kind).toBe("ready");
  expect(rejectionRecords(stderr.mock.calls)).toEqual([]);
  expect(warning).not.toHaveBeenCalled();
});

it("records the deviating field of a rejected hello as a machine-readable line", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHello(server, { ownerEpoch: "1" });
  using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  using stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const connection = makeConnection({ endpoint });
  const error = await connection.start().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkerAdmissionError);
  expect(error).toMatchObject({ reason: "invalid-handshake" });
  expect(rejectionRecords(stderr.mock.calls)).toEqual([
    expect.objectContaining({
      record: "worker-admission-rejection",
      version: 1,
      reason: "field-mismatch",
      field: "payload.ownerEpoch",
      expectation: "type integer",
      actual: '"1"',
    }),
  ]);
  expect(warning).toHaveBeenCalledWith(
    expect.stringContaining("worker admission response rejected: /payload/ownerEpoch"),
  );
  await admitted;
});

/** A stderr sink that fails for the rejection record line only, the way a closed sink would. */
function failForRejectionRecords(chunk: unknown): boolean {
  if (typeof chunk === "string" && chunk.includes('"record":"worker-admission-rejection"')) {
    throw new Error("stderr is gone");
  }
  return true;
}

/** Answer the admission request and report how the worker closes the socket afterwards. */
function acceptHelloAndRecordClose(
  server: WebSocketServer,
  overrides: Record<string, unknown> = {},
) {
  const closed = createDeferred<{ code: number | undefined; reason: string }>();
  server.once("connection", (peer) => {
    peer.once("close", (code: number | undefined, reason: Buffer) => {
      closed.resolve({ code, reason: rawDataToString(reason) });
    });
    peer.once("message", (data) => {
      try {
        const frame: unknown = JSON.parse(rawDataToString(data));
        if (!Value.Check(WorkerConnectRequestFrameSchema, frame)) {
          throw new Error("expected the worker admission request");
        }
        sendWorkerHello(peer, frame.id, FRAME_CONNECT_PARAMS.admission, overrides);
      } catch (error) {
        closed.reject(error);
      }
    });
  });
  return closed.promise;
}

it("rejects a hello even when the rejection record cannot be written", async () => {
  const { server, endpoint } = await listen();
  const closed = acceptHelloAndRecordClose(server, { ownerEpoch: "1" });
  using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  // The record is a diagnostic sink only: a failing write must not change the rejection.
  using stderr = vi.spyOn(process.stderr, "write").mockImplementation(failForRejectionRecords);
  const connection = makeConnection({ endpoint });
  const error = await connection.start().catch((cause: unknown) => cause);
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining('"record":"worker-admission-rejection"'),
  );
  expect(error).toBeInstanceOf(WorkerAdmissionError);
  expect(error).toMatchObject({ reason: "invalid-handshake" });
  expect(warning).toHaveBeenCalledWith(
    expect.stringContaining("worker admission response rejected: /payload/ownerEpoch"),
  );
  // The rejection still closes the invalid frame, exactly as it does without a diagnostic.
  expect(await closed).toEqual({ code: 1008, reason: "invalid-frame" });
});

it("records the lagging key of a schema-valid hello the compiled predicate rejects", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHello(server, { toolSurface: toolSurfaceWithPathScopePolicy() });
  using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  using stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const connection = makeConnection({ endpoint });
  const error = await connection.start().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkerAdmissionError);
  expect(error).toMatchObject({ reason: "invalid-handshake" });
  expect(rejectionRecords(stderr.mock.calls)).toEqual([
    expect.objectContaining({
      record: "worker-admission-rejection",
      reason: "predicate-schema-drift",
      field: "payload.toolSurface.policy.pathScopePolicy",
      comparison: {
        schemaAccepted: true,
        predicateAccepted: false,
        laggingKey: "payload.toolSurface.policy.pathScopePolicy",
      },
    }),
  ]);
  // The human warning is unchanged: the drift was never diagnosable from it, only from the record.
  expect(warning).toHaveBeenCalledWith(
    "worker admission response rejected without a diagnosable field",
  );
  await admitted;
});

it("names the expected and the answered response id on an id mismatch", async () => {
  const { server, endpoint } = await listen();
  const admitted = acceptHelloWithForeignId(server);
  using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  const connection = makeConnection({ endpoint });
  const error = await connection.start().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkerAdmissionError);
  expect(error).toMatchObject({ reason: "invalid-handshake" });
  expect(warning).toHaveBeenCalledWith(
    expect.stringContaining("worker admission response rejected: id expected "),
  );
  await admitted;
});

registerWorkerGatewayToolTransportTests(FRAME_CONNECT_PARAMS);
