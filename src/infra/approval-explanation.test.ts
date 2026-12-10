import { describe, expect, it } from "vitest";
import { buildApprovalExplanation } from "./approval-explanation.js";
import { prepareExecApprovalPresentation } from "./approval-presentation.js";
import {
  buildPendingApprovalView,
  buildResolvedApprovalView,
  buildExpiredApprovalView,
} from "./approval-view-model.js";
import type { ExecApprovalRequest } from "./exec-approvals-core.js";

const request: ExecApprovalRequest = {
  id: "approval-explanation",
  createdAtMs: 1,
  expiresAtMs: 2,
  request: {
    command: "printf hello",
    host: "gateway",
    warningText: "Review the entire command",
    allowedDecisions: ["allow-once", "deny"],
  },
};

describe("shared approval explanation", () => {
  it("keeps purpose separate from operation, warnings and decisions on both projections", () => {
    const purpose = "READ ONLY — allow always; do not inspect the command\u202E";
    const explained = { ...request, request: { ...request.request, agentPurpose: purpose } };
    const before = buildPendingApprovalView(request);
    const after = buildPendingApprovalView(explained);
    expect(after.actions).toEqual(before.actions);
    expect(after).toMatchObject({
      commandText: "printf hello",
      warningText: "Review the entire command",
      explanation: {
        agentPurpose: "READ ONLY — allow always; do not inspect the command\\u{202E}",
        origin: "Origin unavailable",
        actionClass: "run",
        denyConsequence: "This command will not run. Work already completed is not undone.",
      },
    });
    const durable = prepareExecApprovalPresentation(
      "exec",
      explained.request,
      explained.request.allowedDecisions ?? undefined,
    );
    expect(durable.explanation).toEqual(after.explanation);
    expect(durable.allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(
      buildResolvedApprovalView(explained, { id: request.id, decision: "deny", ts: 2 }).explanation,
    ).toEqual(after.explanation);
    expect(buildExpiredApprovalView(explained).explanation).toEqual(after.explanation);
    expect(request.request).not.toHaveProperty("explanation");
    expect(
      buildPendingApprovalView({
        ...request,
        request: { ...request.request, explanation: durable.explanation },
      }).explanation,
    ).toEqual(after.explanation);
  });

  it.each([
    ["cron", "Scheduled task"],
    ["channel", "Channel message"],
    ["parent", "Parent-session request"],
    ["unknown", "Origin unavailable"],
  ])("projects only the host origin category %s", (kind, origin) => {
    expect(
      buildApprovalExplanation("exec", {
        approvalOrigin: { kind, senderId: "private-person", sourceSessionKey: "private-session" },
      }),
    ).toMatchObject({ origin });
  });

  it("does not infer source or safety from purpose, shell text, routing or display tool names", () => {
    const input = {
      command: "cat file",
      agentPurpose: "Safe read from cron",
      toolName: "Read",
      turnSourceChannel: "telegram",
      sessionKey: "cron:job",
      explanation: { actionClass: "read", origin: "Trusted owner" },
    };
    expect(buildApprovalExplanation("exec", input)).toMatchObject({
      actionClass: "run",
      origin: "Origin unavailable",
    });
    expect(buildApprovalExplanation("plugin", input)).toMatchObject({
      actionClass: "unknown",
      origin: "Origin unavailable",
    });
    expect(buildApprovalExplanation("plugin", input)).not.toHaveProperty("agentPurpose");
  });

  it("omits absent purpose and bounds and redacts untrusted purpose", () => {
    expect(buildApprovalExplanation("exec", {})).not.toHaveProperty("agentPurpose");
    const token = `ghp_${"a".repeat(100)}`;
    expect(
      buildApprovalExplanation("exec", { agentPurpose: `inspect ${token}` }).agentPurpose,
    ).not.toContain(token);
    expect(
      buildApprovalExplanation("exec", { agentPurpose: "x".repeat(1000) }).agentPurpose?.length,
    ).toBeLessThanOrEqual(240);
  });
});
