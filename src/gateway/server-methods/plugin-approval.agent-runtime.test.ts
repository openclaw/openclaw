import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import type { PluginApprovalRequestPayload } from "../../infra/plugin-approvals.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import type { ExecApprovalManager } from "../exec-approval-manager.js";
import {
  createPreparedTestApprovalManager,
  createTestApprovalFixture,
} from "../exec-approval-manager.test-support.js";
import * as workerRunOwner from "../worker-environments/worker-turn-run-owner.js";
import { waitForApprovalRequested } from "./approval-request.test-support.js";
import { createPluginApprovalHandlers } from "./plugin-approval.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

function executionIdentity() {
  return {
    tokenVersion: 1 as const,
    createdAt: 1,
    runId: "run-1",
    contextId: "context-1",
    executionId: "execution-1",
  };
}

function identityWithoutExecution(): AgentRuntimeIdentity {
  const operationalRunInstance = { instanceId: "instance-run-1", runId: "run-1" };
  return {
    kind: "agentRuntime",
    agentId: "main",
    sessionKey: "agent:main:session-1",
    operationalRunInstance,
    delegatedAuthority: {
      kind: "local",
      operationalRunInstance,
      lifecycleGeneration: "generation-1",
      claimId: "claim-1",
    },
  };
}

function requestOptions(params: {
  request: Record<string, unknown>;
  identity: AgentRuntimeIdentity;
  validateAuthority?: () => boolean;
}): GatewayRequestHandlerOptions {
  return {
    req: { method: "plugin.approval.request", params: params.request, id: "req-1" },
    params: params.request,
    client: {
      connId: "conn-agent-runtime",
      connect: { client: { id: "test-client", displayName: "Test Client" } },
      internal: { agentRuntimeIdentity: params.identity },
    },
    isWebchatConnect: () => false,
    respond: vi.fn(),
    context: {
      broadcast: vi.fn(),
      getRuntimeConfig: () => ({ agents: { entries: { main: {} } } }),
      logGateway: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
      hasExecApprovalClients: () => true,
      validateAgentRuntimeApprovalAuthority: params.validateAuthority ?? (() => true),
    },
  } as unknown as GatewayRequestHandlerOptions;
}

function approvalFixture(test: TestContext, validate = () => true, prepare = false) {
  const options = {
    approvalKind: "plugin" as const,
    validateAgentRuntimeDelegatedAuthority: validate,
  };
  return prepare
    ? createPreparedTestApprovalManager<PluginApprovalRequestPayload>(test, options)
    : createTestApprovalFixture<PluginApprovalRequestPayload>(test, options);
}

async function requestApproval(
  fixture: Awaited<ReturnType<typeof approvalFixture>>,
  options: GatewayRequestHandlerOptions,
) {
  const { pending, payload } = await waitForApprovalRequested(
    options.context,
    "plugin.approval.requested",
    () => fixture.track(Promise.resolve(requestHandler(fixture.manager)(options))),
  );
  const id = fixture.manager.listLocalPendingRecords()[0]!.id;
  expect(payload).toMatchObject({ id });
  return { pending, id };
}

function requestHandler(
  manager: ExecApprovalManager<PluginApprovalRequestPayload>,
): NonNullable<ReturnType<typeof createPluginApprovalHandlers>["plugin.approval.request"]> {
  const handler = createPluginApprovalHandlers(manager)["plugin.approval.request"];
  if (!handler) {
    throw new Error("plugin approval request handler is unavailable");
  }
  return handler;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("plugin approval signed agent runtime", () => {
  it.for([
    { actionClass: "read", severity: undefined, expected: "info" },
    { actionClass: "write", severity: undefined, expected: "warning" },
    { actionClass: "run", severity: undefined, expected: "warning" },
    { actionClass: "spawn", severity: undefined, expected: "warning" },
    { actionClass: "unknown", severity: undefined, expected: "warning" },
    { actionClass: undefined, severity: undefined, expected: "warning" },
    { actionClass: "read", severity: "warning", expected: "warning" },
    { actionClass: "read", severity: "critical", expected: "critical" },
    { actionClass: "write", severity: "info", expected: "info" },
  ] as const)(
    "uses only host class $actionClass for the $severity severity default",
    async (entry, test) => {
      const fixture = await approvalFixture(test, undefined, true);
      await fixture.run(async () => {
        const options = requestOptions({
          request: {
            title: "Review native operation",
            description: "Policy approval",
            severity: entry.severity,
            twoPhase: true,
            allowedDecisions: ["allow-once", "deny"],
          },
          identity: {
            ...identityWithoutExecution(),
            approvalOwnerPluginId: "policy",
            approvalActionClass: entry.actionClass,
          },
        });
        const { pending, id } = await requestApproval(fixture, options);
        try {
          expect((await fixture.manager.getSnapshot(id))?.request).toMatchObject({
            severity: entry.expected,
            allowedDecisions: ["allow-once", "deny"],
            ...(entry.actionClass ? { approvalActionClass: entry.actionClass } : {}),
          });
          if (!entry.actionClass) {
            expect((await fixture.manager.getSnapshot(id))?.request).not.toHaveProperty(
              "approvalActionClass",
            );
          }
        } finally {
          await fixture.manager.resolve(id, "deny");
          await pending;
        }
      });
    },
  );

  it.for(["actionClass", "approvalActionClass"])(
    "rejects raw $0 class metadata before creating an approval",
    async (field, test) => {
      const fixture = await approvalFixture(test);
      await fixture.run(async () => {
        for (const signed of [false, true]) {
          const options = requestOptions({
            request: { title: "Review operation", description: "Read only", [field]: "read" },
            identity: {
              ...identityWithoutExecution(),
              approvalOwnerPluginId: "policy",
              approvalActionClass: "write",
            },
          });
          if (!signed && options.client) {
            options.client.internal = undefined;
          }
          await requestHandler(fixture.manager)(options);
          expect(vi.mocked(options.respond).mock.calls[0]?.[0]).toBe(false);
          expect(await fixture.manager.listPendingRecords()).toHaveLength(0);
        }
      });
    },
  );

  it.for(["withdrawal", "expiry"] as const)(
    "closes the captured worker wait on plugin approval %s",
    async (outcome, testContext) => {
      const fixture = await approvalFixture(testContext, undefined, true);
      const { manager } = fixture;
      const runtimeIdentity = identityWithoutExecution();
      const turnClaim = {
        sessionId: "worker-session",
        claimId: "worker-claim",
        runId: "run-1",
        placementGeneration: 1,
        owner: { kind: "worker" as const, environmentId: "worker-env", ownerEpoch: 1 },
      };
      runtimeIdentity.delegatedAuthority = {
        ...runtimeIdentity.delegatedAuthority,
        kind: "worker",
        turnClaim,
      };
      runtimeIdentity.approvalOwnerPluginId = "test-plugin";
      const close = vi.fn();
      const beginApprovalWait = vi.fn<workerRunOwner.WorkerTurnLiveEventOwner["beginApprovalWait"]>(
        () => ({ close, updateDeadline: vi.fn() }),
      );
      vi.spyOn(workerRunOwner, "captureWorkerTurnLiveEventOwner").mockReturnValue({
        beginApprovalWait,
        record: vi.fn(),
        isCancelled: () => false,
        isCancelledFinishing: () => false,
      });
      await fixture.run(async () => {
        const opts = requestOptions({
          request: {
            title: "Approve worker action",
            description: "Test",
            twoPhase: true,
            timeoutMs: 60_000,
          },
          identity: runtimeIdentity,
        });
        const { pending } = await requestApproval(fixture, opts);
        const record = manager.listLocalPendingRecords()[0]!;
        expect(beginApprovalWait).toHaveBeenCalledExactlyOnceWith(
          record.expiresAtMs,
          expect.any(Function),
        );
        const isPending = beginApprovalWait.mock.calls[0]![1];
        expect(isPending()).toBe(true);
        if (outcome === "withdrawal") {
          await manager.forceDenyDetailed(
            record.id,
            "run-aborted",
            { kind: "system", id: null },
            "cancelled",
          );
          expect(isPending()).toBe(false);
        } else {
          const now = vi.spyOn(Date, "now").mockReturnValue(record.expiresAtMs);
          try {
            expect(isPending()).toBe(false);
            await manager.expire(record.id);
          } finally {
            now.mockRestore();
          }
        }
        await pending;
        expect(isPending()).toBe(false);
        expect(close).toHaveBeenCalledOnce();
      });
    },
  );

  it("rejects closed authority before creating a plugin approval", async (testContext) => {
    const fixture = await approvalFixture(testContext, () => false);
    const { manager } = fixture;
    await fixture.run(async () => {
      const opts = requestOptions({
        request: { title: "Sensitive action", description: "D" },
        identity: {
          ...identityWithoutExecution(),
          approvalOwnerPluginId: "codex",
        },
        validateAuthority: () => false,
      });

      await requestHandler(manager)(opts);

      expect(await manager.listPendingRecords()).toHaveLength(0);
      expect(vi.mocked(opts.respond).mock.calls[0]?.[2]).toMatchObject({
        message: expect.stringContaining("The approval run ended"),
      });
    });
  });

  it("rejects a signed runtime without a host-resolved approval owner", async (testContext) => {
    const fixture = await approvalFixture(testContext);
    const { manager } = fixture;
    await fixture.run(async () => {
      const opts = requestOptions({
        request: { pluginId: "forged", title: "Sensitive action", description: "D" },
        identity: identityWithoutExecution(),
      });

      await requestHandler(manager)(opts);

      expect(vi.mocked(opts.respond).mock.calls[0]?.[2]).toMatchObject({
        message: expect.stringContaining("signed plugin approval owner is unavailable"),
      });
    });
  });

  it("uses signed runtime owner and route instead of forged request metadata", async (testContext) => {
    const fixture = await approvalFixture(testContext, undefined, true);
    const { manager, databaseOptions: options } = fixture;
    await fixture.run(async () => {
      const opts = requestOptions({
        request: {
          pluginId: "forged-plugin",
          title: "Sensitive action",
          description: "D",
          policySubject: {
            pluginKey: "calendar",
            tool: "create_event.raw",
          },
          agentId: "forged-agent",
          sessionKey: "forged-session",
          turnSourceChannel: "forged-channel",
          turnSourceTo: "forged-target",
          twoPhase: true,
        },
        identity: {
          ...identityWithoutExecution(),
          executionIdentity: executionIdentity(),
          approvalOwnerPluginId: "codex",
          approvalOrigin: { kind: "parent" },
          turnSourceChannel: "telegram",
          turnSourceTo: "chat-1",
          turnSourceAccountId: "default",
          turnSourceThreadId: "thread-1",
        },
      });

      const { pending, id: approvalId } = await requestApproval(fixture, opts);
      expect((await manager.getSnapshot(approvalId))?.request).toMatchObject({
        pluginId: "codex",
        policySubject: {
          pluginKey: "calendar",
          tool: "create_event.raw",
        },
        agentId: "main",
        sessionKey: "agent:main:session-1",
        approvalOrigin: { kind: "parent" },
        turnSourceChannel: "telegram",
        turnSourceTo: "chat-1",
        turnSourceAccountId: "default",
        turnSourceThreadId: "thread-1",
      });
      expect(
        openOpenClawStateDatabase(options)
          .db.prepare(
            "SELECT approval_id, source_context_id, source_execution_id FROM operator_approval_execution_identities WHERE approval_id = ?",
          )
          .get(approvalId),
      ).toEqual({
        approval_id: approvalId,
        source_context_id: "context-1",
        source_execution_id: "execution-1",
      });
      await manager.resolve(approvalId, "deny");
      await pending;
    });
  });

  it("rejects a plugin reviewer policy subject from an unsigned client", async (testContext) => {
    const fixture = createTestApprovalFixture<PluginApprovalRequestPayload>(testContext, {
      approvalKind: "plugin",
    });
    await fixture.run(async () => {
      const opts = requestOptions({
        request: {
          title: "Sensitive action",
          description: "D",
          policySubject: { pluginKey: "calendar" },
        },
        identity: identityWithoutExecution(),
      });
      (opts.client as { internal?: unknown }).internal = undefined;

      await requestHandler(fixture.manager)(opts);

      expect(await fixture.manager.listPendingRecords()).toHaveLength(0);
      expect(vi.mocked(opts.respond).mock.calls[0]?.[2]).toMatchObject({
        message: expect.stringContaining("requires agent runtime authority"),
      });
    });
  });

  it("does not create execution identity storage when collection is disabled", async (testContext) => {
    const fixture = await approvalFixture(testContext, undefined, true);
    const { manager, databaseOptions: options } = fixture;
    await fixture.run(async () => {
      const opts = requestOptions({
        request: { title: "Sensitive action", description: "D", twoPhase: true },
        identity: {
          ...identityWithoutExecution(),
          approvalOwnerPluginId: "codex",
        },
      });

      const { pending, id: approvalId } = await requestApproval(fixture, opts);
      expect(
        openOpenClawStateDatabase(options)
          .db.prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'operator_approval_execution_identities'",
          )
          .get(),
      ).toBeUndefined();
      await manager.resolve(approvalId, "deny");
      await pending;
    });
  });
});
