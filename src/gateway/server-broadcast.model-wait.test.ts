import { expect, it } from "vitest";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { makeClient } from "./server-broadcast.test-helpers.js";
import { GatewayClientRegistry } from "./server/client-registry.js";

it.each([
  { cap: "model-wait-status", phase: "waiting_for_model", waitReason: "response", targeted: false },
  { cap: "model-wait-status", phase: "waiting_for_model", waitReason: "response", targeted: true },
  { cap: "device-wait-status", phase: "waiting_for_device", targeted: false },
  { cap: "device-wait-status", phase: "waiting_for_device", targeted: true },
])("sends $phase only to capable clients (targeted=$targeted)", ({ cap, targeted, ...wait }) => {
  const legacy = makeClient("legacy", "operator", ["operator.read"]);
  const current = makeClient("current", "operator", ["operator.read"]);
  current.client.connect.caps = [cap];
  const broadcaster = createGatewayBroadcaster({
    clients: new GatewayClientRegistry([legacy.client, current.client]),
  });
  const publish = (payload: unknown) => {
    if (targeted) {
      broadcaster.broadcastToConnIds("chat", payload, new Set(["legacy", "current"]));
    } else {
      broadcaster.broadcast("chat", payload);
    }
  };
  const status = { runId: "run", sessionKey: "agent:main:wait", state: "status" };
  publish({ ...status, ...wait });
  expect(legacy.socket.send).not.toHaveBeenCalled();
  expect(current.socket.send).toHaveBeenCalledOnce();
  expect(current.socket.send.mock.calls.map(([raw]) => JSON.parse(raw).payload)).toEqual([
    { ...status, ...wait },
  ]);

  publish({ ...status, phase: "starting_model" });
  publish({ ...status, state: "aborted" });
  expect(legacy.socket.send).toHaveBeenCalledTimes(2);
  expect(current.socket.send).toHaveBeenCalledTimes(3);
});
