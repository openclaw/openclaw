import type { AcpPermissionRequest } from "@openclaw/acp-core/runtime/types";
import { beforeEach, expect, it, vi } from "vitest";
import type { AdmittedRunContext } from "../../agents/admitted-run-context.js";

const gatewayCallMock = vi.hoisted(() => vi.fn());
const readParentSessionMock = vi.hoisted(() => vi.fn());
const callerCaptures = vi.hoisted(
  () => [] as Array<{ identity: unknown; approvalOwnerPluginId: string | undefined }>,
);

vi.mock("../../agents/tools/gateway.js", () => ({
  callGatewayTool: (...args: unknown[]) => gatewayCallMock(...args),
}));

vi.mock("../../config/sessions/session-entry-read-runtime.js", () => ({
  withSessionEntryReadOnlyInWorker: (
    target: unknown,
    assertCurrent: () => void,
    onRead: (read: { ok: true; value: unknown }) => Promise<unknown>,
  ) => {
    assertCurrent();
    return onRead({ ok: true, value: readParentSessionMock(target) });
  },
}));

vi.mock("../../agents/tools/gateway-caller-context.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../agents/tools/gateway-caller-context.js")>();
  let currentIdentity: unknown;
  let currentOwner: string | undefined;
  return {
    ...actual,
    createAdmittedGatewayToolCallerIdentity: (params: Record<string, unknown>) => ({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      turnSourceChannel: params.turnSourceChannel,
      turnSourceTo: params.turnSourceTo,
      turnSourceAccountId: params.turnSourceAccountId,
      turnSourceThreadId: params.turnSourceThreadId,
    }),
    withGatewayToolCallerIdentity: async (identity: unknown, run: () => Promise<unknown>) => {
      currentIdentity = identity;
      return await run();
    },
    withGatewayToolApprovalOwner: async (pluginId: string, run: () => Promise<unknown>) => {
      currentOwner = pluginId;
      callerCaptures.push({ identity: currentIdentity, approvalOwnerPluginId: pluginId });
      try {
        return await run();
      } finally {
        currentOwner = undefined;
      }
    },
    getGatewayToolCallerIdentity: () =>
      currentIdentity
        ? { ...(currentIdentity as object), approvalOwnerPluginId: currentOwner }
        : undefined,
  };
});

import {
  createAcpPermissionHandler,
  resolveAcpApprovalTimeoutMs,
} from "./acp-permission-handler.js";

function makePermissionRequest(overrides?: Partial<AcpPermissionRequest>): AcpPermissionRequest {
  return {
    sessionId: "acp-session-1",
    inferredKind: "execute",
    raw: {
      sessionId: "acp-session-1",
      toolCall: {
        toolCallId: "call-1",
        title: "Run echo hello",
        kind: "execute",
        status: "pending",
        rawInput: { CommandLine: "echo hello" },
      },
      options: [
        { optionId: "allow_always", name: "Allow Always", kind: "allow_always" },
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    },
    ...overrides,
  };
}

const dummyAdmission = {
  operationalRunInstance: { runId: "run-1", instanceId: "inst-1" },
} as unknown as AdmittedRunContext;

function buildSpawnedHandler(options?: {
  isActive?: () => boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  turnSource?: {
    channel?: string;
    to?: string;
    accountId?: string;
    threadId?: string | number;
  };
  approvalReviewerDeviceIds?: readonly string[];
}) {
  return createAcpPermissionHandler({
    admittedRunContext: dummyAdmission,
    cfg: {},
    turnSource: options?.turnSource,
    approvalReviewerDeviceIds: options?.approvalReviewerDeviceIds,
    canonicalSessionKey: "agent:pasha:acp:child-1",
    acpAgentId: "pasha",
    resolvedAcpAgent: "antigravity",
    meta: {
      backend: "acpx",
      agent: "antigravity",
      runtimeSessionName: "agent:pasha:acp:child-1",
      mode: "oneshot",
      state: "running",
      lastActivityAt: Date.now(),
    },
    entry: {
      sessionId: "child-entry-1",
      updatedAt: Date.now(),
      completionOwnerSessionKey: "agent:pasha:telegram:direct:5179940724",
      parentSessionKey: "agent:pasha:telegram:direct:5179940724",
      spawnedBy: "agent:pasha:telegram:direct:5179940724",
    },
    signal: options?.signal,
    isActive: options?.isActive ?? (() => true),
    timeoutMs: options?.timeoutMs,
  });
}

beforeEach(() => {
  gatewayCallMock.mockReset();
  readParentSessionMock.mockReset();
  callerCaptures.length = 0;
  readParentSessionMock.mockReturnValue({
    sessionId: "parent-1",
    updatedAt: Date.now(),
    delivery: {
      kind: "external",
      context: {
        channel: "telegram",
        to: "telegram:5179940724",
        accountId: "default",
      },
    },
  });
});

it("routes child ACP permission requests to the parent session approval broker and selects allow_once", async () => {
  gatewayCallMock.mockImplementation(async (method: string) => {
    if (method === "plugin.approval.request") {
      return { status: "accepted", id: "plugin:req-1", deliveryRoute: "forwarder" };
    }
    if (method === "plugin.approval.waitDecision") {
      return { id: "plugin:req-1", decision: "allow-once" };
    }
    throw new Error(`unexpected method: ${method}`);
  });

  const handler = buildSpawnedHandler();
  const decision = await handler(makePermissionRequest(), { signal: new AbortController().signal });

  expect(decision).toEqual({ outcome: "selected", optionId: "allow" });
  expect(callerCaptures[0]).toEqual({
    approvalOwnerPluginId: "acpx",
    identity: {
      agentId: "pasha",
      sessionKey: "agent:pasha:telegram:direct:5179940724",
      turnSourceChannel: "telegram",
      turnSourceTo: "telegram:5179940724",
      turnSourceAccountId: "default",
      turnSourceThreadId: undefined,
    },
  });
  expect(gatewayCallMock).toHaveBeenNthCalledWith(
    1,
    "plugin.approval.request",
    expect.any(Object),
    expect.objectContaining({
      title: "antigravity permission request",
      toolCallId: "call-1",
      toolName: "execute",
      allowedDecisions: ["allow-once", "deny"],
      twoPhase: true,
    }),
    expect.objectContaining({ expectFinal: false, requireAgentRuntimeIdentity: true }),
  );
});

it("never widens approval to allow_always when allow_once is absent", async () => {
  const handler = buildSpawnedHandler();
  const decision = await handler(
    makePermissionRequest({
      raw: {
        sessionId: "acp-session-1",
        toolCall: { toolCallId: "call-always-only", title: "Write file" },
        options: [
          { optionId: "always", name: "Allow Always", kind: "allow_always" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    }),
    { signal: new AbortController().signal },
  );

  expect(decision).toEqual({ outcome: "selected", optionId: "deny" });
  expect(gatewayCallMock).not.toHaveBeenCalled();
});

it("rejects the tool call without executing on deny and on approval timeout", async () => {
  const handler = buildSpawnedHandler();

  gatewayCallMock.mockImplementationOnce(async () => ({
    status: "accepted",
    id: "plugin:deny-1",
  }));
  gatewayCallMock.mockImplementationOnce(async () => ({
    id: "plugin:deny-1",
    decision: "deny",
  }));
  await expect(
    handler(makePermissionRequest(), { signal: new AbortController().signal }),
  ).resolves.toEqual({ outcome: "selected", optionId: "deny" });

  gatewayCallMock.mockImplementationOnce(async () => ({
    status: "accepted",
    id: "plugin:timeout-1",
  }));
  gatewayCallMock.mockImplementationOnce(async () => ({
    id: "plugin:timeout-1",
    decision: null,
    terminalReason: "expired",
  }));
  await expect(
    handler(makePermissionRequest(), { signal: new AbortController().signal }),
  ).resolves.toEqual({ outcome: "selected", optionId: "deny" });
});

it("falls through to nonInteractivePermissions when no approval route is connected", async () => {
  gatewayCallMock.mockResolvedValueOnce({
    id: "plugin:no-route-1",
    decision: null,
  });

  const handler = buildSpawnedHandler();
  await expect(
    handler(makePermissionRequest(), { signal: new AbortController().signal }),
  ).resolves.toBeUndefined();
});

it("cancels on turn abort and refuses late approvals after cancellation", async () => {
  let active = true;
  const turnAbort = new AbortController();
  gatewayCallMock.mockImplementation(async (method: string) => {
    if (method === "plugin.approval.request") {
      return { status: "accepted", id: "plugin:late-1" };
    }
    if (method === "plugin.approval.waitDecision") {
      // Simulate a late allow-once arriving right as the turn is cancelled.
      active = false;
      turnAbort.abort("cancelled");
      return { id: "plugin:late-1", decision: "allow-once" };
    }
    throw new Error(`unexpected method: ${method}`);
  });

  const handler = buildSpawnedHandler({
    isActive: () => active,
    signal: turnAbort.signal,
  });
  await expect(
    handler(makePermissionRequest(), { signal: new AbortController().signal }),
  ).resolves.toEqual({ outcome: "cancel" });
});

it("keeps fixed-choice interaction questions separate from tool approvals", async () => {
  const handler = buildSpawnedHandler();
  const decision = await handler(
    makePermissionRequest({
      raw: {
        sessionId: "acp-session-1",
        toolCall: {
          toolCallId: "interaction_7f9a2b",
          title: "Which store do you prefer?",
        },
        options: [{ optionId: "opt_0", name: "Store A", kind: "allow_once" }],
      },
    }),
    { signal: new AbortController().signal },
  );

  expect(decision).toBeUndefined();
  expect(gatewayCallMock).not.toHaveBeenCalled();
});

it("reserves post-decision turn headroom when bounding approval timeout", () => {
  expect(
    resolveAcpApprovalTimeoutMs({
      cfg: {},
      meta: {
        backend: "acpx",
        agent: "antigravity",
        runtimeSessionName: "s1",
        mode: "oneshot",
        runtimeOptions: { timeoutSeconds: 30 },
        state: "running",
        lastActivityAt: Date.now(),
      },
    }),
  ).toBe(10_000);
});

it("resolves parent external delivery context via storePath even when child turnSource is webchat", async () => {
  gatewayCallMock.mockImplementation(async (method: string) => {
    if (method === "plugin.approval.request") {
      return { status: "accepted", id: "plugin:tg-1", deliveryRoute: "turn-source" };
    }
    if (method === "plugin.approval.waitDecision") {
      return { id: "plugin:tg-1", decision: "allow-once" };
    }
    throw new Error(`unexpected method: ${method}`);
  });

  const handler = buildSpawnedHandler({
    turnSource: { channel: "webchat" },
    approvalReviewerDeviceIds: ["dev-1"],
  });
  const decision = await handler(makePermissionRequest(), { signal: new AbortController().signal });

  expect(decision).toEqual({ outcome: "selected", optionId: "allow" });
  expect(readParentSessionMock).toHaveBeenCalledWith(
    expect.objectContaining({
      agentId: "pasha",
      sessionKey: "agent:pasha:telegram:direct:5179940724",
      storePath: expect.any(String),
      clone: false,
    }),
  );
  expect(callerCaptures[0]).toEqual({
    approvalOwnerPluginId: "acpx",
    identity: {
      agentId: "pasha",
      sessionKey: "agent:pasha:telegram:direct:5179940724",
      turnSourceChannel: "telegram",
      turnSourceTo: "telegram:5179940724",
      turnSourceAccountId: "default",
      turnSourceThreadId: undefined,
    },
  });
  expect(gatewayCallMock).toHaveBeenNthCalledWith(
    1,
    "plugin.approval.request",
    expect.any(Object),
    expect.objectContaining({
      approvalReviewerDeviceIds: ["dev-1"],
      twoPhase: true,
    }),
    expect.objectContaining({ expectFinal: false, requireAgentRuntimeIdentity: true }),
  );
});
