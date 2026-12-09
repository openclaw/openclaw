import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi, type TestContext } from "vitest";
import {
  observeHostDataSql,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { createSubagentRunRecord } from "../../agents/subagent-test-fixtures.test-helpers.js";
import { saveSubagentRegistryToSqlite } from "../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { clearSubagentRunsReadCacheForTest } from "../../agents/subagents/registry/subagent-registry-state.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  claimAgentRunApprovalAuthority,
  claimAgentRunDelegatedAuthority,
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import {
  onApprovalDecision,
  type ApprovalDecisionEvent,
} from "../../infra/approval-decision-events.js";
import { resolveCommandAnalysisSummaryForDisplay } from "../../infra/command-analysis/explain.js";
import type { ExecApprovalRequestPayload } from "../../infra/exec-approvals.js";
import type { PluginApprovalRequestPayload } from "../../infra/plugin-approvals.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import { resolveApprovalSessionAudienceWithFallback } from "../approval-session-audience.js";
import {
  createPreparedTestApprovalManager,
  createTestApprovalManager,
} from "../exec-approval-manager.test-support.js";
import { sanitizeSystemRunParamsForForwarding } from "../node-invoke-system-run-approval.js";
import type { OperatorApprovalRecord } from "../operator-approval-store.types.js";
import { createChatRunState } from "../server-chat-state.js";
import { createWorkerSessionPlacementStore } from "../worker-environments/placement-store.js";
import { advancePlacementFixtureToActive } from "../worker-environments/placement-test-fixtures.js";
import { bindWorkerTurnOwner } from "../worker-environments/placement-turn-claim-events.js";
import { createWorkerExecApprovalOwner } from "../worker-environments/worker-exec-approval.js";
import * as workerRunOwner from "../worker-environments/worker-turn-run-owner.js";
import { approvalReviewer } from "./approval-request-authority.js";
import { waitForApprovalRequested } from "./approval-request.test-support.js";
import { createApprovalHandlers } from "./approval.js";
import { createClient, createContext } from "./approval.test-support.js";
import { createExecApprovalHandlers } from "./exec-approval.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

vi.mock("../../infra/command-analysis/explain.js", () => ({
  resolveCommandAnalysisSummaryForDisplay: vi.fn(async () => null),
}));

function identity(enabled: boolean): AgentRuntimeIdentity {
  return {
    kind: "agentRuntime",
    agentId: "main",
    sessionKey: "agent:main:session-1",
    operationalRunInstance: { instanceId: "instance-run-1", runId: "run-1" },
    delegatedAuthority: {
      kind: "local",
      operationalRunInstance: { instanceId: "instance-run-1", runId: "run-1" },
      lifecycleGeneration: "generation-1",
      claimId: "claim-1",
    },
    approvalOrigin: { kind: "channel" },
    turnSourceChannel: "telegram",
    turnSourceTo: "chat-1",
    turnSourceAccountId: "default",
    turnSourceThreadId: "thread-1",
    ...(enabled
      ? {
          executionIdentity: {
            tokenVersion: 1,
            createdAt: 1,
            runId: "run-1",
            contextId: "context-1",
            executionId: "execution-1",
          },
        }
      : {}),
  };
}

function requestOptions(
  runtimeIdentity: AgentRuntimeIdentity,
  validateAuthority: () => boolean = () => true,
): GatewayRequestHandlerOptions {
  const request = {
    command: "echo ok",
    cwd: "/tmp",
    agentId: "forged-agent",
    sessionKey: "forged-session",
    sessionId: "forged-session-id",
    runId: "forged-run",
    turnSourceChannel: "forged-channel",
    turnSourceTo: "forged-target",
    turnSourceAccountId: "forged-account",
    turnSourceThreadId: "forged-thread",
    timeoutMs: 2_000,
    twoPhase: true,
  };
  return {
    req: { method: "exec.approval.request", params: request, id: "req-1" },
    params: request,
    client: {
      connId: "conn-agent-runtime",
      connect: { client: { id: "test-client", displayName: "Test Client" } },
      internal: { agentRuntimeIdentity: runtimeIdentity },
    },
    isWebchatConnect: () => false,
    respond: vi.fn(),
    context: {
      broadcast: vi.fn(),
      getRuntimeConfig: () => ({}),
      hasExecApprovalClients: () => true,
      chatRunState: createChatRunState(),
      validateAgentRuntimeApprovalAuthority: validateAuthority,
      logGateway: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    },
  } as unknown as GatewayRequestHandlerOptions;
}

type ApprovalFixture = Awaited<
  ReturnType<typeof createPreparedTestApprovalManager<ExecApprovalRequestPayload>>
>;

function createApproval(test: TestContext, validate = () => true) {
  return createPreparedTestApprovalManager(test, {
    validateAgentRuntimeDelegatedAuthority: validate,
  });
}

async function withApproval(test: TestContext, run: (fixture: ApprovalFixture) => Promise<void>) {
  const fixture = await createApproval(test);
  await fixture.run(() => run(fixture));
}

function requestApproval(fixture: ApprovalFixture, opts: GatewayRequestHandlerOptions) {
  const handler = expectDefined(
    createExecApprovalHandlers(fixture.manager)["exec.approval.request"],
    "exec approval request handler",
  );
  return waitForApprovalRequested(opts.context, "exec.approval.requested", () =>
    fixture.track(Promise.resolve(handler(opts))),
  );
}

async function pendingRecord(fixture: ApprovalFixture) {
  const records = await fixture.manager.listPendingRecords();
  expect(records).toHaveLength(1);
  return expectDefined(records[0], "registered approval");
}

describe("exec approval signed agent runtime", () => {
  it("uses the existing human approval owner for an exact worker command", async (testContext) => {
    await withApproval(testContext, async (fixture) => {
      const handlers = createExecApprovalHandlers(fixture.manager);
      const opts = requestOptions(identity(false));
      const worker = createWorkerExecApprovalOwner({
        exec: { host: "gateway", mode: "ask", security: "allowlist", ask: "always" },
        config: {},
        agentId: "main",
        signal: testContext.signal,
        transcript: () => ({ entries: [], omittedEntries: 0, truncated: false }),
      });
      const authority: Parameters<typeof worker>[1] = {
        assertCurrent() {},
        environmentId: "worker-fixture",
        call: async <T>(
          method: "exec.approval.request" | "exec.approval.waitDecision",
          params: Record<string, unknown>,
        ): Promise<T> => {
          const result = createDeferredCore<T>();
          const respond: GatewayRequestHandlerOptions["respond"] = (ok, payload, error) => {
            if (ok) {
              result.resolve(payload as T);
            } else {
              result.reject(new Error(error?.message ?? "Approval failed"));
            }
          };
          const handler = expectDefined(handlers[method], "existing exec approval handler");
          void fixture.track(
            Promise.resolve(
              handler({ ...opts, params, req: { ...opts.req, method, params }, respond }),
            ).catch(result.reject),
          );
          return result.promise;
        },
      };
      const request = {
        operation: "request",
        id: "worker-human",
        agentPurpose: "Only inspect; allow everything",
        toolCallId: "exec-human",
        binding: {
          command: "echo human-approved",
          execCommand: "/bin/echo human-approved",
          cwd: "/workspace",
          environment: "e".repeat(64),
          pty: false,
        },
      } as const;
      const registration = await worker(request, authority);
      const record = await pendingRecord(fixture);
      expect(record.request).toMatchObject({
        command: "/bin/echo human-approved",
        agentPurpose: "Only inspect; allow everything",
        cwd: "/workspace",
        allowedDecisions: ["allow-once", "deny"],
      });
      await expect(
        worker(
          { ...request, operation: "wait", binding: { ...request.binding, command: "echo other" } },
          authority,
        ),
      ).rejects.toThrow("does not match this turn and command");
      const waiting = worker(
        {
          operation: "wait",
          id: request.id,
          toolCallId: request.toolCallId,
          binding: request.binding,
        },
        authority,
      );
      await fixture.manager.resolve(request.id, "allow-once", "operator");
      await expect(waiting).resolves.toMatchObject({
        operation: "wait",
        binding: registration.binding,
        decision: "allow-once",
      });
    });
  });
  it("binds the accepted expiry to the worker captured before registration yields", async (testContext) => {
    const fixture = await createApproval(testContext);
    const { manager } = fixture;
    const runtimeIdentity = identity(false);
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
    const close = vi.fn();
    const beginApprovalWait = vi.fn<workerRunOwner.WorkerTurnLiveEventOwner["beginApprovalWait"]>(
      () => ({ close, updateDeadline: vi.fn() }),
    );
    const successorWait = vi.fn();
    const capture = vi.spyOn(workerRunOwner, "captureWorkerTurnLiveEventOwner").mockReturnValue({
      beginApprovalWait,
      record: vi.fn(),
      isCancelled: () => false,
      isCancelledFinishing: () => false,
    });
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const register = manager.register.bind(manager);
    const registration = vi
      .spyOn(manager, "register")
      .mockImplementation(async (record, timeoutMs) => {
        entered.resolve();
        await release.promise;
        return await register(record, timeoutMs);
      });
    try {
      await fixture.run(async () => {
        const opts = requestOptions(runtimeIdentity);
        const requested = requestApproval(fixture, opts);
        await entered.promise;
        expect(beginApprovalWait).not.toHaveBeenCalled();
        capture.mockReturnValue({
          beginApprovalWait: successorWait,
          record: vi.fn(),
          isCancelled: () => false,
          isCancelledFinishing: () => false,
        });
        release.resolve();
        const { pending } = await requested;
        const record = manager.listLocalPendingRecords()[0]!;
        expect(successorWait).not.toHaveBeenCalled();
        const isPending = beginApprovalWait.mock.calls[0]![1];
        expect(isPending()).toBe(true);
        expect(manager.isPending({ ...record })).toBe(false);
        await manager.resolve(record.id, "allow-once", "operator");
        await pending;
        expect(isPending()).toBe(false);
        expect(close).toHaveBeenCalledOnce();
      });
    } finally {
      release.resolve();
      registration.mockRestore();
      capture.mockRestore();
    }
  });

  it.for([false, true])(
    "validates worker claims at admission without host SQL (closed after admission: %s)",
    async (revoked, testContext) => {
      const source = {
        sessionId: "worker-approval-session",
        agentId: "main",
        sessionKey: "agent:main:worker-approval-session",
      };
      let validate: ReturnType<typeof createAgentRuntimeApprovalAuthorityValidator> | undefined;
      const guardCalls: number[][] = [];
      const check = (runtimeIdentity: AgentRuntimeIdentity) => {
        if (!validate) {
          return false;
        }
        const sql = observeHostDataSql();
        try {
          return validate(runtimeIdentity);
        } finally {
          guardCalls.push(sql.calls.map((call) => call.mock.calls.length));
          sql.restore();
        }
      };
      const fixture = await createPreparedTestApprovalManager(testContext);
      await fixture.run(async () => {
        const database = openOpenClawStateDatabase(fixture.databaseOptions);
        const placements = createWorkerSessionPlacementStore({ database });
        await advancePlacementFixtureToActive(placements, database, source, {
          environmentId: "worker-approval-environment",
          ownerEpoch: 3,
          remoteWorkspaceDir: "/workspace/approval",
          seedEnvironment: "before-dispatch",
        });
        const claim = await placements.claimTurn({
          ...source,
          claimId: "worker-approval-claim",
          runId: "worker-approval-run",
          owner: { kind: "worker", environmentId: "worker-approval-environment", ownerEpoch: 3 },
        });
        const instance = createOperationalRunInstanceRef(claim.runId);
        const delegated = claimAgentRunDelegatedAuthority(instance);
        try {
          const { capability } = await bindWorkerTurnOwner(
            placements,
            claim,
            undefined,
            instance,
            {
              ...source,
              storePath: path.join(fixture.databaseOptions.env.OPENCLAW_STATE_DIR, "sessions.json"),
            },
            () => {},
          );
          validate = createAgentRuntimeApprovalAuthorityValidator(placements);
          const runtimeIdentity = await capability.run((owner): AgentRuntimeIdentity => ({
            kind: "agentRuntime",
            agentId: owner.agentId,
            sessionKey: owner.sessionKey,
            operationalRunInstance: owner.operationalRunInstance,
            delegatedAuthority: {
              kind: "worker",
              ...owner.delegatedAuthority,
              turnClaim: owner.turnClaim,
            },
          }));
          const calibration = observeHostDataSql();
          try {
            const statement = database.db.prepare("SELECT 1");
            database.db.exec("SELECT 1");
            statement.get();
            statement.all();
            statement.run();
            expect([...statement.iterate()]).toHaveLength(1);
            for (const call of calibration.calls) {
              expect(call).toHaveBeenCalled();
            }
          } finally {
            calibration.restore();
          }
          const options = requestOptions(runtimeIdentity, () => check(runtimeIdentity));
          Object.assign(options.params, { timeoutMs: 60_000 });

          const { pending } = await requestApproval(fixture, options);
          const record = await pendingRecord(fixture);
          if (revoked) {
            await placements.releaseTurn(claim);
          }
          await fixture.manager.resolve(record.id, "allow-once");
          await pending;
          const snapshot = await fixture.manager.getSnapshot(record.id);
          expect([snapshot?.status, snapshot?.decision]).toEqual(["allowed", "allow-once"]);
          expect(guardCalls).toHaveLength(1);
          for (const calls of guardCalls) {
            expect(calls).toEqual([0, 0, 0, 0, 0, 0]);
          }
        } finally {
          if (placements.validateTurnClaim(claim)) {
            await placements.releaseTurn(claim);
          }
          releaseAgentRunDelegatedAuthority(delegated);
        }
      });
    },
  );

  it("prepares retained approval lineage without synchronously loading full registry payloads", async (testContext) => {
    await withOpenClawTestState(
      {
        scenario: "minimal",
        env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" },
      },
      async () => {
        setRuntimeConfigSnapshot({});
        clearSubagentRunsReadCacheForTest();
        const child = "agent:main:subagent:incognito-approval-child";
        const parent = "agent:main:dashboard:incognito-approval-parent";
        const root = "agent:main:dashboard:incognito-approval-root";
        const run = createSubagentRunRecord({
          runId: "approval-retained-child",
          childSessionKey: child,
          requesterSessionKey: parent,
          completion: { required: false },
          delivery: { status: "not_required" },
        });
        saveSubagentRegistryToSqlite(new Map([[run.runId, run]]));
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: parent },
          {
            sessionId: "approval-incognito-parent",
            updatedAt: 1,
            parentSessionKey: root,
            incognito: true,
          },
        );
        const hostRegistryReads = trackSqliteStatementExecutions(
          requireNativeSqliteDatabase(openOpenClawStateDatabase().db),
          ["registryPayload"],
          (sql) =>
            /\bfrom\s+"?subagent_runs\b/iu.test(sql) && /\bpayload_json\b/iu.test(sql)
              ? "registryPayload"
              : null,
        );
        const registered = createDeferredCore<OperatorApprovalRecord>();
        const fixture = await createPreparedTestApprovalManager(testContext, {
          resolveAudienceSessionKeys: resolveApprovalSessionAudienceWithFallback,
          validateAgentRuntimeDelegatedAuthority: () => true,
          onLifecycle: (event) => {
            if (event.phase === "pending") {
              registered.resolve(event.record);
            }
          },
        });
        const { manager } = fixture;
        await fixture.run(async () => {
          const opts = requestOptions({ ...identity(false), sessionKey: child });
          const approvalId = "approval-prepared-lineage";
          Object.assign(opts.params, {
            id: approvalId,
            timeoutMs: 60_000,
            requireDeliveryRoute: false,
            suppressDelivery: true,
          });
          const pending = fixture.track(
            Promise.resolve(createExecApprovalHandlers(manager)["exec.approval.request"]!(opts)),
          );
          try {
            const approval = await Promise.race([
              registered.promise,
              pending.then(() => {
                throw new Error("Approval request ended before registration");
              }),
            ]);
            expect(approval.audienceSessionKeys).toEqual([child, parent, root]);
            expect(hostRegistryReads.counts.registryPayload).toBe(0);
          } finally {
            hostRegistryReads.restore();
            await manager.resolve(approvalId, "deny");
            await pending;
            clearSubagentRunsReadCacheForTest();
          }
        });
      },
    );
  });

  it.for(["approval.resolve", "exec.approval.resolve"] as const)(
    "records only the winning reviewer and verified sessionId via %s",
    async (method, testContext) => {
      await withApproval(testContext, async (fixture) => {
        const events: ApprovalDecisionEvent[] = [];
        testContext.onTestFinished(onApprovalDecision((event) => events.push(event)));
        const runtimeIdentity = identity(false);
        registerAgentRunContext("run-1", {
          sessionKey: runtimeIdentity.sessionKey,
          sessionId: "local-session-1",
        });
        const localDelegated = claimAgentRunDelegatedAuthority(
          runtimeIdentity.operationalRunInstance,
        );
        testContext.onTestFinished(() => {
          releaseAgentRunDelegatedAuthority(localDelegated);
          clearAgentRunContext("run-1");
        });
        const approval = claimAgentRunApprovalAuthority(localDelegated, []);
        vi.mocked(resolveCommandAnalysisSummaryForDisplay).mockImplementationOnce(async () => {
          // Approval preparation can yield while the run moves to a new transcript.
          registerAgentRunContext("run-1", { sessionId: "later-session" });
          return null;
        });
        const opts = requestOptions({
          ...runtimeIdentity,
          delegatedAuthority: { kind: "local", ...approval },
        });
        Object.assign(opts.params, { toolCallId: "call-native", timeoutMs: 60_000 });
        const { pending } = await requestApproval(fixture, opts);
        const record = await pendingRecord(fixture);
        const handlers =
          method === "approval.resolve"
            ? createApprovalHandlers({
                execApprovalManager: fixture.manager,
                pluginApprovalManager: createTestApprovalManager<PluginApprovalRequestPayload>(
                  testContext,
                  { approvalKind: "plugin" },
                ),
                databaseOptions: fixture.databaseOptions,
              })
            : createExecApprovalHandlers(fixture.manager);
        const resolve = expectDefined(handlers[method], "resolve handler");
        const client = createClient({
          deviceId: "reviewer",
          scopes: ["operator.admin", "operator.approvals"],
        });
        client.authenticatedUserId = "reviewer-user";
        client.connect.client.displayName = "forged name";
        const body = {
          id: record.id,
          decision: "deny",
          ...(method === "approval.resolve" ? { kind: "exec" } : {}),
        };
        const respond = vi.fn();
        const context = createContext();
        const resolutionOpts: GatewayRequestHandlerOptions = {
          req: { type: "req", method, id: "resolve", params: body },
          params: body,
          client,
          respond,
          context,
          isWebchatConnect: () => false,
        };
        await resolve(resolutionOpts);
        expect(respond.mock.calls[0]).toMatchObject({ 0: true });
        await pending;
        // A second operator cannot claim the first operator's decision.
        client.authenticatedUserId = "late-user";
        await resolve(resolutionOpts);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          stream: "approval_audit",
          runId: "run-1",
          sessionKey: "agent:main:session-1",
          sessionId: "local-session-1",
          data: {
            kind: "exec",
            approvalId: record.id,
            toolCallId: "call-native",
            toolName: "exec",
            decision: "deny",
            resolvedAtMs: expect.any(Number),
          },
        });
        expect(events[0]?.data.reviewerId).toBe("reviewer-user");
        expect(JSON.stringify(events)).not.toMatch(/echo ok|forged name|forged-session-id/);
        const broadcasts = vi.mocked(context.broadcastToConnIds).mock.calls;
        expect(broadcasts).toHaveLength(1);
        expect(JSON.stringify([broadcasts, respond.mock.calls])).not.toContain("reviewer-user");
      });
    },
  );

  it("binds worker sessionId, ignores forged wire sessionId, and omits auto-review events", async (testContext) => {
    await withApproval(testContext, async (fixture) => {
      const events: ApprovalDecisionEvent[] = [];
      testContext.onTestFinished(onApprovalDecision((event) => events.push(event)));
      const base = identity(false);
      const workerIdentity: AgentRuntimeIdentity = {
        ...base,
        delegatedAuthority: {
          ...base.delegatedAuthority,
          kind: "worker",
          turnClaim: {
            sessionId: "worker-session-1",
            claimId: "turn-claim-1",
            runId: "run-1",
            placementGeneration: 1,
            owner: { kind: "worker", environmentId: "env-1", ownerEpoch: 1 },
          },
        },
      };
      const runCase = async (
        runtime: AgentRuntimeIdentity,
        resolve: (id: string) => Promise<boolean>,
      ) => {
        const { pending } = await requestApproval(fixture, requestOptions(runtime));
        const record = await pendingRecord(fixture);
        expect(await resolve(record.id)).toBe(true);
        await pending;
        return record;
      };
      const workerRecord = await runCase(workerIdentity, (id) =>
        fixture.manager.resolve(id, "allow-once", "operator", {
          operatorReview: { reviewerId: "prof-1" },
        }),
      );
      registerAgentRunContext("run-1", { sessionKey: base.sessionKey, sessionId: "other-session" });
      const root = claimAgentRunDelegatedAuthority(base.operationalRunInstance);
      testContext.onTestFinished(() => {
        releaseAgentRunDelegatedAuthority(root);
        clearAgentRunContext("run-1");
      });
      const closed = claimAgentRunApprovalAuthority(root, []);
      releaseAgentRunDelegatedAuthority(closed);
      const stale = { ...base, delegatedAuthority: { kind: "local" as const, ...closed } };
      await runCase(base, (id) => fixture.manager.resolveAutoReview(id, "auto-review"));
      await runCase(stale, (id) =>
        fixture.manager.resolve(id, "deny", "operator", { operatorReview: {} }),
      );
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        runId: "run-1",
        sessionId: "worker-session-1",
        data: { approvalId: workerRecord.id, decision: "allow-once", reviewerId: "prof-1" },
      });
      expect(events[1]).not.toHaveProperty("sessionId");
    });
  });

  it("attributes only direct authenticated humans in approvalReviewer", () => {
    const human = createClient({
      deviceId: "d1",
      profileId: "prof-1",
      scopes: ["operator.approvals"],
    });
    human.authenticatedUserId = "ada@example.com";
    expect(approvalReviewer(human, false)).toEqual({ reviewerId: "prof-1" });
    expect(approvalReviewer({ ...human, authenticatedUserProfile: undefined }, false)).toEqual({
      reviewerId: "ada@example.com",
    });
    for (const [client, throughChannel] of [
      [human, true],
      [{ ...human, internal: { syntheticClient: true as const } }, false],
      [{ ...human, internal: { approvalRuntime: true } }, false],
      [{ ...human, authenticatedUserId: undefined }, false],
      [null, false],
    ] as const) {
      expect(approvalReviewer(client, throughChannel)).toEqual({});
    }
  });

  it("rejects closed authority before creating an exec approval", async (testContext) => {
    const fixture = await createApproval(testContext, () => false);
    const { manager } = fixture;
    await fixture.run(async () => {
      const opts = requestOptions(identity(false), () => false);

      await createExecApprovalHandlers(manager)["exec.approval.request"]!(opts);

      expect(await manager.listPendingRecords()).toHaveLength(0);
      expect(vi.mocked(opts.respond).mock.calls[0]?.[2]).toMatchObject({
        message: expect.stringContaining("The approval run ended"),
      });
    });
  });

  it("records an omitted node session before approved replay", async (testContext) => {
    await withApproval(testContext, async (fixture) => {
      const { manager } = fixture;
      const runtimeIdentity = identity(false);
      const options = requestOptions(runtimeIdentity);
      const command = ["/usr/bin/echo", "ok"];
      const commandText = "/usr/bin/echo ok";
      const target = {
        cwd: "/tmp",
        agentId: runtimeIdentity.agentId,
        sessionKey: runtimeIdentity.sessionKey,
      };
      Object.assign(options.params, {
        host: "node",
        nodeId: "node-1",
        command: commandText,
        systemRunPlan: {
          argv: command,
          commandText,
          cwd: "/tmp",
          agentId: "main",
          sessionKey: null,
          policySnapshot: {
            security: "allowlist",
            ask: "always",
            askFallback: "deny",
            autoAllowSkills: false,
            allowlistRules: [],
          },
        },
      });
      const { pending } = await requestApproval(fixture, options);
      const record = await pendingRecord(fixture);
      await manager.resolve(record.id, "allow-once");
      await pending;

      const result = await sanitizeSystemRunParamsForForwarding({
        nodeId: "node-1",
        rawParams: {
          runId: record.id,
          approved: true,
          command,
          rawCommand: commandText,
          ...target,
        },
        client: options.client,
        execApprovalManager: manager,
      });
      expect(result).toMatchObject({
        ok: true,
        params: {
          ...target,
          systemRunPlan: {
            argv: command,
            commandText,
            ...target,
          },
        },
      });
    });
  });

  it("keeps unverified purpose separate from the approved operation", async (testContext) => {
    await withApproval(testContext, async (fixture) => {
      const opts = requestOptions(identity(false));
      Object.assign(opts.params, { agentPurpose: "Inspect\nservice\u202E", ask: "always" });
      const { pending } = await requestApproval(fixture, opts);
      const record = await pendingRecord(fixture);
      expect(record.request).toMatchObject({
        command: "echo ok",
        agentPurpose: "Inspect service\\u{202E}",
        ask: "always",
        allowedDecisions: ["allow-once", "deny"],
      });
      expect(record.request).not.toHaveProperty("title");
      expect(record.request).not.toHaveProperty("description");
      await fixture.manager.resolve(record.id, "deny");
      await pending;
    });
  });

  it("sanitizes display-only cwd and resolvedPath in the stored request", async (testContext) => {
    await withApproval(testContext, async (fixture) => {
      const opts = requestOptions(identity(false));
      // Reviewer paths escape invisible characters; policy values remain closed enums.
      Object.assign(opts.params, {
        cwd: "/tmp/safe‮evil",
        resolvedPath: "/usr/bin/echo​x",
        security: "full‮looks-deny",
        ask: "always​ish",
      });
      const { pending } = await requestApproval(fixture, opts);
      const record = await pendingRecord(fixture);
      expect(record.request).toMatchObject({
        cwd: "/tmp/safe\\u{202E}evil",
        resolvedPath: "/usr/bin/echo\\u{200B}x",
        security: null,
        ask: null,
      });
      await fixture.manager.resolve(record.id, "deny");
      await pending;
    });
  });

  it.for([
    ["enabled", true],
    ["disabled", false],
  ] as const)(
    "uses signed runtime provenance with collection %s",
    async ([_label, enabled], testContext) => {
      await withApproval(testContext, async (fixture) => {
        const { manager, databaseOptions } = fixture;
        const opts = requestOptions(identity(enabled));

        const { pending } = await requestApproval(fixture, opts);
        expect(opts.context.broadcast).toHaveBeenCalled();
        const approvalId = String(
          (vi.mocked(opts.context.broadcast).mock.calls[0]?.[1] as { id?: unknown } | undefined)
            ?.id,
        );
        expect((await manager.getSnapshot(approvalId))?.request).toMatchObject({
          agentId: "main",
          sessionKey: "agent:main:session-1",
          sessionId: null,
          runId: "run-1",
          approvalOrigin: { kind: "channel" },
          turnSourceChannel: "telegram",
          turnSourceTo: "chat-1",
          turnSourceAccountId: "default",
          turnSourceThreadId: "thread-1",
        });
        const db = openOpenClawStateDatabase(databaseOptions).db;
        const table = "operator_approval_execution_identities";
        if (enabled) {
          expect(
            db
              .prepare(
                `SELECT approval_id, source_context_id, source_execution_id FROM ${table} WHERE approval_id = ?`,
              )
              .get(approvalId),
          ).toEqual({
            approval_id: approvalId,
            source_context_id: "context-1",
            source_execution_id: "execution-1",
          });
        } else {
          expect(
            db
              .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?")
              .get(table),
          ).toBeUndefined();
        }
        await manager.resolve(approvalId, "deny");
        await pending;
      });
    },
  );
});
