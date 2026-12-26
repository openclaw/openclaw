import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  claimAgentRunApprovalAuthority,
  claimAgentRunDelegatedAuthority,
  clearAgentRunContext,
  isAgentRunApprovalAuthorityToolCancelled,
  releaseAgentRunDelegatedAuthority,
  resetAgentRunRegistryForTest,
  validateAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import type { ExecApprovalDecision } from "../../infra/exec-approvals.js";
import type { SystemAgentApprovalRequestPayload } from "../../infra/system-agent-approvals.js";
import { DelegatedChangeApprovalRequiredError } from "../../system-agent/delegated-change-policy.js";
import type { SystemAgentOperation } from "../../system-agent/operation-types.js";
import {
  createAgentRuntimeAutomaticChangePolicyHandoff,
  redeemAgentRuntimeAutomaticChangePolicyHandoff,
  withAgentRuntimeAutomaticChangePolicyAssertion,
} from "../agent-runtime-automatic-change-policy.js";
import { createTestApprovalManager } from "../exec-approval-manager.test-support.js";
import type { WorkerSessionTurnClaim } from "../worker-environments/placement-record.js";
import { prepareDelegatedSystemAgentApproval } from "./system-agent-approval.js";
import type { SystemAgentChatSession } from "./system-agent.js";
import type { GatewayRequestContext } from "./types.js";

afterEach(() => {
  resetAgentRunRegistryForTest();
  clearRuntimeConfigSnapshot();
});

function approvalSession(
  proposal: NonNullable<ReturnType<SystemAgentChatSession["engine"]["getPendingOperatorProposal"]>>,
  resolveOperatorApproval: SystemAgentChatSession["engine"]["resolveOperatorApproval"],
) {
  return {
    engine: {
      historyLength: () => 0,
      historySince: () => [],
      noteAssistantMessage: vi.fn(),
      getPendingOperatorProposal: () => proposal,
      resolveOperatorApproval,
    },
    lastUsedAt: 1,
    ownerKey: "agent:main:main",
  } as unknown as SystemAgentChatSession;
}

async function resolveTestProposal(
  params: Parameters<typeof prepareDelegatedSystemAgentApproval>[0] & {
    proposal: NonNullable<
      ReturnType<SystemAgentChatSession["engine"]["getPendingOperatorProposal"]>
    >;
  },
) {
  const resolveProposal = await prepareDelegatedSystemAgentApproval(params);
  return await resolveProposal(params.proposal);
}

async function queueDelegatedApproval(
  params: Parameters<typeof resolveTestProposal>[0],
): Promise<string> {
  const resolution = await resolveTestProposal(params);
  if (resolution.kind !== "approval") {
    throw new Error("expected a human approval request");
  }
  return resolution.id;
}

function delegatedApproval(
  testContext: TestContext,
  resolveOperatorApproval = vi.fn().mockResolvedValue(null),
  worker?: { active: boolean },
  events = true,
  operation: SystemAgentOperation = { kind: "gateway-restart" },
) {
  const proposal = { operation, hash: "a".repeat(64) };
  const session = approvalSession(proposal, resolveOperatorApproval);
  const sessionId = worker ? "delegate-worker" : "delegate";
  const sessions = new Map([[sessionId, session]]);
  const manager = createTestApprovalManager<SystemAgentApprovalRequestPayload>(testContext, {
    approvalKind: "system-agent",
    resolveAllowedDecisions: (request) => request.allowedDecisions,
    validateAgentRuntimeDelegatedAuthority: (authority) =>
      validateAgentRunDelegatedAuthority(authority) && (worker?.active ?? true),
  });
  const publishResolved = vi.fn();
  const context = {
    systemAgentApprovalManager: manager,
    broadcast: vi.fn(),
    ...(events ? { approvalEvents: { publishRequested: vi.fn(), publishResolved } } : {}),
    ...(worker ? { validateAgentRuntimeApprovalAuthority: () => worker.active } : {}),
  } as unknown as GatewayRequestContext;
  const operationalRunInstance = createOperationalRunInstanceRef(
    worker ? "delegated-worker-run" : "delegated-run",
  );
  const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  const queue = (workerTurnClaim?: WorkerSessionTurnClaim, fullPermission?: boolean) =>
    withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey: "agent:main:main",
        operationalRunInstance,
        ...(workerTurnClaim ? { workerTurnClaim } : {}),
        ...(fullPermission === undefined
          ? {}
          : {
              fullPermission,
              assertAutoApproveChangesCurrent: fullPermission ? () => {} : undefined,
            }),
      },
      () =>
        queueDelegatedApproval({
          context,
          sessions,
          session,
          sessionId,
          delegation: { agentId: "main", sessionKey: "agent:main:main" },
          proposal,
        }),
    );
  return { proposal, session, manager, publishResolved, authority, queue };
}

function pausedApply() {
  const started = createDeferred();
  const release = createDeferred();
  const effect = vi.fn();
  const resolve = vi.fn(
    async (decision: ExecApprovalDecision | null, _hash: string, assertCurrent?: () => void) => {
      if (decision === null) {
        return null;
      }
      started.resolve();
      await release.promise;
      assertCurrent?.();
      effect();
      return { text: "Applied", action: "none" as const, applied: true };
    },
  );
  return { started, release, effect, resolve };
}

function wireIdentity(params: {
  operationalRunInstance: ReturnType<typeof createOperationalRunInstanceRef>;
  delegatedAuthority: ReturnType<typeof claimAgentRunDelegatedAuthority> & { kind: "local" };
  fullPermission?: boolean;
  approvalRequesterProfileId?: string;
  assertion?: () => void | Promise<void>;
}) {
  const identity = {
    kind: "agentRuntime" as const,
    agentId: "main",
    sessionKey: "agent:main:main",
    operationalRunInstance: params.operationalRunInstance,
    delegatedAuthority: params.delegatedAuthority,
    ...(params.fullPermission === undefined ? {} : { fullPermission: params.fullPermission }),
    ...(params.approvalRequesterProfileId
      ? { approvalRequesterProfileId: params.approvalRequesterProfileId }
      : {}),
  };
  return params.assertion
    ? withAgentRuntimeAutomaticChangePolicyAssertion(identity, params.assertion)
    : identity;
}

function resolveWireProposal(params: {
  context: GatewayRequestContext;
  session: SystemAgentChatSession;
  sessions: Map<string, SystemAgentChatSession>;
  proposal: NonNullable<ReturnType<SystemAgentChatSession["engine"]["getPendingOperatorProposal"]>>;
  trustedAgentRuntime: Parameters<
    typeof prepareDelegatedSystemAgentApproval
  >[0]["trustedAgentRuntime"];
}) {
  return resolveTestProposal({
    context: params.context,
    sessions: params.sessions,
    session: params.session,
    sessionId: "delegate-wire",
    delegation: { agentId: "main", sessionKey: "agent:main:main" },
    proposal: params.proposal,
    trustedAgentRuntime: params.trustedAgentRuntime,
  });
}

function wireApprovalContext(testContext: TestContext) {
  const manager = createTestApprovalManager<SystemAgentApprovalRequestPayload>(testContext, {
    approvalKind: "system-agent",
    resolveAllowedDecisions: (request) => request.allowedDecisions,
    validateAgentRuntimeDelegatedAuthority: (authority) =>
      validateAgentRunDelegatedAuthority(authority),
  });
  const context = {
    systemAgentApprovalManager: manager,
    broadcast: vi.fn(),
    validateAgentRuntimeApprovalAuthority: () => true,
  } as unknown as GatewayRequestContext;
  return { manager, context };
}

describe("prepareDelegatedSystemAgentApproval", () => {
  const grantChanges: [SystemAgentOperation, OpenClawConfig | undefined, string[]][] = [
    [
      {
        kind: "config-set",
        path: "agents.entries.research.tools.openclaw.autoApproveChanges",
        value: "true",
      },
      { agents: { entries: { research: { tools: { openclaw: { autoApproveChanges: false } } } } } },
      [
        "from false to true",
        "Approving saves standing authorization",
        "future permitted delegated changes",
        "operator configuration",
      ],
    ],
    [
      {
        kind: "config-set",
        path: "agents.list.0.tools.openclaw.autoApproveChanges",
        value: "true",
      },
      { agents: { entries: { research: { tools: { openclaw: { autoApproveChanges: false } } } } } },
      ["Exact approval is required", "future approval behavior"],
    ],
    [
      { kind: "config-unset", path: "agents.list[0].tools.openclaw.autoApproveChanges" },
      { tools: { openclaw: { autoApproveChanges: true } } },
      ["Exact approval is required"],
    ],
    [
      { kind: "config-set", path: "agents.list", value: '[{"id":"research"}]' },
      undefined,
      ["may change tools.openclaw.autoApproveChanges or its per-agent overrides"],
    ],
    ...[true, false].map((global): [SystemAgentOperation, OpenClawConfig, string[]] => [
      { kind: "config-unset", path: "agents.entries.research.tools.openclaw.autoApproveChanges" },
      {
        tools: { openclaw: { autoApproveChanges: global } },
        agents: { entries: { research: { tools: { openclaw: { autoApproveChanges: !global } } } } },
      },
      [
        `inherit tools.openclaw.autoApproveChanges: ${global}`,
        global ? "standing authorization" : "individual approval",
      ],
    ]),
    [
      { kind: "config-unset", path: "tools.openclaw.autoApproveChanges" },
      { tools: { openclaw: { autoApproveChanges: false } } },
      ["removes tools.openclaw.autoApproveChanges", "Full Access", "per-agent overrides"],
    ],
    [
      { kind: "config-set", path: "agents.entries.research.tools", value: "{}" },
      undefined,
      [
        "may change tools.openclaw.autoApproveChanges or its per-agent overrides",
        "future approval behavior",
        "Review",
      ],
    ],
    [
      { kind: "config-set", path: "tools.openclaw.autoApproveChanges", value: "true" },
      undefined,
      ["sets tools.openclaw.autoApproveChanges to true", "Approving saves standing authorization"],
    ],
  ];
  it.for(grantChanges)(
    "delivers actionable grant-change guidance in the exact approval: %j",
    async ([operation, config, parts], testContext) => {
      if (config) {
        setRuntimeConfigSnapshot(config);
      }
      const { manager, session, queue } = delegatedApproval(
        testContext,
        vi.fn().mockResolvedValue(null),
        undefined,
        false,
        operation,
      );
      const id = await queue(undefined, true);
      try {
        expect(session.engine.resolveOperatorApproval).not.toHaveBeenCalled();
        const record = await manager.getSnapshot(id);
        for (const part of parts) {
          expect(record?.request.description).toContain(part);
        }
        expect(record?.request.description).toContain("autoApproveChanges");
      } finally {
        await manager.expire(id);
        await session.pendingApproval?.completion;
      }
    },
  );

  const workerTurnClaim = (claimId: string): WorkerSessionTurnClaim => ({
    sessionId: "delegate-worker",
    claimId,
    runId: "delegated-worker-run",
    placementGeneration: 1,
    owner: { kind: "worker", environmentId: "worker-1", ownerEpoch: 1 },
  });

  it("refuses Full Access after a user Stop during system-agent inference", async () => {
    const controller = new AbortController();
    const effect = vi.fn();
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "e".repeat(64) };
    const resolve = vi.fn(async (decision: ExecApprovalDecision | null) => {
      if (decision) {
        effect();
      }
      return null;
    });
    const session = approvalSession(proposal, resolve);
    const sessions = new Map([["delegate-stop", session]]);
    const operationalRunInstance = createOperationalRunInstanceRef("full-access-stop-run");
    claimAgentRunDelegatedAuthority(operationalRunInstance);
    await withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey: "agent:main:main",
        operationalRunInstance,
        fullPermission: true,
        assertAutoApproveChangesCurrent: () => {},
        approvalSignals: [controller.signal],
      },
      async () => {
        const resolveProposal = await prepareDelegatedSystemAgentApproval({
          context: {} as GatewayRequestContext,
          sessions,
          session,
          sessionId: "delegate-stop",
          delegation: { agentId: "main", sessionKey: "agent:main:main" },
        });
        controller.abort();
        await expect(resolveProposal(proposal)).rejects.toThrow("system-agent approval ended");
      },
    );
    expect(effect).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledWith(null, proposal.hash, undefined, "cancelled");
    expect(session.pendingApproval).toBeUndefined();
  });

  it("applies a human-approved change when the run ends before apply", async (testContext) => {
    const apply = pausedApply();
    const { manager, publishResolved, authority, queue } = delegatedApproval(
      testContext,
      apply.resolve,
    );
    const approvalId = await queue();
    expect(await manager.resolve(approvalId, "allow-once", "operator-ui")).toBe(true);
    await apply.started.promise;
    expect(releaseAgentRunDelegatedAuthority(authority)).toBe(true);
    apply.release.resolve();
    await apply.resolve.mock.results[0]?.value;
    expect(apply.effect).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(publishResolved).toHaveBeenCalledWith(
        "system-agent",
        expect.objectContaining({ applicationStatus: "applied" }),
      ),
    );
  });

  it("fences Full Access when its session changes during apply preparation", async () => {
    const started = createDeferred();
    const release = createDeferred();
    const effect = vi.fn();
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "f".repeat(64) };
    const session = {
      engine: {
        resolveOperatorApproval: async (
          decision: ExecApprovalDecision | null,
          _hash: string,
          assertCurrent?: () => void,
        ) => {
          if (decision === null) {
            return null;
          }
          started.resolve();
          await release.promise;
          assertCurrent?.();
          effect();
          return { text: "Applied", action: "none" as const, applied: true };
        },
      },
      ownerKey: "agent:main:main",
      lastUsedAt: 1,
    } as unknown as SystemAgentChatSession;
    const sessions = new Map([["delegate-full", session]]);
    const context = {
      systemAgentSessions: sessions,
    } as unknown as GatewayRequestContext;
    const operationalRunInstance = createOperationalRunInstanceRef("full-access-run");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const pending = withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey: "agent:main:main",
        operationalRunInstance,
        approvalAuthority: authority,
        assertAutoApproveChangesCurrent: () => {},
      },
      () =>
        resolveTestProposal({
          context,
          sessions,
          session,
          sessionId: "delegate-full",
          delegation: { agentId: "main", sessionKey: "agent:main:main" },
          proposal,
        }),
    );
    await started.promise;
    sessions.set("delegate-full", { ...session });
    release.resolve();

    await expect(pending).rejects.toThrow("system-agent approval ended");
    expect(effect).not.toHaveBeenCalled();
  });

  it("publishes the channel completion after the delegated change is applied", async (testContext) => {
    const resolve = vi.fn().mockResolvedValue({ text: "Applied", action: "none", applied: true });
    const { manager, publishResolved, queue } = delegatedApproval(testContext, resolve);
    expect(await manager.resolve(await queue(), "allow-once", "operator-ui")).toBe(true);
    await vi.waitFor(() =>
      expect(publishResolved).toHaveBeenCalledWith(
        "system-agent",
        expect.objectContaining({ applicationStatus: "applied" }),
      ),
    );
  });

  it("reuses the exact worker approval with Full Access", async (testContext) => {
    const { session, manager, queue } = delegatedApproval(
      testContext,
      vi.fn().mockResolvedValue(null),
      { active: true },
      false,
    );
    const firstApprovalId = await queue(workerTurnClaim("turn-2"));
    const secondApprovalId = await queue(workerTurnClaim("turn-2"), true);
    expect(secondApprovalId).toBe(firstApprovalId);
    expect(await manager.listPendingRecords()).toHaveLength(1);
    expect(session.engine.resolveOperatorApproval).not.toHaveBeenCalled();
    const completion = session.pendingApproval?.completion;
    await manager.expire(firstApprovalId);
    await completion;
  });

  it("applies a wire Full Access change automatically when the signed grant asserts current policy", async () => {
    const resolve = vi.fn().mockResolvedValue({ text: "Applied", action: "none", applied: true });
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "b".repeat(64) };
    const session = approvalSession(proposal, resolve);
    const operationalRunInstance = createOperationalRunInstanceRef("wire-full-access-run");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const assertion = vi.fn();
    const resolution = await resolveWireProposal({
      context: {
        validateAgentRuntimeApprovalAuthority: () => true,
      } as unknown as GatewayRequestContext,
      session,
      sessions: new Map([["delegate-wire", session]]),
      proposal,
      trustedAgentRuntime: wireIdentity({
        operationalRunInstance,
        delegatedAuthority: { kind: "local", ...authority },
        fullPermission: true,
        assertion,
      }),
    });
    expect(assertion).toHaveBeenCalledOnce();
    expect(resolve.mock.calls[0]?.[0]).toBe("allow-once");
    expect(resolve.mock.calls[0]?.[1]).toBe(proposal.hash);
    expect(resolve.mock.calls[0]?.[2]).toBeTypeOf("function");
    expect(resolution.kind).toBe("completed");
    expect(resolution.kind === "completed" ? resolution.reply.applied : undefined).toBe(true);
    expect(session.pendingApproval).toBeUndefined();
  });

  it("completes an admitted wire write when the signed run authority lapses after the request started", async () => {
    const resolve = vi.fn().mockResolvedValue({ text: "Applied", action: "none", applied: true });
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "e".repeat(64) };
    const session = approvalSession(proposal, resolve);
    const operationalRunInstance = createOperationalRunInstanceRef("wire-lapsed-run");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const sessions = new Map([["delegate-wire", session]]);
    let active = true;
    // The signed wire identity carries no live abort signal, so cancellation is the
    // run authority's own liveness check rather than the in-process signal list.
    const resolveProposal = await prepareDelegatedSystemAgentApproval({
      context: {
        validateAgentRuntimeApprovalAuthority: () => active,
      } as unknown as GatewayRequestContext,
      sessions,
      session,
      sessionId: "delegate-wire",
      delegation: { agentId: "main", sessionKey: "agent:main:main" },
      proposal,
      trustedAgentRuntime: wireIdentity({
        operationalRunInstance,
        delegatedAuthority: { kind: "local", ...authority },
        fullPermission: true,
        assertion: () => {},
      }),
    });
    active = false;
    // Run authority was admitted once when the request started (#201998); the admitted
    // write still resolves after its source run retires normally. Only an explicit tool
    // Stop or a replaced session cancels at resolution.
    const resolution = await resolveProposal(proposal);
    expect(resolution.kind).toBe("completed");
    expect(resolve.mock.calls.map(([decision]) => decision)).toEqual(["allow-once"]);
  });

  it("keeps an approved wire write when the source run retires normally during the write", async () => {
    let active = true;
    let fence = "not reached";
    const resolve = vi.fn(
      async (
        _decision: ExecApprovalDecision,
        _hash: string,
        assertCurrent: () => void,
      ): Promise<{ text: string; action: string; applied: boolean }> => {
        // The human decision was already admitted; the source run now ends normally
        // while the engine prepares the write. Only an exact Stop may cancel it.
        active = false;
        assertCurrent();
        fence = "allowed";
        return { text: "Applied", action: "none", applied: true };
      },
    );
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "f".repeat(64) };
    const session = approvalSession(proposal, resolve);
    const operationalRunInstance = createOperationalRunInstanceRef("wire-completed-run");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const resolution = await resolveTestProposal({
      context: {
        validateAgentRuntimeApprovalAuthority: () => active,
      } as unknown as GatewayRequestContext,
      sessions: new Map([["delegate-wire", session]]),
      session,
      sessionId: "delegate-wire",
      delegation: { agentId: "main", sessionKey: "agent:main:main" },
      proposal,
      trustedAgentRuntime: wireIdentity({
        operationalRunInstance,
        delegatedAuthority: { kind: "local", ...authority },
        fullPermission: true,
        assertion: () => {},
      }),
    });
    expect(fence).toBe("allowed");
    expect(resolution.kind).toBe("completed");
    expect(resolve.mock.calls[0]?.[0]).toBe("allow-once");
  });

  it("falls back to a human decision when the wire policy assertion refuses automatic apply", async (testContext) => {
    const resolve = vi.fn().mockResolvedValue({ text: "Applied", action: "none", applied: true });
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "c".repeat(64) };
    const session = approvalSession(proposal, resolve);
    const { manager, context } = wireApprovalContext(testContext);
    const operationalRunInstance = createOperationalRunInstanceRef("wire-retired-grant-run");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const reason = "Full Access was retired before this change; approve it explicitly.";
    const resolution = await resolveWireProposal({
      context,
      session,
      sessions: new Map([["delegate-wire", session]]),
      proposal,
      trustedAgentRuntime: wireIdentity({
        operationalRunInstance,
        delegatedAuthority: { kind: "local", ...authority },
        fullPermission: true,
        assertion: () => Promise.reject(new DelegatedChangeApprovalRequiredError(reason)),
      }),
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(resolution.kind).toBe("approval");
    if (resolution.kind !== "approval") {
      throw new Error("expected a human approval request");
    }
    const record = await manager.getSnapshot(resolution.id);
    expect(record?.request.description).toContain(reason);
    await manager.expire(resolution.id);
    await session.pendingApproval?.completion;
  });

  it("requires a human decision when a wire Full Access grant carries no policy assertion", async (testContext) => {
    const resolve = vi.fn().mockResolvedValue({ text: "Applied", action: "none", applied: true });
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "d".repeat(64) };
    const session = approvalSession(proposal, resolve);
    const { manager, context } = wireApprovalContext(testContext);
    const operationalRunInstance = createOperationalRunInstanceRef("wire-unbound-run");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const resolution = await resolveWireProposal({
      context,
      session,
      sessions: new Map([["delegate-wire", session]]),
      proposal,
      trustedAgentRuntime: wireIdentity({
        operationalRunInstance,
        delegatedAuthority: { kind: "local", ...authority },
        fullPermission: true,
      }),
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(resolution.kind).toBe("approval");
    if (resolution.kind !== "approval") {
      throw new Error("expected a human approval request");
    }
    await manager.expire(resolution.id);
    await session.pendingApproval?.completion;
  });

  it("keeps the verified requester profile on a wire approval record", async (testContext) => {
    const resolve = vi.fn().mockResolvedValue({ text: "Applied", action: "none", applied: true });
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "a".repeat(64) };
    const session = approvalSession(proposal, resolve);
    const { manager, context } = wireApprovalContext(testContext);
    const operationalRunInstance = createOperationalRunInstanceRef("wire-requester-run");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const resolution = await resolveWireProposal({
      context,
      session,
      sessions: new Map([["delegate-wire", session]]),
      proposal,
      trustedAgentRuntime: wireIdentity({
        operationalRunInstance,
        delegatedAuthority: { kind: "local", ...authority },
        fullPermission: true,
        approvalRequesterProfileId: "wire-member",
      }),
    });
    expect(resolution.kind).toBe("approval");
    if (resolution.kind !== "approval") {
      throw new Error("expected a human approval request");
    }
    const record = await manager.getSnapshot(resolution.id);
    expect(record?.requestedByProfileId).toBe("wire-member");
    await manager.expire(resolution.id);
    await session.pendingApproval?.completion;
  });

  it("cancels an approved wire write when the source run carries an explicit Stop", async () => {
    let stopped = false;
    const resolve = vi.fn(
      async (
        _decision: ExecApprovalDecision,
        _hash: string,
        assertCurrent?: () => void,
      ): Promise<{ text: string; action: string; applied: boolean }> => {
        // Stop arrives after admission but before the write commits.
        stopped = true;
        assertCurrent?.();
        return { text: "Applied", action: "none", applied: true };
      },
    );
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "9".repeat(64) };
    const session = approvalSession(proposal, resolve);
    const operationalRunInstance = createOperationalRunInstanceRef("wire-stopped-run");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    await expect(
      resolveTestProposal({
        context: {
          validateAgentRuntimeApprovalAuthority: () => true,
          chatRunState: { hasAbortMarker: () => stopped },
        } as unknown as GatewayRequestContext,
        sessions: new Map([["delegate-wire", session]]),
        session,
        sessionId: "delegate-wire",
        delegation: { agentId: "main", sessionKey: "agent:main:main" },
        proposal,
        trustedAgentRuntime: wireIdentity({
          operationalRunInstance,
          delegatedAuthority: { kind: "local", ...authority },
          fullPermission: true,
          assertion: () => {},
        }),
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(resolve.mock.calls[0]?.[0]).toBe("allow-once");
  });

  it("cancels an approved wire write when the admitted tool signal aborts", async () => {
    const tool = new AbortController();
    const resolve = vi.fn(
      async (
        _decision: ExecApprovalDecision,
        _hash: string,
        assertCurrent?: () => void,
      ): Promise<{ text: string; action: string; applied: boolean }> => {
        // The CLI backend cancels the individual tool after admission, without a chat Stop.
        tool.abort(new Error("tool deadline"));
        assertCurrent?.();
        return { text: "Applied", action: "none", applied: true };
      },
    );
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "8".repeat(64) };
    const session = approvalSession(proposal, resolve);
    const operationalRunInstance = createOperationalRunInstanceRef("wire-tool-cancelled-run");
    const root = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const authority = claimAgentRunApprovalAuthority(root, [tool.signal]);
    await expect(
      resolveTestProposal({
        context: {
          validateAgentRuntimeApprovalAuthority: () => true,
          chatRunState: { hasAbortMarker: () => false },
        } as unknown as GatewayRequestContext,
        sessions: new Map([["delegate-wire", session]]),
        session,
        sessionId: "delegate-wire",
        delegation: { agentId: "main", sessionKey: "agent:main:main" },
        proposal,
        trustedAgentRuntime: wireIdentity({
          operationalRunInstance,
          delegatedAuthority: { kind: "local", ...authority },
          fullPermission: true,
          assertion: () => {},
        }),
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(resolve.mock.calls[0]?.[0]).toBe("allow-once");
  });

  it("cancels an approved wire write when the exact tool aborts after the source run retires", async () => {
    const tool = new AbortController();
    const operationalRunInstance = createOperationalRunInstanceRef("wire-retired-tool-run");
    const root = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const authority = claimAgentRunApprovalAuthority(root, [tool.signal]);
    const resolve = vi.fn(
      async (
        _decision: ExecApprovalDecision,
        _hash: string,
        assertCurrent?: () => void,
      ): Promise<{ text: string; action: string; applied: boolean }> => {
        // Normal source-run retirement removes the lease before the admitted write commits.
        clearAgentRunContext(operationalRunInstance.runId);
        tool.abort(new Error("tool deadline after retirement"));
        assertCurrent?.();
        return { text: "Applied", action: "none", applied: true };
      },
    );
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "7".repeat(64) };
    const session = approvalSession(proposal, resolve);
    await expect(
      resolveTestProposal({
        context: {
          validateAgentRuntimeApprovalAuthority: () => true,
          chatRunState: { hasAbortMarker: () => false },
        } as unknown as GatewayRequestContext,
        sessions: new Map([["delegate-wire", session]]),
        session,
        sessionId: "delegate-wire",
        delegation: { agentId: "main", sessionKey: "agent:main:main" },
        proposal,
        trustedAgentRuntime: wireIdentity({
          operationalRunInstance,
          delegatedAuthority: { kind: "local", ...authority },
          fullPermission: true,
          assertion: () => {},
        }),
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(resolve.mock.calls[0]?.[0]).toBe("allow-once");
  });

  it("does not retain an observer claim when reusing an existing wire approval", async (testContext) => {
    const { manager, context } = wireApprovalContext(testContext);
    const operationalRunInstance = createOperationalRunInstanceRef("wire-reuse-retention-run");
    const root = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const ownerTool = new AbortController();
    const ownerAuthority = claimAgentRunApprovalAuthority(root, [ownerTool.signal]);
    const observerTool = new AbortController();
    const observerAuthority = claimAgentRunApprovalAuthority(root, [observerTool.signal]);
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "5".repeat(64) };
    const session = approvalSession(proposal, vi.fn().mockResolvedValue(null));
    const sessions = new Map([["delegate-wire", session]]);
    const resolve = (authority: typeof ownerAuthority) =>
      resolveWireProposal({
        context,
        session,
        sessions,
        proposal,
        trustedAgentRuntime: wireIdentity({
          operationalRunInstance,
          delegatedAuthority: { kind: "local", ...authority },
          fullPermission: false,
        }),
      });
    const first = await resolve(ownerAuthority);
    expect(first.kind).toBe("approval");
    const reused = await resolve(observerAuthority);
    expect(reused.kind).toBe("approval");
    expect(reused.kind === "approval" ? reused.id : undefined).toBe(
      first.kind === "approval" ? first.id : undefined,
    );
    const completion = session.pendingApproval?.completion;
    const approvalId = first.kind === "approval" ? first.id : "";
    clearAgentRunContext(operationalRunInstance.runId);
    observerTool.abort();
    expect(isAgentRunApprovalAuthorityToolCancelled(observerAuthority)).toBe(false);
    ownerTool.abort();
    expect(isAgentRunApprovalAuthorityToolCancelled(ownerAuthority)).toBe(true);
    await manager.expire(approvalId);
    await completion;
    expect(isAgentRunApprovalAuthorityToolCancelled(ownerAuthority)).toBe(false);
  });

  it("releases retained tool cancellation once an admitted wire write settles", async () => {
    const tool = new AbortController();
    const operationalRunInstance = createOperationalRunInstanceRef("wire-settled-tool-run");
    const root = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const authority = claimAgentRunApprovalAuthority(root, [tool.signal]);
    const resolve = vi.fn(async () => ({ text: "Applied", action: "none", applied: true }));
    const proposal = { operation: { kind: "gateway-restart" as const }, hash: "6".repeat(64) };
    const session = approvalSession(proposal, resolve);
    const resolution = await resolveTestProposal({
      context: {
        validateAgentRuntimeApprovalAuthority: () => true,
        chatRunState: { hasAbortMarker: () => false },
      } as unknown as GatewayRequestContext,
      sessions: new Map([["delegate-wire", session]]),
      session,
      sessionId: "delegate-wire",
      delegation: { agentId: "main", sessionKey: "agent:main:main" },
      proposal,
      trustedAgentRuntime: wireIdentity({
        operationalRunInstance,
        delegatedAuthority: { kind: "local", ...authority },
        fullPermission: true,
        assertion: () => {},
      }),
    });
    expect(resolution.kind).toBe("completed");
    clearAgentRunContext(operationalRunInstance.runId);
    tool.abort();
    expect(isAgentRunApprovalAuthorityToolCancelled(authority)).toBe(false);
  });
});

describe("agent runtime automatic change policy handoff", () => {
  function handoffFixture() {
    const operationalRunInstance = createOperationalRunInstanceRef("policy-handoff-run");
    const delegatedAuthority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const assertion = vi.fn();
    const handoff = createAgentRuntimeAutomaticChangePolicyHandoff({
      agentId: "main",
      sessionKey: "agent:main:main",
      operationalRunInstance,
      delegatedAuthority,
      assertion,
    });
    if (!handoff) {
      throw new Error("expected a policy handoff");
    }
    return {
      assertion,
      operationalRunInstance,
      delegatedAuthority,
      redeem: (
        overrides: Partial<
          Parameters<typeof redeemAgentRuntimeAutomaticChangePolicyHandoff>[0]
        > = {},
      ) =>
        redeemAgentRuntimeAutomaticChangePolicyHandoff({
          id: handoff.id,
          agentId: "main",
          sessionKey: "agent:main:main",
          operationalRunInstance,
          delegatedAuthority,
          ...overrides,
        }),
    };
  }

  it("redeems the closure only for the exact signed owner", () => {
    const fixture = handoffFixture();
    expect(fixture.redeem()).toBe(fixture.assertion);
    // A mismatched correlation id is consumed, not left lingering.
    expect(fixture.redeem({ agentId: "other" })).toBeUndefined();
    expect(fixture.redeem()).toBeUndefined();
  });

  it("refuses a handoff whose run instance disagrees with its admission", () => {
    const operationalRunInstance = createOperationalRunInstanceRef("policy-handoff-mismatch");
    const delegatedAuthority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    expect(() =>
      createAgentRuntimeAutomaticChangePolicyHandoff({
        agentId: "main",
        sessionKey: "agent:main:main",
        operationalRunInstance: createOperationalRunInstanceRef("policy-handoff-other"),
        delegatedAuthority,
        assertion: () => {},
      }),
    ).toThrow("automatic change policy handoff disagrees with its parent admission");
  });

  it("drops the closure when the preparing host revokes the handoff", () => {
    const operationalRunInstance = createOperationalRunInstanceRef("policy-handoff-revoked");
    const delegatedAuthority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const handoff = createAgentRuntimeAutomaticChangePolicyHandoff({
      agentId: "main",
      sessionKey: "agent:main:main",
      operationalRunInstance,
      delegatedAuthority,
      assertion: () => {},
    });
    if (!handoff) {
      throw new Error("expected a policy handoff");
    }
    const redeem = () =>
      redeemAgentRuntimeAutomaticChangePolicyHandoff({
        id: handoff.id,
        agentId: "main",
        sessionKey: "agent:main:main",
        operationalRunInstance,
        delegatedAuthority,
      });
    expect(redeem()).toBeDefined();
    handoff.revoke();
    expect(redeem()).toBeUndefined();
  });
});
