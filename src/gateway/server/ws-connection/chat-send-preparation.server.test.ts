import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import {
  WebSocket,
  WebSocketServer,
} from "../../../../packages/gateway-client/src/websocket.test-support.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  getActiveGatewayRootWorkCount,
  resetGatewayWorkAdmission,
} from "../../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { waitForAgentInputAdmission } from "../../../state/agent-database-preparation-context.js";
import { createAgentDatabaseStartupObservation } from "../../../state/agent-database-startup-observation.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../../server-chat.agent-events.test-helpers.js";
import { GatewayConnectionWork } from "../../server-connection-work.js";
import { createRequestGatewayMethodRegistry } from "../../server-methods.js";
import { readGatewayRequestMutationAuthority } from "../../server-methods/session-mutation-guards.js";
import type { GatewayRequestContext, GatewayRequestHandler } from "../../server-methods/types.js";
import { dispatchGatewayMethodInProcess } from "../../server-plugin-in-process-dispatch.js";
import { GatewayRequestEntryLifetime } from "../../server-request-entry.js";
import { gatewayTestTextTransport } from "../connection-transport.test-support.js";
import { createRequestGate } from "./authenticated-request-dispatch.fixtures.test-support.js";
import { createOperatorWsClient } from "./authenticated-request-dispatch.test-support.js";
import { createAdmissionHandler } from "./message-handler.admission.test-support.js";
import { attachGatewayWsMessageHandler } from "./message-handler.js";

const sessionKey = "agent:main:preparation";
afterEach(() => {
  vi.restoreAllMocks();
  resetGatewayWorkAdmission();
});

async function openChatSocket(
  context: GatewayRequestContext,
  run: GatewayRequestHandler,
  beforeClose?: () => void,
) {
  const connectionWork = new GatewayConnectionWork();
  const connected = createDeferredCore<ReturnType<typeof createAdmissionHandler>>();
  const disconnected = createDeferredCore();
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  wss.on("connection", (socket, upgradeReq) => {
    const connection = new AbortController();
    const client = createOperatorWsClient({ socket, connId: "chat-preparation" });
    client.connectionSignal = connection.signal;
    const handler = createAdmissionHandler({
      socket: gatewayTestTextTransport(socket),
      connectionWork,
      upgradeReq,
      connId: client.connId,
      getResolvedAuth: () => ({ mode: "none", allowTailscale: false }),
      getClient: () => client,
      buildRequestContext: () => context,
      extraHandlers: { "chat.send": run },
      close: (code, reason) => socket.close(code, reason),
      isClosed: () => socket.readyState >= WebSocket.CLOSING,
      send: (frame) => {
        if (socket.readyState !== WebSocket.OPEN) {
          return { kind: "unavailable" };
        }
        socket.send(JSON.stringify(frame));
        return { kind: "sent" };
      },
    });
    handler.clients.add(client);
    socket.once("close", () => {
      beforeClose?.();
      connection.abort();
      handler.clients.delete(client);
      disconnected.resolve();
    });
    attachGatewayWsMessageHandler(handler);
    connected.resolve(handler);
  });
  const address = wss.address();
  if (!address || typeof address === "string") {
    throw new Error("Missing WebSocket address");
  }
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await once(socket, "open");
  const handler = await connected.promise;
  return {
    connectionWork,
    handler,
    send: () =>
      socket.send(
        JSON.stringify({
          type: "req",
          id: "chat",
          method: "chat.send",
          params: { sessionKey, message: "hello", idempotencyKey: "preparation-test" },
        }),
      ),
    disconnect: async () => {
      socket.close();
      await disconnected.promise;
    },
    cleanup: async () => {
      socket.terminate();
      await disconnected.promise;
      await connectionWork.drain();
      await new Promise<void>((resolve, reject) => {
        wss.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    },
  };
}

it.for(["projection", "input recovery", "projection resolution race", "admitted handler"] as const)(
  "bounds disconnected chat.send at %s",
  async (stage, { signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {} } },
        plugins: { enabled: false },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, sessionId: "preparation" },
        { sessionId: "preparation", updatedAt: 1 },
      );
      const gate = createRequestGate(signal);
      const lifetime = new GatewayRequestEntryLifetime();
      const recovery = createAgentDatabaseStartupObservation(new Map(), signal);
      const recoveryStage = stage === "input recovery";
      const admitted = stage === "admitted handler";
      const racing = stage === "projection resolution race";
      const deferred = new Map<string, () => Promise<void>>();
      const liveWaiterStarted = createDeferredCore();
      let replay: Promise<void> | undefined;
      let recoveryWaiters = 0;
      if (recoveryStage) {
        deferred.set(sessionKey, () => {
          if (++recoveryWaiters === 2) {
            liveWaiterStarted.resolve();
          }
          return (replay ??= gate.wait().then(() => {
            deferred.delete(sessionKey);
          }));
        });
        recovery.registerInputRecovery("main", {
          sessions: new Map([[sessionKey, Promise.resolve()]]),
          completion: Promise.resolve(),
          deferred,
        });
      }
      const context = createDirectChatContext({
        getRuntimeConfig: () => cfg,
        requestEntryLifetime: lifetime,
        agentDatabaseStartup: recovery,
        ensureSessionRowProjection: admitted || recoveryStage ? async () => {} : gate.wait,
      });
      const persisted = vi.fn();
      const run = vi.fn<GatewayRequestHandler>(async (options) => {
        const authority = readGatewayRequestMutationAuthority(options);
        await gate.wait();
        authority.assertCurrent();
        expect(options.signal?.aborted).not.toBe(true);
        persisted();
        options.respond(true);
      });
      const harness = await openChatSocket(context, run, racing ? gate.release : undefined);
      let liveWaiter: Promise<void> | undefined;
      let liveSettled = false;
      try {
        harness.send();
        await gate.entered;
        expect(harness.connectionWork.hasPendingWork).toBe(true);
        if (recoveryStage) {
          liveWaiter = Promise.resolve(
            waitForAgentInputAdmission("main", { owner: recovery, cfg, sessionKey }),
          ).then(() => {
            liveSettled = true;
          });
          await liveWaiterStarted.promise;
        }
        await harness.disconnect();
        if (admitted) {
          expect(harness.connectionWork.hasPendingWork).toBe(true);
          await lifetime.waitForPendingEntries();
          expect(harness.connectionWork.hasPendingWork).toBe(true);
          expect(run).toHaveBeenCalledOnce();
          gate.release();
        }
        await vi.waitFor(() => expect(harness.connectionWork.hasPendingWork).toBe(false));
        await lifetime.waitForPendingEntries();
        expect([...harness.handler.clients.authorityClients]).toEqual([]);
        expect(getActiveGatewayRootWorkCount()).toBe(0);
        if (recoveryStage) {
          expect(recovery.isAgentInputRecoveryPending("main")).toBe(true);
          expect(liveSettled).toBe(false);
        }
        expect(run).toHaveBeenCalledTimes(admitted ? 1 : 0);
      } finally {
        gate.release();
        await liveWaiter;
        await harness.cleanup();
      }
      expect(persisted).toHaveBeenCalledTimes(admitted ? 1 : 0);
      expect(recovery.hasPendingAgents).toBe(false);
    }),
);

it("preserves a nested chat send from an admitted handler after disconnect", async ({ signal }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey, sessionId: "preparation" },
      { sessionId: "preparation", updatedAt: 1 },
    );
    const gate = createRequestGate(signal);
    const context = createDirectChatContext({
      getRuntimeConfig: () => cfg,
      ensureSessionRowProjection: async () => {},
    });
    context.resolveGatewayContext = () => context;
    const nested = vi.fn();
    const completed = createDeferredCore();
    let failure: unknown;
    const run: GatewayRequestHandler = async (options) => {
      if (options.params.message === "nested") {
        expect(options.client?.connectionSignal?.aborted).toBe(true);
        nested();
        options.respond(true, { completed: true });
        return;
      }
      context.ensureSessionRowProjection = gate.wait;
      try {
        await dispatchGatewayMethodInProcess("chat.send", {
          sessionKey,
          message: "nested",
          idempotencyKey: "nested-send",
        });
        options.respond(true);
      } catch (error) {
        failure = error;
      } finally {
        completed.resolve();
      }
    };
    const registry = createRequestGatewayMethodRegistry({ "chat.send": run });
    context.getGatewayMethodRegistry = () => registry;
    const harness = await openChatSocket(context, run);
    try {
      harness.send();
      await gate.entered;
      await harness.disconnect();
      gate.release();
      await completed.promise;
      expect(failure).toBeUndefined();
      expect(nested).toHaveBeenCalledOnce();
    } finally {
      gate.release();
      await harness.cleanup();
    }
  });
});
