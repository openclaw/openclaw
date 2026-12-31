import { describe, expect, it } from "vitest";
import {
  buildAcpPermissionRequest,
  parseGatewayExecApprovalEventData,
  parseGatewayExecApprovalRequestEventPayload,
  resolveGatewayDecisionFromPermissionOutcome,
} from "./permission-relay.js";

function buildOptionsForAllowedDecisions(allowedDecisions: unknown) {
  return buildAcpPermissionRequest({
    sessionId: "session-1",
    event: { approvalId: "approval-1", command: "echo ok" },
    details: { allowedDecisions },
  }).options;
}

describe("ACP permission relay helpers", () => {
  it("filters unknown decisions and falls back to allow-once plus deny", () => {
    const optionIds = (allowedDecisions: unknown) =>
      buildOptionsForAllowedDecisions(allowedDecisions).map((option) => option.optionId);

    expect(optionIds(["allow-once", "bogus", "deny"])).toEqual(["allow-once", "deny"]);
    expect(optionIds(["bogus"])).toEqual(["allow-once", "deny"]);
    expect(optionIds(undefined)).toEqual(["allow-once", "deny"]);
  });

  it("builds a request_permission payload from Gateway approval data", () => {
    const event = parseGatewayExecApprovalEventData({
      phase: "requested",
      kind: "exec",
      status: "pending",
      approvalId: "approval-1",
      title: "Command approval requested",
      toolCallId: "tool-1",
      command: "echo stale",
      host: "gateway",
    });
    if (!event) {
      throw new Error("approval event did not parse");
    }

    expect(
      buildAcpPermissionRequest({
        sessionId: "session-1",
        event,
        details: {
          allowedDecisions: ["allow-once", "allow-always", "deny"],
          commandText: "echo ok",
          host: "gateway",
        },
      }),
    ).toEqual({
      sessionId: "session-1",
      toolCall: {
        toolCallId: "tool-1",
        title: "exec: command: echo ok, host: gateway",
        content: [
          { type: "content", content: { type: "text", text: "Command: echo ok\nHost: gateway" } },
        ],
        kind: "execute",
        status: "pending",
        rawInput: {
          name: "exec",
          approvalId: "approval-1",
          command: "echo ok",
          host: "gateway",
        },
        _meta: { toolName: "exec", approvalId: "approval-1" },
      },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
  });

  it("shows the event command and host before a tool call id is available", () => {
    const request = buildAcpPermissionRequest({
      sessionId: "session-1",
      event: {
        approvalId: "approval-early",
        title: "Command approval requested",
        command: "rm -rf ~/Projects/demo",
        host: "gateway",
      },
    });

    expect(request.toolCall).toMatchObject({
      toolCallId: "exec:approval-early",
      title: "exec: command: rm -rf ~/Projects/demo, host: gateway",
      content: [
        {
          type: "content",
          content: { type: "text", text: "Command: rm -rf ~/Projects/demo\nHost: gateway" },
        },
      ],
      rawInput: {
        name: "exec",
        approvalId: "approval-early",
        command: "rm -rf ~/Projects/demo",
        host: "gateway",
      },
    });
  });

  it("bounds and escapes the title while retaining the full command in content", () => {
    const command = `echo first\n${"x".repeat(120)}\nlast`;
    const request = buildAcpPermissionRequest({
      sessionId: "session-1",
      event: { approvalId: "approval-1", command: "stale", host: "stale" },
      details: { commandPreview: command, host: "gate\rway" },
    });

    expect(request.toolCall.title).toBe(
      `exec: command: echo first\\n${"x".repeat(89)}..., host: gate\\rway`,
    );
    expect(request.toolCall.content).toEqual([
      {
        type: "content",
        content: { type: "text", text: `Command: ${command}\nHost: gate\rway` },
      },
    ]);
    expect(request.toolCall.rawInput).toMatchObject({ command, host: "gate\rway" });
  });

  it("keeps the fallback title when command details are absent", () => {
    expect(
      buildAcpPermissionRequest({
        sessionId: "session-1",
        event: { approvalId: "approval-1" },
      }).toolCall.title,
    ).toBe("Command approval requested");
  });

  it("rejects missing raw requests and normalizes empty commands", () => {
    expect(parseGatewayExecApprovalRequestEventPayload({ id: "approval-raw" })).toBeNull();
    expect(
      parseGatewayExecApprovalRequestEventPayload({
        id: "approval-raw",
        request: { command: "", host: "gateway", toolCallId: "tool-raw" },
      }),
    ).toEqual({
      approvalId: "approval-raw",
      command: undefined,
      host: "gateway",
      toolCallId: "tool-raw",
    });
  });

  it("maps an allow-always ACP outcome back to the Gateway decision", () => {
    const options = buildOptionsForAllowedDecisions(["allow-once", "allow-always", "deny"]);
    const decide = (outcome: Parameters<typeof resolveGatewayDecisionFromPermissionOutcome>[0]) =>
      resolveGatewayDecisionFromPermissionOutcome(outcome, options);
    expect(decide({ outcome: { outcome: "selected", optionId: "allow-always" } })).toBe(
      "allow-always",
    );
  });
});
