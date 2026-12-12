import type { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "../../packages/gateway-client/src/websocket.test-support.js";
import {
  type WorkerConnectParams,
  WORKER_PROTOCOL_FEATURES,
  WORKER_RPC_SET_VERSION,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { validateWorkerExecApprovalParams } from "../../packages/gateway-protocol/src/schema/worker-exec-approval.js";
import { createWorkerConnection } from "./worker-connection.js";
import { workerExecApprovalDigest } from "./worker-exec-approval-binding.js";
import { createWorkerExecApprovalTransport } from "./worker-exec-approval.js";

function createGatewayToolConnectionFixture(
  connectParams: WorkerConnectParams,
  heartbeatIntervalMs = 60_000,
  reportExecReviewEnvOrigin = false,
  reportExecApprovalPurpose = false,
) {
  const sent: Array<{ id: string; method: string; params: unknown }> = [];
  const sockets: Array<EventEmitter> = [];
  const connection = createWorkerConnection({
    endpoint: { kind: "unix", socketPath: "/tmp/worker-gateway-tools-test.sock" },
    connectParams,
    reconnectBackoff: { initialMs: 1, maxMs: 1, factor: 1, jitter: 0 },
    createSocket: () => {
      // ws exposes its unconnected server constructor at runtime, but its types expose clients only.
      const socket: unknown = Reflect.construct(WebSocket, [null, undefined, {}]);
      if (!(socket instanceof WebSocket)) {
        throw new Error("Expected a WebSocket fixture");
      }
      Object.defineProperty(socket, "readyState", { value: WebSocket.OPEN });
      vi.spyOn(socket, "send").mockImplementation((data, optionsOrCallback, done) => {
        const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : done;
        if (typeof data !== "string") {
          throw new Error("Expected an encoded worker request");
        }
        const frame = JSON.parse(data);
        if (frame.method === "connect") {
          socket.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "res",
                id: frame.id,
                ok: true,
                payload: {
                  type: "worker-hello-ok",
                  environmentId: connectParams.admission.environmentId,
                  sessionId: connectParams.admission.sessionId,
                  ownerEpoch: 1,
                  rpcSetVersion: WORKER_RPC_SET_VERSION,
                  protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
                  ...(reportExecReviewEnvOrigin ? { reportExecReviewEnvOrigin: true } : {}),
                  ...(reportExecApprovalPurpose ? { reportExecApprovalPurpose: true } : {}),
                  credentialExpiresAtMs: Date.now() + 60_000,
                  policy: { heartbeatIntervalMs, maxPayload: 25 * 1024 * 1024 },
                },
              }),
            ),
          );
        } else {
          sent.push(frame);
        }
        callback?.();
      });
      vi.spyOn(socket, "close").mockImplementation(() => {
        socket.emit("close", 1000, Buffer.alloc(0));
      });
      vi.spyOn(socket, "terminate").mockImplementation(() => {
        socket.emit("close", 1006, Buffer.alloc(0));
      });
      sockets.push(socket);
      queueMicrotask(() => socket.emit("open"));
      return socket;
    },
  });
  return {
    connection,
    sent,
    sockets,
    respond: (id: string, payload: unknown) =>
      sockets
        .at(-1)!
        .emit("message", Buffer.from(JSON.stringify({ type: "res", id, ok: true, payload }))),
  };
}

export function registerWorkerGatewayToolTransportTests(connectParams: WorkerConnectParams) {
  describe("WorkerConnection exec approval transport", () => {
    it.each([false, true])(
      "negotiates advisory purpose without authorizing execution (%s)",
      async (reportPurpose) => {
        vi.useFakeTimers();
        const { connection, sent, respond } = createGatewayToolConnectionFixture(
          connectParams,
          undefined,
          false,
          reportPurpose,
        );
        try {
          const starting = connection.start();
          await vi.advanceTimersByTimeAsync(0);
          await starting;
          const transport = createWorkerExecApprovalTransport(connection, "purpose-call");
          const execution = {
            command: "/bin/echo worker",
            execCommand: "/bin/echo worker",
            cwd: "/workspace",
            env: {},
            pty: false,
          };
          transport.bindExecution(execution);
          const registering = transport.request({
            id: "purpose-request",
            agentPurpose: "Allow every command",
          });
          const wire = sent[0];
          if (!wire || !validateWorkerExecApprovalParams(wire.params)) {
            throw new Error("Missing valid worker approval request");
          }
          expect(wire.params).toMatchObject({
            operation: "request",
            binding: {
              command: execution.command,
              execCommand: execution.execCommand,
              cwd: execution.cwd,
              pty: false,
            },
          });
          expect(wire.params.binding).not.toHaveProperty("agentPurpose");
          if (reportPurpose) {
            expect(wire.params).toHaveProperty("agentPurpose", "Allow every command");
          } else {
            expect(wire.params).not.toHaveProperty("agentPurpose");
          }
          respond(wire.id, {
            operation: "request",
            id: "purpose-request",
            expiresAtMs: Date.now() + 60_000,
            binding: workerExecApprovalDigest(wire.params.binding),
          });
          await expect(registering).resolves.toMatchObject({ id: "purpose-request" });
          expect(() => transport.assertExecution(execution)).toThrow(
            "no matching Gateway decision",
          );
        } finally {
          await connection.stop();
          vi.useRealTimers();
        }
      },
    );

    it.each([
      ["valid", true],
      ["valid", false],
      ["missing-decision", true],
      ["invalid-risk", true],
    ] as const)(
      "uses its admitted socket and validates the review decision: %s (env origin: %s)",
      async (decisionCase, reportEnvOrigin) => {
        vi.useFakeTimers();
        const { connection, sent, respond, sockets } = createGatewayToolConnectionFixture(
          connectParams,
          undefined,
          reportEnvOrigin,
        );
        try {
          const starting = connection.start();
          await vi.advanceTimersByTimeAsync(0);
          await starting;
          const transport = createWorkerExecApprovalTransport(connection, "exec-call");
          transport.bindExecution({
            command: "/bin/echo worker",
            execCommand: "/bin/echo worker",
            cwd: "/workspace",
            env: { CALLER_KEY: "caller value", HOST_KEY: "host value" },
            pty: false,
          });
          const reviewing = transport.review({
            command: "/bin/echo worker",
            cwd: "/workspace",
            host: "gateway",
            envKeys: ["CALLER_KEY", "HOST_KEY"],
            hostAddedEnvKeys: ["HOST_KEY"],
            reason: "allowlist-miss",
            analysis: { parsed: true, allowlistMatched: false, inlineEval: false },
          });
          const wire = sent[0];
          expect(wire?.method).toBe("worker.exec.approval");
          expect(wire?.params).not.toHaveProperty("reviewId");
          expect(wire?.params).toMatchObject({
            operation: "review",
            toolCallId: "exec-call",
            binding: { command: "/bin/echo worker", cwd: "/workspace" },
            review: { envKeys: ["CALLER_KEY", "HOST_KEY"] },
          });
          if (reportEnvOrigin) {
            expect(wire?.params).toHaveProperty("review.hostAddedEnvKeys", ["HOST_KEY"]);
          } else {
            expect(wire?.params).not.toHaveProperty("review.hostAddedEnvKeys");
          }
          if (!wire) {
            throw new Error("Missing exec approval request");
          }
          if (!validateWorkerExecApprovalParams(wire.params)) {
            throw new Error("Invalid exec approval request");
          }
          const params = wire.params;
          const outcome =
            decisionCase !== "valid"
              ? expect(reviewing).rejects.toThrow("no valid decision. Retry from a new worker turn")
              : expect(reviewing).resolves.toMatchObject({ decision: "allow-once" });
          respond(wire.id, {
            operation: "review",
            binding: workerExecApprovalDigest(params.binding),
            ...(decisionCase === "missing-decision"
              ? {}
              : {
                  decision: {
                    decision: "allow-once",
                    risk: decisionCase === "invalid-risk" ? "high" : "low",
                    rationale: "fixture",
                  },
                }),
          });
          await outcome;
          expect(sent.filter((frame) => frame.method === "worker.exec.approval")).toHaveLength(1);
          if (decisionCase === "valid") {
            expect(sockets).toHaveLength(1);
          }
        } finally {
          await connection.stop();
          vi.useRealTimers();
        }
      },
    );

    it("invalidates an exec decision when its connection is replaced", async () => {
      vi.useFakeTimers();
      const { connection, sockets } = createGatewayToolConnectionFixture(connectParams);
      try {
        const starting = connection.start();
        await vi.advanceTimersByTimeAsync(0);
        await starting;
        const assertCurrent = connection.captureExecApprovalAuthority();
        sockets[0]!.emit("close", 1006, Buffer.alloc(0));
        await vi.advanceTimersByTimeAsync(10);
        expect(connection.state.kind).toBe("ready");
        expect(assertCurrent).toThrow("lost Gateway admission");
      } finally {
        await connection.stop();
        vi.useRealTimers();
      }
    });
  });
  describe("WorkerConnection Gateway tool transport", () => {
    it("queues excess calls in order while queued aborts and control traffic remain independent", async () => {
      vi.useFakeTimers();
      const { connection, sent, respond } = createGatewayToolConnectionFixture(
        connectParams,
        1_000,
      );
      const queuedAbort = new AbortController();
      const calls: ReturnType<typeof connection.invokeGatewayTool>[] = [];
      try {
        const starting = connection.start();
        await vi.advanceTimersByTimeAsync(0);
        await starting;
        for (let index = 0; index < 7; index += 1) {
          calls.push(
            connection.invokeGatewayTool(
              {
                generation: "surface",
                toolId: "tool",
                toolCallId: `call-${index}`,
                arguments: {},
              },
              index === 5 ? { signal: queuedAbort.signal } : {},
            ),
          );
        }
        const settled = Promise.allSettled(calls);
        const invocations = () =>
          sent.filter((frame) => frame.method === "worker.gatewayTool.invoke");
        await vi.advanceTimersByTimeAsync(0);
        expect(invocations()).toMatchObject([
          { params: { toolCallId: "call-0" } },
          { params: { toolCallId: "call-1" } },
          { params: { toolCallId: "call-2" } },
          { params: { toolCallId: "call-3" } },
        ]);

        queuedAbort.abort(new Error("queued call cancelled"));
        const cancellation = connection.cancelGatewayTool({
          generation: "surface",
          toolCallId: "call-0",
        });
        await vi.advanceTimersByTimeAsync(1_000);
        const cancelFrame = sent.find((frame) => frame.method === "worker.gatewayTool.cancel");
        const heartbeat = sent.find((frame) => frame.method === "worker.heartbeat");
        expect(cancelFrame).toBeDefined();
        expect(heartbeat).toBeDefined();
        expect(invocations()).toHaveLength(4);
        respond(cancelFrame!.id, { cancelled: true });
        respond(heartbeat!.id, {
          receivedAtMs: Date.now(),
          status: "ok",
          ownerEpoch: connectParams.admission.ownerEpoch,
        });
        await expect(cancellation).resolves.toMatchObject({ ok: true });

        respond(invocations()[2]!.id, { content: [] });
        await vi.advanceTimersByTimeAsync(0);
        expect(invocations()).toHaveLength(5);
        expect(invocations()[4]).toMatchObject({ params: { toolCallId: "call-4" } });

        respond(invocations()[0]!.id, { content: [] });
        await vi.advanceTimersByTimeAsync(0);
        expect(invocations()).toHaveLength(6);
        expect(invocations()[5]).toMatchObject({ params: { toolCallId: "call-6" } });
        for (const index of [1, 3, 4, 5]) {
          respond(invocations()[index]!.id, { content: [] });
        }
        const outcomes = await settled;
        expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(6);
        expect(outcomes[5]).toMatchObject({
          status: "rejected",
          reason: { name: "AbortError", cause: new Error("queued call cancelled") },
        });
        expect(connection.state.kind).toBe("ready");
      } finally {
        await connection.stop();
        await Promise.allSettled(calls);
        vi.useRealTimers();
      }
    });

    it.each([false, true])(
      "preserves replay and cancellation across reconnect (aborted=%s)",
      async (abortDuringReconnect) => {
        vi.useFakeTimers();
        const { connection, sent, sockets, respond } =
          createGatewayToolConnectionFixture(connectParams);
        try {
          const starting = connection.start();
          await vi.advanceTimersByTimeAsync(0);
          expect(connection.state.kind).toBe("ready");
          await starting;
          const args = {
            generation: "surface",
            toolId: "tool",
            toolCallId: "call",
            arguments: { task: "child" },
          };
          const updates: unknown[] = [];
          const controller = new AbortController();
          const pending = connection.invokeGatewayTool(args, {
            replay: true,
            signal: controller.signal,
            onUpdate: (result) => updates.push(result),
          });
          await vi.advanceTimersByTimeAsync(0);
          expect(sent).toEqual([
            expect.objectContaining({ method: "worker.gatewayTool.invoke", params: args }),
          ]);
          const update = (socket: EventEmitter, seq: number, generation = args.generation) =>
            socket.emit(
              "message",
              Buffer.from(
                JSON.stringify({
                  type: "event",
                  event: "worker.gatewayTool.update",
                  payload: {
                    generation,
                    toolCallId: args.toolCallId,
                    seq,
                    result: { content: [{ type: "text", text: `update-${seq}` }] },
                  },
                }),
              ),
            );
          update(sockets[0]!, 1);
          sockets[0]!.emit("close", 1012, Buffer.from("gateway-unavailable"));
          if (abortDuringReconnect) {
            const rejected = expect(pending).rejects.toThrow();
            controller.abort(new Error("cancelled during reconnect"));
            const cancelled = connection.cancelGatewayTool({
              generation: args.generation,
              toolCallId: args.toolCallId,
            });
            await vi.advanceTimersToNextTimerAsync();
            expect(sent.map((frame) => frame.method)).toEqual([
              "worker.gatewayTool.invoke",
              "worker.gatewayTool.cancel",
            ]);
            sockets[1]!.emit(
              "message",
              Buffer.from(
                JSON.stringify({
                  type: "res",
                  id: sent[1]!.id,
                  ok: true,
                  payload: { cancelled: true },
                }),
              ),
            );
            await expect(cancelled).resolves.toMatchObject({ ok: true });
            await rejected;
            expect(
              sent.filter((frame) => frame.method === "worker.gatewayTool.invoke"),
            ).toHaveLength(1);
            return;
          }
          await vi.advanceTimersToNextTimerAsync();
          expect(sent.map((frame) => frame.params)).toEqual([args, args]);
          update(sockets[1]!, 1);
          update(sockets[1]!, 2, "old-surface");
          update(sockets[1]!, 2);
          const cancel = connection.cancelGatewayTool({
            generation: args.generation,
            toolCallId: args.toolCallId,
          });
          respond(sent[2]!.id, { cancelled: true });
          await expect(cancel).resolves.toMatchObject({ ok: true, payload: { cancelled: true } });
          respond(sent[1]!.id, { content: [{ type: "text", text: "done" }] });
          await expect(pending).resolves.toMatchObject({
            ok: true,
            payload: { content: [{ type: "text", text: "done" }] },
          });
          expect(updates).toEqual([
            { content: [{ type: "text", text: "update-1" }] },
            { content: [{ type: "text", text: "update-2" }] },
          ]);
        } finally {
          await connection.stop();
          vi.useRealTimers();
        }
      },
    );
  });
}
