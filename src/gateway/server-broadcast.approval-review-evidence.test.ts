import { expect, it } from "vitest";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { makeClient } from "./server-broadcast.test-helpers.js";
import { GatewayClientRegistry } from "./server/client-registry.js";

const presentation = {
  kind: "plugin",
  title: "Allow Pat to use write?",
  description: "Pat is a participant in this session.",
  detail: '{"path":"notes.txt"}',
  severity: "warning",
  allowedDecisions: ["allow-once", "deny"],
};

it.each([
  [
    "plugin.approval.requested",
    {
      id: "plugin:1",
      canDecide: true,
      request: { title: "Allow Pat to use write?", hasReviewEvidence: true },
    },
    {
      id: "plugin:1",
      canDecide: true,
      request: { title: "Allow Pat to use write?" },
    },
  ],
  [
    "session.approval",
    {
      sessionKey: "agent:main:shared",
      phase: "pending",
      approval: { id: "plugin:1", presentation: { ...presentation, hasReviewEvidence: true } },
    },
    {
      sessionKey: "agent:main:shared",
      phase: "pending",
      approval: { id: "plugin:1", presentation },
    },
  ],
  [
    "plugin.approval.requested",
    {
      id: "plugin:2",
      request: {
        title: "Allow Pat to use write?",
        scope: { kind: "participant-session-grant", participant: "Pat", tool: "write" },
        allowedDecisions: ["allow-once", "allow-always", "deny"],
      },
    },
    {
      id: "plugin:2",
      request: { title: "Allow Pat to use write?", allowedDecisions: ["allow-once", "deny"] },
    },
  ],
  [
    "plugin.approval.resolved",
    {
      id: "plugin:2",
      decision: "allow-always",
      request: {
        title: "Allow Pat to use write?",
        scope: { kind: "participant-session-grant", participant: "Pat", tool: "write" },
        allowedDecisions: ["allow-once", "allow-always", "deny"],
      },
    },
    {
      id: "plugin:2",
      decision: "allow-always",
      request: {
        title: "Allow Pat to use write?",
        allowedDecisions: ["allow-once", "allow-always", "deny"],
      },
    },
  ],
])(
  "sends %s participant extensions only to clients that declared them",
  (event, payload, released) => {
    const legacy = makeClient("legacy", "operator", ["operator.admin"]);
    const current = makeClient("current", "operator", ["operator.admin"]);
    current.client.connect.caps = ["approval-review-evidence"];
    const broadcaster = createGatewayBroadcaster({
      clients: new GatewayClientRegistry([legacy.client, current.client]),
      canReceiveSessionEvent: () => true,
    });
    broadcaster.broadcastToConnIds(event, payload, new Set(["legacy", "current"]));
    const sent = (socket: typeof legacy.socket) =>
      socket.send.mock.calls.map(([raw]) => JSON.parse(raw).payload);
    expect(sent(legacy.socket)).toEqual([released]);
    expect(sent(current.socket)).toEqual([payload]);
  },
);
