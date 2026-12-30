import { describe, expect, it, vi } from "vitest";
import type { ExecApprovalForwarder } from "../../infra/exec-approval-forwarder.js";
import { publishAppliedApprovalResolution } from "./approval-publication.js";

type PublishParams = Parameters<typeof publishAppliedApprovalResolution>[0];

async function publishSystemAgentTerminal(status: "denied" | "expired" | "cancelled") {
  const handleSystemAgentApprovalResolved = vi.fn(async () => {});
  await publishAppliedApprovalResolution({
    record: {
      id: "system-agent:1",
      kind: "system-agent",
      status,
      decision: status === "denied" ? "deny" : undefined,
      resolvedAtMs: 1,
    } as unknown as PublishParams["record"],
    liveRecord: { request: {}, resolvedBy: null } as unknown as PublishParams["liveRecord"],
    context: {
      broadcast: vi.fn(),
      broadcastToConnIds: vi.fn(),
    } as unknown as PublishParams["context"],
    forwarder: { handleSystemAgentApprovalResolved } as unknown as ExecApprovalForwarder,
  });
  return handleSystemAgentApprovalResolved;
}

describe("publishAppliedApprovalResolution for OpenClaw changes", () => {
  it("leaves the denied chat outcome to the owner", async () => {
    expect(await publishSystemAgentTerminal("denied")).not.toHaveBeenCalled();
  });

  it.each(["expired", "cancelled"] as const)(
    "tells the chat when a change is %s",
    async (status) => {
      const forwarded = await publishSystemAgentTerminal(status);
      expect(forwarded).toHaveBeenCalledTimes(1);
      expect(forwarded).toHaveBeenCalledWith(expect.objectContaining({ terminalStatus: status }));
    },
  );
});

describe("publishAppliedApprovalResolution for forwarded approvals", () => {
  async function publishForwardedTerminal(kind: "exec" | "plugin", status: "denied" | "expired") {
    const handleResolved = vi.fn(async () => {});
    const handlePluginApprovalResolved = vi.fn(async () => {});
    await publishAppliedApprovalResolution({
      record: {
        id: `${kind}:1`,
        kind,
        status,
        decision: "deny",
        resolvedAtMs: 1,
      } as unknown as PublishParams["record"],
      liveRecord: { request: {}, resolvedBy: null } as unknown as PublishParams["liveRecord"],
      context: {
        broadcast: vi.fn(),
        broadcastToConnIds: vi.fn(),
      } as unknown as PublishParams["context"],
      forwarder: {
        handleResolved,
        handlePluginApprovalResolved,
      } as unknown as ExecApprovalForwarder,
    });
    return kind === "exec" ? handleResolved : handlePluginApprovalResolved;
  }

  it.each(["exec", "plugin"] as const)(
    "leaves the %s expiry notice to the forwarder timer",
    async (kind) => {
      expect(await publishForwardedTerminal(kind, "expired")).not.toHaveBeenCalled();
    },
  );

  it.each(["exec", "plugin"] as const)("forwards an explicit %s denial", async (kind) => {
    const forwarded = await publishForwardedTerminal(kind, "denied");
    expect(forwarded).toHaveBeenCalledTimes(1);
    expect(forwarded).toHaveBeenCalledWith(
      expect.objectContaining({ id: `${kind}:1`, decision: "deny" }),
    );
  });
});
