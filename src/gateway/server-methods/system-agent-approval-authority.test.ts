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
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  resetAgentRunRegistryForTest,
  validateAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { writeExecApprovalsConfigRow } from "../../infra/exec-approvals-sqlite.js";
import { prepareExecApprovalsCurrentRead } from "../../infra/exec-approvals-store.js";
import type { ExecApprovalDecision } from "../../infra/exec-approvals.js";
import type { SystemAgentApprovalRequestPayload } from "../../infra/system-agent-approvals.js";
import { isStateDatabaseReadAdmissionInvalidatedError } from "../../state/openclaw-state-db-async-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { SystemAgentOperation } from "../../system-agent/operation-types.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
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

describe("prepareDelegatedSystemAgentApproval", () => {
  it("recovers a stale approval read through the production proposal owner", async (testContext) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (fixture) => {
      const database = openOpenClawStateDatabase({ env: fixture.env });
      writeExecApprovalsConfigRow({
        db: database.db,
        file: { version: 1, defaults: { security: "full" } },
      });
      const staleReadContext = captureOpenClawStateWorkerContext({ env: fixture.env });
      await closeOpenClawStateDatabaseAsync();

      let admissionInvalidated = false;
      let admissionRecaptured = false;
      const assertCurrentPolicy = async () => {
        try {
          const readCurrent = await prepareExecApprovalsCurrentRead(staleReadContext, () => {
            admissionRecaptured = true;
          });
          expect(readCurrent().defaults?.security).toBe("full");
        } catch (error) {
          const cause = error instanceof Error ? error.cause : undefined;
          admissionInvalidated = isStateDatabaseReadAdmissionInvalidatedError(cause ?? error);
          throw error;
        }
      };
      const effect = vi.fn();
      const resolveOperatorApproval = vi.fn(async (decision: ExecApprovalDecision | null) => {
        if (!decision) {
          return null;
        }
        effect();
        return { text: "Applied the fresh proposal.", action: "none" as const, applied: true };
      });
      const proposal = {
        operation: {
          kind: "config-set" as const,
          path: "messages.responsePrefix",
          value: "stale-admission-proof",
        },
        hash: "b".repeat(64),
      };
      const session = approvalSession(proposal, resolveOperatorApproval);
      const sessionId = "delegate-stale-admission";
      const sessions = new Map([[sessionId, session]]);
      const manager = createTestApprovalManager<SystemAgentApprovalRequestPayload>(testContext, {
        approvalKind: "system-agent",
        resolveAllowedDecisions: (request) => request.allowedDecisions,
        validateAgentRuntimeDelegatedAuthority: validateAgentRunDelegatedAuthority,
      });
      const context = {
        systemAgentApprovalManager: manager,
        broadcast: vi.fn(),
        approvalEvents: { publishRequested: vi.fn(), publishResolved: vi.fn() },
      } as unknown as GatewayRequestContext;
      const operationalRunInstance = createOperationalRunInstanceRef("stale-approval-read-run");
      claimAgentRunDelegatedAuthority(operationalRunInstance);

      try {
        const resolution = await withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: "agent:main:main",
            operationalRunInstance,
            fullPermission: true,
            assertAutoApproveChangesCurrent: assertCurrentPolicy,
          },
          () =>
            resolveTestProposal({
              context,
              sessions,
              session,
              sessionId,
              delegation: { agentId: "main", sessionKey: "agent:main:main" },
              proposal,
            }),
        );
        const expectAutomatic = process.env.PROOF_SIDE !== "base";
        if (expectAutomatic) {
          expect(resolution).toMatchObject({
            kind: "completed",
            reply: { text: "Applied the fresh proposal.", applied: true },
          });
          expect(admissionRecaptured).toBe(true);
          expect(admissionInvalidated).toBe(false);
        } else {
          expect(resolution.kind).toBe("approval");
          expect(admissionRecaptured).toBe(false);
          expect(admissionInvalidated).toBe(true);
          if (resolution.kind !== "approval") {
            throw new Error("base unexpectedly auto-approved the stale proposal");
          }
          expect(await manager.resolve(resolution.id, "allow-once", "test-operator")).toBe(true);
          await expect(resolution.completion).resolves.toMatchObject({
            text: "Applied the fresh proposal.",
            applied: true,
          });
        }
        expect(effect).toHaveBeenCalledOnce();
        expect(resolveOperatorApproval).toHaveBeenCalledWith(
          "allow-once",
          proposal.hash,
          expect.any(Function),
          undefined,
        );
        process.stderr.write(
          `PR203858_SYSTEM_AGENT_APPROVAL_PROOF ${JSON.stringify({
            side: process.env.PROOF_SIDE ?? "candidate",
            testedSha: process.env.PROOF_HEAD_SHA ?? null,
            owner: "prepareDelegatedSystemAgentApproval",
            proposal: proposal.operation,
            staleAdmission: admissionInvalidated || admissionRecaptured,
            admissionInvalidated,
            admissionRecaptured,
            automatic: expectAutomatic,
            effectApplied: true,
            result: "Applied the fresh proposal.",
          })}\n`,
        );
      } finally {
        await manager.drain();
        await closeOpenClawStateDatabaseAsync();
      }
    });
  });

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
});
