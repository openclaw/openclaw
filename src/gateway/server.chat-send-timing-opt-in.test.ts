import { expect, it } from "vitest";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createBroadcastPeer } from "./server-broadcast.test-support.js";
import { createGatewayConnectionState } from "./server-connection-state.js";
import { createSessionRowProjection } from "./session-row-projection.js";

it("delivers chat send diagnostics only to opted-in recipients with read access before numbering", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const state = createGatewayConnectionState({
      cfg: {},
      scheduler: createTestGatewayScheduler(),
      bootId: "timing",
    });
    const projection = await createSessionRowProjection({ cfg: {}, modelCatalog: [] });
    const detach = state.attachSessionRowProjection(projection);
    try {
      const caps = ["chat-send-timing"];
      const ordinary = createBroadcastPeer("ordinary", true, { caps: [] });
      const legacy = createBroadcastPeer("legacy", true, { scopes: ["operator.admin"] });
      const diagnostic = createBroadcastPeer("tracing", true, { caps });
      const denied = createBroadcastPeer("no-read", true, { caps, scopes: ["operator.pairing"] });
      const elsewhere = createBroadcastPeer("other", true, { caps });
      const peers = [ordinary, legacy, diagnostic, denied, elsewhere];
      for (const { client } of peers) {
        state.clients.add(client);
      }
      const targets = new Set(peers.slice(0, 4).map(({ client }) => client.connId));
      const payload = { sessionKey: "agent:main:current", agentId: "main", runId: "active" };
      state.broadcast("tick", {});
      for (const phase of [
        "dispatch-started",
        "first-assistant-event",
        "post-dispatch-completed",
      ]) {
        state.broadcastToConnIds("chat.send_timing", { ...payload, phase }, targets, {
          dropIfSlow: true,
        });
      }
      state.broadcast("tick", {});
      for (const peer of [ordinary, legacy, denied, elsewhere]) {
        expect.soft(peer.frames.map(({ event, seq }) => [event, seq])).toEqual([
          ["tick", 1],
          ["tick", 2],
        ]);
      }
      expect(diagnostic.frames.map(({ event, seq }) => [event, seq])).toEqual([
        ["tick", 1],
        ["chat.send_timing", 2],
        ["chat.send_timing", 3],
        ["chat.send_timing", 4],
        ["tick", 5],
      ]);
    } finally {
      detach();
      projection.dispose();
      await state.mentionInbox.dispose();
    }
  });
});
