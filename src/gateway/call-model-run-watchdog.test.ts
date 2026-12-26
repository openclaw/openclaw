import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createDeferred } from "../../test/helpers/promise.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { callGateway } from "./call.js";
import {
  buildMinimalGatewayHelloOkPayload,
  closeMinimalGatewayServer,
  parseMinimalGatewayRequestFrame,
  sendMinimalGatewayConnectChallenge,
  sendMinimalGatewayResponse,
} from "./minimal-gateway.test-helpers.js";

it.each([
  { method: "agent", elapsedMs: 100_000, description: "a legacy model final without a tick" },
  {
    method: "health",
    elapsedMs: 60_000,
    description: "an ordinary configured RPC beyond the client default",
  },
])("receives $description after $elapsedMs ms", async ({ method, elapsedMs }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const receivedAcceptance = createDeferred();
    const final = createDeferred<() => void>();
    server.on("connection", (ws) => {
      sendMinimalGatewayConnectChallenge(ws);
      ws.on("message", (data) => {
        const { id, method: requested } = parseMinimalGatewayRequestFrame(data);
        if (!id) {
          return;
        }
        if (requested === "connect") {
          sendMinimalGatewayResponse(
            ws,
            id,
            buildMinimalGatewayHelloOkPayload({
              methods: [method],
              policy: {
                maxPayload: 1_000_000,
                maxBufferedBytes: 1_000_000,
                tickIntervalMs: 30_000,
              },
            }),
          );
        } else if (requested === method) {
          if (method === "agent") {
            sendMinimalGatewayResponse(ws, id, { status: "accepted" });
          }
          final.resolve(() => sendMinimalGatewayResponse(ws, id, { status: "ok" }));
        }
      });
    });
    try {
      await once(server, "listening");
      const address = server.address();
      if (typeof address !== "object" || !address) {
        throw new Error("missing test server address");
      }
      if (method === "agent") {
        vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      }
      const reply = callGateway({
        url: `ws://127.0.0.1:${address.port}`,
        token: "synthetic-test-token",
        method,
        ...(method === "agent"
          ? {
              params: { modelRun: true },
              caps: ["model-run-output"],
              expectFinal: true,
              timeoutMs: 120_000,
              onAccepted: () => receivedAcceptance.resolve(),
            }
          : {
              config: { gateway: { callTimeoutMs: 75_000 } },
              onHelloOk: () => {
                vi.useFakeTimers({
                  toFake: ["setTimeout", "clearTimeout"],
                  shouldClearNativeTimers: true,
                });
              },
            }),
      });
      const outcome = expect(reply).resolves.toEqual({ status: "ok" });
      if (method === "agent") {
        await Promise.race([receivedAcceptance.promise, outcome]);
      }
      const sendReply = await Promise.race([
        final.promise,
        reply.then(() => {
          throw new Error("unexpected early response");
        }),
      ]);
      vi.advanceTimersByTime(elapsedMs);
      sendReply();
      await outcome;
    } finally {
      vi.useRealTimers();
      await closeMinimalGatewayServer(server);
    }
  });
});
