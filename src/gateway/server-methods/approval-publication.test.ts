import { describe, expect, it, vi } from "vitest";
import type { ExecApprovalForwarder } from "../../infra/exec-approval-forwarder.js";
import type { ExecApprovalRequestPayload } from "../../infra/exec-approvals.js";
import type { PluginApprovalRequestPayload } from "../../infra/plugin-approvals.js";
import type { SystemAgentApprovalRequestPayload } from "../../infra/system-agent-approvals.js";
import type { ExecApprovalRecord } from "../exec-approval-manager.js";
import {
  createPendingRecord,
  PARENT_SESSION_KEY,
  SOURCE_SESSION_KEY,
} from "../operator-approval-session-events.test-support.js";
import type { OperatorApprovalRecord } from "../operator-approval-store.js";
import { publishAppliedApprovalResolution } from "./approval-publication.js";
import { createContext } from "./approval.test-support.js";

type ApprovalRequest =
  | ExecApprovalRequestPayload
  | PluginApprovalRequestPayload
  | SystemAgentApprovalRequestPayload;

function createForwarder(): ExecApprovalForwarder {
  return {
    handleRequested: vi.fn(async () => false),
    handleResolved: vi.fn(async () => {}),
    handlePluginApprovalRequested: vi.fn(async () => false),
    handlePluginApprovalResolved: vi.fn(async () => {}),
    handleSystemAgentApprovalRequested: vi.fn(async () => false),
    handleSystemAgentApprovalResolved: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
}

function createTerminalRecord(params: {
  id: string;
  kind: OperatorApprovalRecord["kind"];
  status: "denied" | "expired" | "cancelled";
}): OperatorApprovalRecord {
  const pending = createPendingRecord({
    id: params.id,
    audienceSessionKeys: [SOURCE_SESSION_KEY, PARENT_SESSION_KEY],
  });
  const presentation: OperatorApprovalRecord["presentation"] =
    params.kind === "exec"
      ? pending.presentation
      : params.kind === "plugin"
        ? {
            kind: "plugin",
            title: "Review action",
            description: "Review the selected tool",
            severity: "warning",
            allowedDecisions: ["allow-once", "allow-always", "deny"],
          }
        : {
            kind: "system-agent",
            title: "OpenClaw change",
            description: "Update the setting",
            proposalHash: "a".repeat(64),
            allowedDecisions: ["allow-once", "deny"],
          };
  return {
    ...pending,
    kind: params.kind,
    status: params.status,
    presentation,
    decision: params.status === "denied" ? "deny" : null,
    terminalReason:
      params.status === "denied" ? "user" : params.status === "expired" ? "timeout" : "run-aborted",
    updatedAtMs: 2,
    resolvedAtMs: 2,
    resolver: { kind: "device", id: "reviewer-device" },
  };
}

function createLiveRecord(
  id: string,
  request: ApprovalRequest,
): ExecApprovalRecord<ApprovalRequest> {
  return {
    id,
    request,
    createdAtMs: 1_000,
    expiresAtMs: 6_000,
    resolvedBy: null,
  };
}

function createSystemAgentPayload(): SystemAgentApprovalRequestPayload {
  return {
    title: "OpenClaw change",
    description: "Update the setting",
    command: "set agents.defaults.memorySearch.provider to openai",
    proposalHash: "a".repeat(64),
    allowedDecisions: ["allow-once", "deny"],
    sessionId: "session-1",
  };
}

async function publishSystemAgentTerminal(status: "denied" | "expired" | "cancelled") {
  const forwarder = createForwarder();
  await publishAppliedApprovalResolution({
    record: createTerminalRecord({ id: "system-agent:1", kind: "system-agent", status }),
    liveRecord: createLiveRecord("system-agent:1", createSystemAgentPayload()),
    context: createContext(),
    forwarder,
  });
  return forwarder;
}

describe("publishAppliedApprovalResolution for OpenClaw changes", () => {
  it("leaves the denied chat outcome to the owner", async () => {
    const forwarder = await publishSystemAgentTerminal("denied");
    expect(forwarder.handleSystemAgentApprovalResolved).not.toHaveBeenCalled();
  });

  it.each(["expired", "cancelled"] as const)(
    "tells the chat when a change is %s",
    async (status) => {
      const forwarder = await publishSystemAgentTerminal(status);
      expect(forwarder.handleSystemAgentApprovalResolved).toHaveBeenCalledTimes(1);
      expect(forwarder.handleSystemAgentApprovalResolved).toHaveBeenCalledWith(
        expect.objectContaining({ id: "system-agent:1", terminalStatus: status }),
      );
    },
  );
});

describe("publishAppliedApprovalResolution terminal status", () => {
  it.each(["exec", "plugin"] as const)(
    "carries the expired terminal status for %s approvals",
    async (kind) => {
      const context = createContext();
      const forwarder = createForwarder();
      const id = `${kind}:1`;
      const request: ApprovalRequest =
        kind === "exec"
          ? { command: "echo hello" }
          : { title: "Review action", description: "Review the selected tool" };
      await publishAppliedApprovalResolution({
        record: createTerminalRecord({ id, kind, status: "expired" }),
        liveRecord: createLiveRecord(id, request),
        context,
        forwarder,
      });
      const handleResolved =
        kind === "exec" ? forwarder.handleResolved : forwarder.handlePluginApprovalResolved;
      expect(handleResolved).toHaveBeenCalledTimes(1);
      expect(handleResolved).toHaveBeenCalledWith(
        expect.objectContaining({
          id,
          decision: "deny",
          terminalStatus: "expired",
        }),
      );
      expect(context.approvalEvents?.publishResolved).toHaveBeenCalledWith(
        kind,
        expect.objectContaining({ id, terminalStatus: "expired" }),
      );
    },
  );
});
