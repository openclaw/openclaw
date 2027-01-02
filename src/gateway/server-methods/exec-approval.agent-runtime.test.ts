import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi, type TestContext } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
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
import { registerCronRunExecSource } from "../../infra/cron-run-exec-source.js";
import { LOGIN_APPROVAL_WARNING } from "../../infra/exec-approvals-core.js";
import type { ExecApprovalRequestPayload } from "../../infra/exec-approvals.js";
import type { PluginApprovalRequestPayload } from "../../infra/plugin-approvals.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import { resolveApprovalSessionAudienceWithFallback } from "../approval-session-audience.js";
import {
  createPreparedTestApprovalManager,
  createTestApprovalManager,
} from "../exec-approval-manager.test-support.js";
import { sanitizeSystemRunParamsForForwarding } from "../node-invoke-system-run-approval.js";
import * as approvalStore from "../operator-approval-store.js";
import type { OperatorApprovalRecord } from "../operator-approval-store.types.js";
import { createChatRunState } from "../server-chat-state.js";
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

it("keeps standing grant directories distinguishable in the bounded list reply", async (test) => {
  const prefix = "/workspace".repeat(55);
  const suffix = "/archive".repeat(40) + "/reports";
  const choices = ["east", "west"].flatMap((region) =>
    ["january", "february"].map((month) => ({
      region,
      month,
      cwd: "/" + region + prefix + "/" + month,
    })),
  );
  const directories = [
    "/daily reports",
    "/reports\t",
    "/reports\\u{9}",
    "/reports ",
    "/reports\\u0020",
    prefix + "/west" + suffix,
    prefix + "/east" + suffix,
    prefix + "/january",
    prefix + "/february",
    ...choices.map((choice) => choice.cwd),
    null,
  ];
  const list = vi.spyOn(approvalStore, "listCronStandingGrants").mockResolvedValue(
    directories.map((cwd, index) => ({
      grantId: String(index),
      mintedByApprovalId: "approval-" + index,
      agentId: "main",
      cronJobId: "nightly",
      cronJobName: "Nightly",
      jobConfigRevision: "r1",
      operationBinding: JSON.stringify({ v: 1, command: "pwd", cwd }),
      createdAtMs: 1,
      expiresAtMs: null,
      lastUsedAtMs: null,
      revokedAtMs: null,
      revokedBy: null,
      useCount: 0,
    })),
  );
  test.onTestFinished(() => {
    list.mockRestore();
  });
  const method = "exec.approval.grants.list";
  const handler = expectDefined(
    createExecApprovalHandlers(createTestApprovalManager(test))[method],
    method,
  );
  async function readGrants(caps: string[], controlUi = true) {
    const client = createClient({ deviceId: "reviewer", scopes: ["operator.approvals"] });
    if (controlUi) {
      client.connect.client.id = "openclaw-control-ui";
    }
    client.connect.caps = caps;
    const respond = vi.fn();
    await handler({
      req: { type: "req", method, id: "list" },
      params: {},
      respond,
      client,
      context: createContext(),
      isWebchatConnect: () => false,
    });
    return respond.mock.calls[0]?.[1];
  }
  const display = ["approval-grant-directory-display"];
  const defaults = {
    grants: directories.map((cwd) => ({ cwd: cwd?.replace("\t", "\\u{9}").slice(0, 512) ?? null })),
  };
  expect(await readGrants([])).toMatchObject(defaults);
  expect(await readGrants(display, false)).toMatchObject(defaults);
  expect(await readGrants(display)).toMatchObject({
    grants: [
      "/daily\\u0020reports",
      "/reports\\u{9}",
      "/reports\\\\u{9}",
      "/reports\\u0020",
      "/reports\\\\u0020",
      ...["west", "east", "january", "february"].map((name) => expect.stringContaining(name)),
      ...choices.map(({ region, month }) =>
        expect.stringMatching(new RegExp(region + ".*" + month)),
      ),
      null,
    ].map((cwd) => ({ cwd })),
  });
});

describe("exec approval signed agent runtime", () => {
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

  it.for([
    {
      method: "approval.resolve",
      extra: "A separate warning",
      complete: true,
      cwd: "/work/a\tb",
      display: "/work/a\\u{9}b",
      cron: true,
    },
    {
      method: "approval.resolve",
      extra: LOGIN_APPROVAL_WARNING,
      complete: true,
      cwd: "/work/a\\u{9}b",
      display: "/work/a\\\\u{9}b",
    },
    {
      method: "approval.resolve",
      extra: LOGIN_APPROVAL_WARNING,
      cwd: "/work/…[truncated]/\\u{2026}[truncated]/…[truncated]",
      display: "/work/\\u{2026}[truncated]/\\\\u{2026}[truncated]/\\u{2026}[truncated]",
      complete: true,
    },
    { method: "approval.resolve", extra: LOGIN_APPROVAL_WARNING, cwd: undefined, complete: false },
    {
      method: "exec.approval.resolve",
      extra: LOGIN_APPROVAL_WARNING,
      cwd: undefined,
      complete: false,
    },
    { method: "exec.approval.resolve", extra: LOGIN_APPROVAL_WARNING, complete: true },
    {
      method: "approval.resolve",
      extra: LOGIN_APPROVAL_WARNING + "\n" + "w".repeat(17_000),
      complete: false,
    },
    { method: "exec.approval.resolve", extra: "w".repeat(300_000), complete: false },
    ...(["approval.resolve", "exec.approval.resolve"] as const).flatMap((method) =>
      (["terminal", undefined] as const).map((inputMode) => ({
        method,
        extra: LOGIN_APPROVAL_WARNING,
        complete: true,
        inputMode,
      })),
    ),
  ] as const)(
    "binds login approvals to the full id and input authority via $method (complete=$complete)",
    async (input, testContext) => {
      const { method, extra, complete } = input;
      const inputMode = "inputMode" in input ? input.inputMode : "closed";
      const cwd = "cwd" in input ? input.cwd : "/work";
      const display = "display" in input ? input.display : cwd;
      const cron = "cron" in input;
      const credential = "ghp_" + "a".repeat(36);
      const prefix = cron ? `echo ${"x".repeat(234)} ` : "echo ";
      const command = prefix + credential + (cron ? "" : " re\u200Bports re\\u{200B}ports");
      const masked = prefix + "ghp_aa…aaaa" + (cron ? "" : " re\\u{200B}ports re\\\\u{200B}ports");
      await withApproval(testContext, async (fixture) => {
        const opts = requestOptions(identity(false));
        if (cron) {
          testContext.onTestFinished(
            registerCronRunExecSource("run-1", {
              agentId: "main",
              jobId: "nightly",
              jobConfigRevision: "r1",
              jobName: "Nightly",
            }),
          );
          opts.context.getRuntimeConfig = () => ({ tools: { exec: { grantExpiryDays: 7 } } });
        }
        Object.assign(opts.params, {
          host: "gateway",
          command,
          cwd,
          loginOperation: "a".repeat(64),
          loginInput: inputMode,
          scope: {
            kind: "standing-grant",
            automation: "Nightly",
            command: `run ${credential}`,
            expiresInDays: 7,
          },
          warningText: extra,
          timeoutMs: 60_000,
        });
        const { pending } = await requestApproval(fixture, opts);
        const record = await pendingRecord(fixture);
        expect(record.request.warningText?.split(LOGIN_APPROVAL_WARNING)).toHaveLength(2);
        if (inputMode === "terminal") {
          expect(record.request.warningText).toContain("writable terminal");
        }
        if (complete) {
          expect(record.request.warningText).toContain(extra);
        } else {
          if (!cwd) {
            expect(record.request.allowedDecisions).toEqual(["deny"]);
          }
          if (cwd) {
            expect(record.request.warningText).toContain("full review");
            expect(record.request.warningText).toContain("full text suppressed");
          }
        }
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
        const lookup = vi.fn();
        const get = expectDefined(
          createExecApprovalHandlers(fixture.manager)["exec.approval.get"],
          "get handler",
        );
        await get({
          req: { type: "req", method: "exec.approval.get", id: "get" },
          params: { id: record.id },
          client,
          respond: lookup,
          context: createContext(),
          isWebchatConnect: () => false,
        });
        const reply = expectDefined(lookup.mock.calls[0], "legacy lookup");
        expect(JSON.stringify(reply[1]).includes("ghp_aaaaaaaa")).toBe(false);
        if (cron) {
          expect(
            JSON.parse(expectDefined(record.request.cronOperationBinding, "cron binding")),
          ).toMatchObject({ command, cwd });
        }
        expect(reply).toMatchObject({
          0: true,
          1: {
            id: record.id,
            loginOperation: record.request.loginOperation,
            scope: expect.objectContaining({
              kind: "standing-grant",
              automation: "Nightly",
              command: masked,
              expiresInDays: 7,
            }),
            commandText: masked,
            cwd: display ?? null,
            warningText: record.request.warningText,
            allowedDecisions: record.request.allowedDecisions,
            expiresAtMs: record.expiresAtMs,
            sessionKey: record.request.sessionKey,
            runId: record.request.runId,
          },
        });
        if (method === "approval.resolve") {
          const read = expectDefined(handlers["approval.get"], "unified lookup");
          for (const includeReviewEvidence of [false, true]) {
            const respond = vi.fn();
            await read({
              req: { type: "req", method: "approval.get", id: "read" },
              params: { id: record.id, includeReviewEvidence },
              client,
              respond,
              context: createContext(),
              isWebchatConnect: () => false,
            });
            const [ok, result] = expectDefined(respond.mock.calls[0], "lookup response");
            expect(ok).toBe(true);
            expect(result.approval.presentation).not.toHaveProperty("cwd");
            expect(result.approval.presentation.scope).toEqual(reply[1].scope);
            expect(result.loginInput).toBe(
              includeReviewEvidence && inputMode === "terminal" ? "terminal" : undefined,
            );
            expect(result.reviewEvidence).toBe(
              includeReviewEvidence && complete ? display : undefined,
            );
          }
        }
        const decide = async (
          decision = "allow-once",
          id = record.id,
          loginGrant?: "startup" | "terminal",
        ) => {
          const params = {
            id,
            decision,
            ...(method === "approval.resolve" ? { kind: "exec" } : {}),
            ...(loginGrant ? { loginGrant } : {}),
          };
          const respond = vi.fn();
          await resolve({
            req: { type: "req", method, id: "resolve", params },
            params,
            client,
            respond,
            context: createContext(),
            isWebchatConnect: () => false,
          });
          return respond.mock.calls[0];
        };
        expect(await decide("allow-once", record.id.slice(0, 8))).toMatchObject({ 0: false });
        expect((await pendingRecord(fixture)).id).toBe(record.id);
        expect(await decide("allow-always")).toMatchObject({ 0: false });
        expect((await pendingRecord(fixture)).id).toBe(record.id);
        const wrongGrant = inputMode === "terminal" ? "startup" : "terminal";
        expect(await decide("allow-once", record.id, wrongGrant)).toMatchObject({ 0: false });
        expect((await pendingRecord(fixture)).id).toBe(record.id);
        if (cwd && inputMode === "closed") {
          if (method === "exec.approval.resolve") {
            const short = record.id.slice(0, 8);
            const other = (id: string) => {
              const second = requestOptions(identity(false));
              Object.assign(second.params, opts.params, { id, command: "echo other" });
              return requestApproval(fixture, second);
            };
            const collision = await other(short);
            expect(await decide("allow-always", record.id, "startup")).toMatchObject({ 0: true });
            expect((await pendingRecord(fixture)).id).toBe(short);
            expect(await decide("allow-once", short.slice(0, 6))).toMatchObject({
              0: false,
            });
            expect((await pendingRecord(fixture)).id).toBe(short);
            const longer = await other(short + "-extra");
            expect(await fixture.manager.expire(short)).toBe(true);
            await collision.pending;
            expect(await decide("allow-once", short)).toMatchObject({ 0: false });
            expect((await pendingRecord(fixture)).id).toBe(short + "-extra");
            expect(await decide("deny", short + "-extra")).toMatchObject({ 0: true });
            await longer.pending;
            expect(await decide("allow-once")).toMatchObject({
              0: false,
              2: { details: { reason: "APPROVAL_ALREADY_RESOLVED" } },
            });
            expect(await decide("allow-always", record.id, "startup")).toMatchObject({ 0: true });
            expect(await decide("allow-once", record.id.slice(0, 16))).toMatchObject({
              0: false,
            });
          } else {
            expect(await decide()).toMatchObject({ 0: true });
          }
        } else {
          expect(await decide()).toMatchObject({ 0: false });
          expect((await pendingRecord(fixture)).id).toBe(record.id);
          const result =
            inputMode === "terminal"
              ? await decide("allow-once", record.id, "terminal")
              : await decide("deny");
          expect(result).toMatchObject({ 0: true });
        }
        await pending;
        if (cron) {
          expect(opts.respond).toHaveBeenCalledWith(
            true,
            expect.objectContaining({ status: "accepted", scope: record.request.scope }),
            undefined,
          );
        }
      });
    },
  );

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

  it("sanitizes display-only cwd and resolvedPath in the stored request", async (testContext) => {
    await withApproval(testContext, async (fixture) => {
      const opts = requestOptions(identity(false));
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
