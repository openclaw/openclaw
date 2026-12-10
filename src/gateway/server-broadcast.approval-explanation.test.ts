import { expect, it } from "vitest";
import { broadcastFor, createBroadcastPeer } from "./server-broadcast.test-support.js";

it.each([false, true])(
  "negotiates approval explanations per client without changing decisions (targeted=%s)",
  (targeted) => {
    const legacy = createBroadcastPeer("legacy", true, { scopes: ["operator.approvals"] });
    const current = createBroadcastPeer("current", true, {
      scopes: ["operator.approvals"],
      caps: ["approval-explanations"],
    });
    const broadcaster = broadcastFor([legacy, current]);
    const publish = (event: string, payload: unknown) =>
      targeted
        ? broadcaster.broadcastToConnIds(event, payload, new Set(["legacy", "current"]))
        : broadcaster.broadcast(event, payload);
    const request = {
      command: "printf hello",
      agentPurpose: "Inspect workspace",
      approvalOrigin: { kind: "cron" },
      allowedDecisions: ["allow-once", "deny"],
    };
    const payload = { id: "approval-1", request, createdAtMs: 1, expiresAtMs: 2 };
    publish("exec.approval.requested", payload);
    const oldPayload = legacy.frames[0]?.payload;
    const newPayload = current.frames[0]?.payload;
    expect(oldPayload).toEqual({
      ...payload,
      request: { command: "printf hello", allowedDecisions: ["allow-once", "deny"] },
    });
    expect(newPayload).toEqual({
      ...payload,
      request: {
        command: "printf hello",
        allowedDecisions: ["allow-once", "deny"],
        explanation: {
          agentPurpose: "Inspect workspace",
          origin: "Scheduled task",
          actionClass: "run",
          denyConsequence: "This command will not run. Work already completed is not undone.",
        },
      },
    });
    expect(request).toHaveProperty("approvalOrigin.kind", "cron");
    publish("exec.approval.resolved", { ...payload, decision: "deny" });
    expect(legacy.frames[1]?.payload).toMatchObject({ id: "approval-1", decision: "deny" });
    expect(current.frames[1]?.payload).toMatchObject({
      id: "approval-1",
      decision: "deny",
      request: { explanation: { actionClass: "run" } },
    });
  },
);
