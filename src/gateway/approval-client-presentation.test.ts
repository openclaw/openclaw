import { describe, expect, it } from "vitest";
import { prepareExecApprovalPresentation } from "../infra/approval-presentation.js";
import {
  approvalEventForClient,
  approvalForClient,
  approvalRequestForClient,
} from "./approval-client-presentation.js";

const caps = ["approval-explanations"];
const request = {
  command: "printf hello",
  agentPurpose: "Inspect local state",
  approvalOrigin: { kind: "parent" },
};
const presentation = prepareExecApprovalPresentation("exec", request, ["allow-once", "deny"]);
const snapshot = { id: "approval-1", status: "pending", presentation };

describe("approval explanation capability", () => {
  it("keeps canonical old-client snapshots unchanged without mutating stored presentation", () => {
    const legacy = approvalForClient(snapshot);
    expect(legacy.presentation).not.toHaveProperty("explanation");
    expect(legacy.presentation.allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(approvalForClient(snapshot, caps)).toBe(snapshot);
    expect(snapshot.presentation).toHaveProperty("explanation.agentPurpose", "Inspect local state");
  });

  it("strips raw host facts from both audiences, giving opted-in cards only the safe projection", () => {
    expect(approvalRequestForClient(request, "exec")).toEqual({ command: "printf hello" });
    expect(approvalRequestForClient(request, "exec", caps)).toEqual({
      command: "printf hello",
      explanation: presentation.explanation,
    });
    expect(request).toHaveProperty("approvalOrigin.kind", "parent");
  });

  it.each(["exec.approval.requested", "exec.approval.resolved"])(
    "negotiates %s without changing id or decision",
    (event) => {
      const payload = { id: "approval-1", decision: "deny", request };
      expect(approvalEventForClient(event, payload)).toEqual({
        ...payload,
        request: { command: "printf hello" },
      });
      expect(approvalEventForClient(event, payload, caps)).toEqual({
        ...payload,
        request: { command: "printf hello", explanation: presentation.explanation },
      });
    },
  );

  it("negotiates session approval events including terminal snapshots", () => {
    const payload = {
      sessionKey: "agent:main:test",
      phase: "terminal",
      approval: { ...snapshot, status: "denied", decision: "deny" },
    };
    expect(approvalEventForClient("session.approval", payload)).toEqual({
      ...payload,
      approval: approvalForClient(payload.approval),
    });
    expect(approvalEventForClient("session.approval", payload, caps)).toBe(payload);
  });
});
