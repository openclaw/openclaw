import { expect, it } from "vitest";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { makeClient } from "./server-broadcast.test-helpers.js";
import { GatewayClientRegistry } from "./server/client-registry.js";

it("sends purgeable disk space in node.hostStats only to clients that declared it", () => {
  const released = makeClient("released", "operator", ["operator.read"]);
  const current = makeClient("current", "operator", ["operator.read"]);
  current.client.connect.caps = ["purgeable-disk-v1"];
  const { broadcast } = createGatewayBroadcaster({
    clients: new GatewayClientRegistry([released.client, current.client]),
  });
  const plain = {
    cpuCount: 4,
    memoryTotalBytes: 8192,
    memoryFreeBytes: 4096,
    diskTotalBytes: 500,
    diskAvailableBytes: 16,
    updatedAtMs: 1,
  };
  const withPurgeable = { ...plain, diskAvailableWithPurgeableBytes: 485 };
  broadcast("node.hostStats", { nodeId: "mac", hostStats: withPurgeable }, { dropIfSlow: true });
  broadcast("node.hostStats", { nodeId: "linux", hostStats: plain }, { dropIfSlow: true });
  const sent = (socket: typeof released.socket) =>
    socket.send.mock.calls.map(([raw]) => JSON.parse(raw).payload);
  expect(sent(released.socket)).toEqual([
    { nodeId: "mac", hostStats: plain },
    { nodeId: "linux", hostStats: plain },
  ]);
  expect(sent(current.socket)).toEqual([
    { nodeId: "mac", hostStats: withPurgeable },
    { nodeId: "linux", hostStats: plain },
  ]);
});
