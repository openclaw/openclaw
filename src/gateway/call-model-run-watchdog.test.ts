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

it("accepts a legacy Gateway's final after 100 seconds without a tick", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const accepted = createDeferred();
    const final = createDeferred<() => void>();
    server.on("connection", (ws) => {
      sendMinimalGatewayConnectChallenge(ws);
      ws.on("message", (data) => {
        const { id, method } = parseMinimalGatewayRequestFrame(data);
        if (!id) {
          return;
        }
        if (method === "connect") {
          sendMinimalGatewayResponse(
            ws,
            id,
            buildMinimalGatewayHelloOkPayload({
              methods: ["agent"],
              policy: {
                maxPayload: 1_000_000,
                maxBufferedBytes: 1_000_000,
                tickIntervalMs: 30_000,
              },
            }),
          );
        } else if (method === "agent") {
          sendMinimalGatewayResponse(ws, id, { status: "accepted" });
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
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      const reply = callGateway({
        url: `ws://127.0.0.1:${address.port}`,
        token: "synthetic-test-token",
        method: "agent",
        params: { modelRun: true },
        caps: ["model-run-output"],
        expectFinal: true,
        timeoutMs: 120_000,
        onAccepted: () => accepted.resolve(),
      });
      await Promise.race([accepted.promise, reply]);
      vi.advanceTimersByTime(100_000);
      (await final.promise)();
      await expect(reply).resolves.toEqual({ status: "ok" });
    } finally {
      vi.useRealTimers();
      await closeMinimalGatewayServer(server);
    }
  });
});
