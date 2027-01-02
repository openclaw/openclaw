import path from "node:path";
import { performance } from "node:perf_hooks";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  createOperationalRunInstanceRef,
  getAdmittedRunDelegatedAuthority,
  prepareAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import {
  bindCronManagementGrant,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import { updateCronJobFromAgentTool } from "../../agents/tools/cron-tool-write.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import {
  applyLegacyCronStoreRepair,
  loadLegacyCronRepairState,
} from "../../commands/doctor/cron/legacy-repair.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  bindCronJobAdmittedRun,
  clearCronJobActive,
  markCronJobActive,
} from "../../cron/active-jobs.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { resolveCronReportDestination } from "../../cron/delivery-preview.js";
import { resolveDeliveryTarget } from "../../cron/isolated-agent/delivery-target.js";
import { cronRunLogEntryToDetail } from "../../cron/run-history-detail.js";
import { CronService } from "../../cron/service.js";
import { createCronStoreHarness, createNoopLogger } from "../../cron/service.test-harness.js";
import { resolveFailureAlert } from "../../cron/service/failure-alerts.js";
import type { CronServiceDeps } from "../../cron/service/state.js";
import { loadCronStore, saveCronStore } from "../../cron/store.js";
import { resolveCronJobGrantDefinitionRevision } from "../../cron/store/job-config-codec.js";
import { cronStoreKey } from "../../cron/store/key.js";
import { readCronRunHistoryCandidates } from "../../cron/store/read-only.js";
import { loadCronRows } from "../../cron/store/row-codec.js";
import type { CronRunRecord } from "../../cron/store/run-history.types.js";
import type { CronDelivery, CronJob, CronStoredJob } from "../../cron/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import {
  areDiagnosticsEnabledForProcess,
  setDiagnosticsEnabledForProcess,
} from "../../infra/diagnostic-events.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { recordAgentDatabaseAdmissions } from "../../state/agent-database-admission.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import {
  createCronCreatorAuthorityRunScope,
  mintCronCreatorAuthorityGrant,
  revokeCronCreatorAuthorityRunScope,
} from "../cron-creator-authority-grant.js";
import { getGatewayProcessInstanceId } from "../process-instance.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createSessionRowProjectionFixture } from "../session-row-projection.test-support.js";
import * as cronCallerScope from "./cron-caller-scope.js";
import { registerCronCreatorSessionTests } from "./cron-creator-session.test-support.js";
import { registerCronRunWaitTests } from "./cron-run-wait.test-support.js";
import { loadGatewaySessionEntry } from "./cron-session-reader.test-support.js";
import {
  createCronTestContext,
  callerClientWithCronCreatorAuthority,
  expectCronSuccess,
  expectCronReply,
  expectResponseError,
  requireCronAddPayload,
  requireRecord,
  agentTurnCronParams,
  createCronTestInvoker,
  createCronCallerClient as callerClient,
  createCronJob,
  cronAccountPolicy,
  setCronValidationTestRegistry,
  pluginEntries,
  telegramConfig,
  telegramSlackConfig,
  telegramDisabledAccountConfig,
  msteamsConfig,
  slackSynologyConfig,
  slackConfig,
} from "./cron.validation.test-support.js";
import type { GatewayClient } from "./types.js";

const cronLogger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "cron-gateway-validation-" });

const getRuntimeConfig = vi.hoisted(() =>
  vi.fn<() => OpenClawConfig>(() => ({}) as OpenClawConfig),
);
const cronRunRecordsOverride = vi.hoisted(() =>
  vi.fn<
    (
      ...args: Parameters<
        typeof import("../../cron/store/read-only.js").readCronRunHistoryCandidates
      >
    ) => Promise<CronRunRecord[]> | undefined
  >(),
);
const cronRunDetailsOverride = vi.hoisted(() =>
  vi.fn<() => Promise<CronRunRecord[]> | undefined>(),
);
const resolveCronDeliveryPreview = vi.hoisted(() =>
  vi.fn(async () => ({ label: "not requested", detail: "not requested" })),
);
const resolveCronDeliveryPreviews = vi.hoisted(() =>
  vi.fn(async ({ jobs }: { jobs: Array<{ id: string }> }) =>
    Object.fromEntries(
      jobs.map((job) => [job.id, { label: "not requested", detail: "not requested" }]),
    ),
  ),
);

vi.mock("../../cron/store/read-only.js", async () => {
  const actual = await vi.importActual<typeof import("../../cron/store/read-only.js")>(
    "../../cron/store/read-only.js",
  );
  return {
    ...actual,
    readCronRunHistoryCandidates: async (
      ...args: Parameters<typeof actual.readCronRunHistoryCandidates>
    ) => {
      const records = cronRunRecordsOverride(...args);
      return records ? { records: await records } : actual.readCronRunHistoryCandidates(...args);
    },
    readCronRunHistoryRecords: async (
      ...args: Parameters<typeof actual.readCronRunHistoryRecords>
    ) => {
      const records = cronRunDetailsOverride() ?? cronRunRecordsOverride(args[0]);
      return records
        ? (await records).filter((record) => args[1].includes(record.id))
        : actual.readCronRunHistoryRecords(...args);
    },
  };
});

vi.mock("../../config/config.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../config/config.js")>("../../config/config.js");
  return {
    ...actual,
    getRuntimeConfig,
  };
});

// mock-isolation: Validation fixtures do not read live session delivery metadata.
vi.mock("../../cron/delivery-preview.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cron/delivery-preview.js")>()),
  resolveCronDeliveryFailurePreview: async () => undefined,
  resolveCronDeliveryPreview,
  resolveCronDeliveryPreviews,
}));

import { cronHandlers } from "./cron.js";
import { expectRpcError } from "./rpc-response.test-support.js";

function createCronContext(currentJobs?: CronJob | CronJob[]) {
  return createCronTestContext(currentJobs, getRuntimeConfig);
}

function bindCreatorSession(
  context: ReturnType<typeof createCronContext>,
  key: string,
  sessionId: string,
) {
  const projection = createSessionRowProjectionFixture({
    cfg: getRuntimeConfig(),
    store: { [key]: { sessionId, updatedAt: 1 } },
  });
  bindSessionRowProjection(context, () => projection);
}

const invokeCron = createCronTestInvoker(cronHandlers, getRuntimeConfig);

async function invokeCronAdd(
  params: Record<string, unknown>,
  options?: { client?: GatewayClient },
) {
  return await invokeCron("cron.add", params, options);
}

async function invokeCronUpdate(
  params: Record<string, unknown>,
  currentJob?: CronJob,
  options?: { client?: GatewayClient },
) {
  return await invokeCron("cron.update", params, { currentJob, ...options });
}

async function invokeWake(params: Record<string, unknown>, client?: GatewayClient) {
  return await invokeCron("wake", params, { client });
}

function setRuntimeConfig(config: OpenClawConfig): void {
  getRuntimeConfig.mockReturnValue(config);
}

function expectInvalidCronPatternError(respond: ReturnType<typeof vi.fn>): void {
  expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: "CronPattern" });
}

describe("cron method validation", () => {
  it("persists canonical delivery for published cron.add and cron.update request aliases", async () => {
    const { storePath } = await makeStorePath();
    getRuntimeConfig.mockReturnValue(telegramConfig());
    const scheduler = createTestGatewayScheduler();
    const cron = new CronService({
      scheduler,
      storePath,
      cronEnabled: false,
      defaultAgentId: "main",
      log: cronLogger,
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob: vi.fn(),
    });
    const context = createDirectChatContext({ cron, cronStorePath: storePath, getRuntimeConfig });
    const readRow = () =>
      expectDefined(
        loadCronRows(openOpenClawStateDatabase().db, cronStoreKey(storePath))[0],
        "persisted cron request",
      );
    const createDelivery = Object.freeze({
      mode: "deliver",
      channel: "telegram",
      to: "telegram:123",
      threadId: 123,
      accountId: "bot:12345",
    });
    const params = agentTurnCronParams({ enabled: false, delivery: createDelivery });
    const respond = vi.fn();
    try {
      await expectDefined(
        cronHandlers["cron.add"],
        "cron.add handler",
      )({
        req: { type: "req", id: "delivery-alias-add", method: "cron.add", params },
        params,
        respond,
        context,
        client: null,
        isWebchatConnect: () => false,
      });
      expectCronReply(
        respond,
        expect.objectContaining({
          delivery: {
            mode: "announce",
            channel: "telegram",
            to: "telegram:123",
            threadId: 123,
            accountId: "bot:12345",
          },
        }),
        "last",
      );
      const created = readRow();
      expect(JSON.parse(created.job_json).delivery).toEqual({
        mode: "announce",
        channel: "telegram",
        to: "telegram:123",
        threadId: 123,
        accountId: "bot:12345",
      });
      expect(createDelivery.mode).toBe("deliver");
      await cron.update(created.job_id, { delivery: { mode: "none" } });
      expect(JSON.parse(readRow().job_json).delivery.mode).toBe("none");
      const updateDelivery = Object.freeze({
        mode: " DeLiVeR ",
        to: "telegram:456",
        threadId: "456",
      });
      const updateParams = { id: created.job_id, patch: { delivery: updateDelivery } };
      await expectDefined(
        cronHandlers["cron.update"],
        "cron.update handler",
      )({
        req: {
          type: "req",
          id: "delivery-alias-update",
          method: "cron.update",
          params: updateParams,
        },
        params: updateParams,
        respond,
        context,
        client: null,
        isWebchatConnect: () => false,
      });
      expectCronReply(
        respond,
        expect.objectContaining({
          id: created.job_id,
          delivery: {
            mode: "announce",
            channel: "telegram",
            to: "telegram:456",
            threadId: "456",
            accountId: "bot:12345",
          },
        }),
        "last",
      );
      expect(JSON.parse(readRow().job_json).delivery).toEqual({
        mode: "announce",
        channel: "telegram",
        to: "telegram:456",
        threadId: "456",
        accountId: "bot:12345",
      });
      expect(updateDelivery.mode).toBe(" DeLiVeR ");
    } finally {
      cron.stop();
      await scheduler.stop();
    }
  });

  it.each([
    ["cron.list", false, "channel-owner", true],
    ["cron.get", false, "channel-owner", true],
    ["cron.update", false, "channel-owner", false],
    ["cron.run", false, "channel-owner", true],
    ["cron.remove", true, "operator", true],
  ] as const)(
    "%s manages a foreign automation (close after commit: %s, source: %s, trusted: %s)",
    async (method, closeAfterCommit, source, trusted) => {
      const client = callerClient("main");
      const identity = client.internal!.agentRuntimeIdentity!;
      const authority = claimAgentRunDelegatedAuthority(identity.operationalRunInstance);
      identity.delegatedAuthority = { kind: "local", ...authority };
      setRuntimeConfig({ commands: { ownerAllowFrom: ["discord:owner-1"] } });
      const scope = createCronCreatorAuthorityRunScope(
        identity.operationalRunInstance.runId,
        source === "channel-owner" ? { kind: "external", channel: "discord" } : { kind: "local" },
        { source },
      );
      const job = createCronJob({
        agentId: "telegram-agent",
        owner: {
          agentId: "telegram-agent",
          sessionKey: "agent:telegram-agent:telegram:dm:42",
          accountId: "telegram",
        },
        scheduledToolPolicy: cronAccountPolicy("agent:telegram-agent:telegram:dm:42", "telegram"),
      });
      if (trusted) {
        job.scheduledToolPolicy = { version: 1, mode: "trusted" };
      }
      const context = createCronContext(job);
      if (method === "cron.update" && !trusted) {
        job.payload = { kind: "agentTurn", message: "operator-created task without a cap" };
        delete job.scheduledToolPolicy;
      }
      if (closeAfterCommit) {
        context.cron.remove.mockImplementationOnce(async (_id, options) => {
          options?.commitGuard?.();
          revokeCronCreatorAuthorityRunScope(scope);
          return { ok: true, removed: true };
        });
      }
      try {
        const { respond } = await runWithCronCreatorAuthorityCapability(scope, () =>
          withGatewayToolCallerIdentity({ ...identity, approvalAuthority: authority }, async () => {
            identity.cronManagementGrant = bindCronManagementGrant(scope.runId)!.mint(method);
            return await invokeCron(
              method,
              {
                ...(method === "cron.list" ? { compact: true } : { id: job.id }),
                ...(method === "cron.update"
                  ? { patch: { payload: { kind: "agentTurn", message: "updated by admin" } } }
                  : {}),
              },
              { client, context },
            );
          }),
        );
        expect(respond).toHaveBeenCalledWith(true, expect.anything(), undefined);
        if (method === "cron.list") {
          expect(respond.mock.calls[0]?.[1]).toMatchObject({ jobs: [{ id: job.id }], total: 1 });
        }
      } finally {
        revokeCronCreatorAuthorityRunScope(scope);
        releaseAgentRunDelegatedAuthority(authority);
      }
    },
  );
  beforeEach(() => {
    getRuntimeConfig.mockReset().mockReturnValue({} as OpenClawConfig);
    cronRunRecordsOverride.mockReset();
    cronRunDetailsOverride.mockReset();
    resolveCronDeliveryPreview
      .mockReset()
      .mockResolvedValue({ label: "not requested", detail: "not requested" });
    resolveCronDeliveryPreviews
      .mockReset()
      .mockImplementation(async ({ jobs }: { jobs: Array<{ id: string }> }) =>
        Object.fromEntries(
          jobs.map((job) => [job.id, { label: "not requested", detail: "not requested" }]),
        ),
      );
    loadGatewaySessionEntry
      .mockReset()
      .mockImplementation((sessionKey: string) => ({ canonicalKey: sessionKey, entry: undefined }));
    setCronValidationTestRegistry();
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
  });

  it.each(["add-current", "update", "wake"] as const)(
    "returns database admission refusal before cron %s prepares or mutates the target",
    async (operation) => {
      const refusal = {
        agentId: "cleaner",
        paths: ["/synthetic/cleaner/openclaw-agent.sqlite"],
        embeddedOwnerId: "main",
        code: "agent-database-ownership-mismatch" as const,
        reason: "Refused agent cleaner: its database belongs to main.",
        repairHint: "Inspect the divergent copy and restart after repair.",
      };
      recordAgentDatabaseAdmissions([refusal]);
      try {
        const { context, respond } =
          operation === "wake"
            ? await invokeWake({ mode: "now", text: "hello", agentId: "cleaner" })
            : operation === "update"
              ? await invokeCronUpdate(
                  { id: "cron-1", patch: { agentId: "cleaner" } },
                  createCronJob(),
                )
              : await invokeCronAdd(
                  agentTurnCronParams({
                    agentId: "cleaner",
                    ...(operation === "add-current"
                      ? { sessionTarget: "current", sessionKey: "agent:cleaner:main" }
                      : {}),
                  }),
                );
        expectRpcError(respond, {
          code: "UNAVAILABLE",
          message: `${refusal.reason}\n${refusal.repairHint}`,
          details: refusal,
        });
        expect(resolveCronDeliveryPreview).not.toHaveBeenCalled();
        expect(context.cron.add).not.toHaveBeenCalled();
        expect(context.cron.update).not.toHaveBeenCalled();
        expect(context.cron.wake).not.toHaveBeenCalled();
        expect(loadGatewaySessionEntry).not.toHaveBeenCalled();
      } finally {
        recordAgentDatabaseAdmissions([]);
      }
    },
  );

  it.each(["cron.add", "cron.update", "wake"] as const)(
    "refuses pending %s before the client deadline without retaining a write",
    async (method) => {
      vi.useFakeTimers();
      const preparation = createDeferred();
      const refusal = {
        agentId: "cleaner",
        paths: ["/synthetic/cleaner/openclaw-agent.sqlite"],
        code: "agent-database-inspection-pending" as const,
        reason: "Agent cleaner is still preparing.",
        repairHint: "Retry after preparation finishes.",
      };
      recordAgentDatabaseAdmissions([refusal]);
      const context = Object.assign(createCronContext(createCronJob()), {
        agentDatabaseStartup: { waitForAgentPreparation: () => preparation.promise },
      });
      const respond = vi.fn();
      const params =
        method === "wake"
          ? { mode: "now", text: "hello", agentId: "cleaner" }
          : method === "cron.update"
            ? { id: "cron-1", patch: { agentId: "cleaner" } }
            : agentTurnCronParams({ agentId: "cleaner" });
      const request = invokeCron(method, params, { context, respond });
      try {
        await vi.advanceTimersByTimeAsync(30_000);
        expectRpcError(respond, { code: "UNAVAILABLE", retryable: true, details: refusal });
        recordAgentDatabaseAdmissions([]);
        preparation.resolve();
        await request;
        expect(context.cron.add).not.toHaveBeenCalled();
        expect(context.cron.update).not.toHaveBeenCalled();
        expect(context.cron.wake).not.toHaveBeenCalled();
      } finally {
        recordAgentDatabaseAdmissions([]);
        preparation.resolve();
        await request;
        vi.useRealTimers();
      }
    },
  );

  describe.each(["get", "update", "remove", "run", "runs"] as const)(
    "cron.%s caller scope",
    (method) => {
      it.each(["foreign agent", "operator command"] as const)(
        "hides a %s job without dispatch or disclosure",
        async (hiddenBy) => {
          const foreign = hiddenBy === "foreign agent";
          const jobId = method === "get" ? "cron-42" : "cron-1";
          const context = createCronContext(
            createCronJob({
              id: jobId,
              agentId: foreign && method !== "get" ? "worker" : "ops",
              ...(!foreign
                ? {
                    enabled: method !== "run",
                    payload: {
                      kind: "command",
                      argv: ["deploy"],
                      env: { MARKER_ENV: "fixture-marker" },
                    },
                  }
                : {}),
            }),
          );
          const params = {
            ...(foreign && (method === "get" || method === "remove" || method === "run")
              ? { jobId }
              : { id: jobId }),
            ...(method === "update" ? { patch: { enabled: false } } : {}),
            ...(method === "run" && !foreign ? { mode: "force" } : {}),
          };
          const { respond } = await invokeCron(`cron.${method}`, params, {
            context,
            client: callerClient(foreign && method === "get" ? "worker" : "ops"),
          });

          expect(context.cron.update).not.toHaveBeenCalled();
          expect(context.cron.remove).not.toHaveBeenCalled();
          expect(context.cron.enqueueRun).not.toHaveBeenCalled();
          if (method === "runs") {
            expect(context.cron.readJob).toHaveBeenCalledExactlyOnceWith(jobId);
            expect(context.cron.list).not.toHaveBeenCalled();
          }
          expectResponseError(respond, {
            code: "INVALID_REQUEST",
            messageIncludes:
              method === "get" ? `cron job not found: ${jobId}` : `Automation not found: ${jobId}`,
            ...(method === "get" && foreign
              ? { details: { code: "CRON_JOB_NOT_FOUND", jobId } }
              : {}),
          });
          expect(JSON.stringify(respond.mock.calls)).not.toContain("fixture-marker");
        },
      );
    },
  );

  it.each([
    {
      name: "foreign session target",
      fields: { sessionTarget: "session:agent:worker:telegram:direct:alice" },
    },
    { name: "operator-only watcher", fields: { schedule: { kind: "on-exit", command: "deploy" } } },
  ] satisfies Array<{ name: string; fields: Partial<CronJob> }>)(
    "hides a same-agent job with a $name",
    async ({ fields }) => {
      const { respond } = await invokeCron(
        "cron.get",
        { id: "cron-42" },
        {
          currentJob: createCronJob({ id: "cron-42", agentId: "ops", ...fields }),
          client: callerClient("ops"),
        },
      );
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes: "cron job not found: cron-42",
      });
      expect(JSON.stringify(respond.mock.calls)).not.toContain("deploy");
    },
  );

  it.each([false, true])(
    "limits direct viewers to the requested chat relationship (compact: %s)",
    async (compact) => {
      const sessionKey = "agent:main:travel";
      const sourceConversation = { sessionKey, sessionId: "current" };
      const jobs = [
        { ...createCronJob({ id: "owned", enabled: false }), sourceConversation },
        {
          ...createCronJob({ id: "replaced", sessionKey }),
          sourceConversation: { sessionKey, sessionId: "old" },
        },
        createCronJob({ id: "delivery", sessionKey }),
      ];
      const context = createCronContext(jobs);
      bindCreatorSession(context, sessionKey, "current");
      const { respond } = await invokeCron(
        "cron.list",
        {
          sessionKey,
          sessionId: "current",
          compact,
          includeDisabled: true,
          includeDeliveryPreviews: false,
        },
        { context, client: { connect: gatewayConnect(["operator.admin"]) } },
      );
      const page = requireRecord(respond.mock.calls[0]?.[1], "scoped list");
      expect(page.jobs).toMatchObject([
        { id: "owned", sessionRelation: "source", enabled: false },
        { id: "replaced", sessionRelation: "unresolved" },
        { id: "delivery", sessionRelation: "target" },
      ]);
      expect(JSON.stringify(page)).not.toContain("sourceConversation");
    },
  );

  describe("cron.list request diagnostics", () => {
    let clock = 0;
    let previousDiagnostics: boolean;
    beforeEach(() => {
      previousDiagnostics = areDiagnosticsEnabledForProcess();
      setDiagnosticsEnabledForProcess(true);
      clock = 0;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
    });
    afterEach(() => {
      setDiagnosticsEnabledForProcess(previousDiagnostics);
      vi.restoreAllMocks();
    });

    it.each([false, true])(
      "attributes scoped inventory work without leaking hidden job data (failure: %s)",
      async (fails) => {
        const jobs = Array.from({ length: 201 }, (_, index) =>
          createCronJob({ id: `private-job-${index}`, agentId: index === 200 ? "ops" : "other" }),
        );
        const context = createCronContext(jobs);
        const listPage = context.cron.listPage.getMockImplementation()!;
        context.cron.listPage.mockImplementation(async (...args) => {
          clock += 1100;
          return await listPage(...args);
        });
        const matches = cronCallerScope.cronJobMatchesCallerScope;
        const failure = new Error("scope failure");
        vi.spyOn(cronCallerScope, "cronJobMatchesCallerScope").mockImplementation((params) => {
          clock += 1;
          if (fails && params.job.id === "private-job-200") {
            throw failure;
          }
          return matches(params);
        });
        const respond = vi.fn();
        const invocation = invokeCron(
          "cron.list",
          { compact: true, limit: 1 },
          { context, client: callerClient("ops"), respond },
        );
        if (fails) {
          await expect(invocation).rejects.toBe(failure);
          expect(respond).not.toHaveBeenCalled();
        } else {
          await invocation;
          expectCronReply(
            respond,
            expect.objectContaining({
              jobs: [expect.objectContaining({ id: "private-job-200" })],
              total: 1,
              hasMore: false,
            }),
            "once",
          );
        }
        expect(context.logGateway.warn).toHaveBeenCalledExactlyOnceWith("cron: slow list request", {
          operation: "cron.list",
          elapsedMs: fails ? 1301 : 1302,
          phaseDurationsMs: fails
            ? { setup: 0, listing: 1301 }
            : { setup: 0, listing: 1301, projection: 1, response: 0, handlerExit: 0 },
          sourcePageMs: 1301,
          sourcePageCount: 1,
          scopeAttemptCount: 1,
          handlerOutcome: fails ? "threw" : "returned",
          responseOutcome: fails ? "none" : "ok",
          compact: true,
          previewsRequested: false,
          scopeApplied: true,
          ...(!fails ? { returnedCount: 1 } : {}),
          scopeProcessingMs: 0,
        });
      },
    );

    it("preserves a response error when the diagnostic sink throws", async () => {
      const context = createCronContext(createCronJob());
      const failure = new Error("original failure");
      const listPage = context.cron.listPage.getMockImplementation()!;
      context.cron.listPage.mockImplementation(async (opts) => {
        clock = 1100;
        return await listPage(opts);
      });
      const respond = vi.fn(() => {
        throw failure;
      });
      context.logGateway.warn.mockImplementation(() => {
        throw new Error("diagnostic failure");
      });
      await expect(invokeCron("cron.list", { compact: true }, { context, respond })).rejects.toBe(
        failure,
      );
      expect(respond).toHaveBeenCalledOnce();
      expect(context.logGateway.warn).toHaveBeenCalledExactlyOnceWith(
        "cron: slow list request",
        expect.objectContaining({ handlerOutcome: "threw", responseOutcome: "threw" }),
      );
    });
  });

  it.each([
    {
      kind: "stream",
      command: ["fixture-watcher-command"],
      cwd: "/fixture/private-watcher",
      mode: "match",
      match: "fixture-private-match",
    },
  ] satisfies CronJob["schedule"][])(
    "keeps $kind watcher details out of operator compact lists",
    async (schedule) => {
      const context = createCronContext(
        createCronJob({
          schedule,
          payload: { kind: "agentTurn", message: "fixture-private-payload" },
          delivery: { mode: "webhook", to: "https://fixture-private-delivery.invalid" },
        }),
      );
      const { respond } = await invokeCron("cron.list", { compact: true }, { context });
      const payload = requireRecord(respond.mock.calls[0]?.[1], "compact cron.list payload");
      const [job] = payload.jobs as Array<Record<string, unknown>>;
      expect(job).toMatchObject({ id: "cron-1", scheduleKind: schedule.kind });
      for (const field of ["schedule", "command", "cwd", "payload", "delivery"]) {
        expect(job).not.toHaveProperty(field);
      }
      expect(payload).not.toHaveProperty("deliveryPreviews");
      for (const value of [
        "fixture-watcher-command",
        "/fixture/private-watcher",
        "fixture-private-match",
        "fixture-private-payload",
        "fixture-private-delivery.invalid",
      ]) {
        expect(JSON.stringify(payload)).not.toContain(value);
      }
    },
  );

  it.each(["management", "caller"] as const)(
    "rejects an unrepresentable cron.list agentId before listing main jobs (%s)",
    async (scope) => {
      const context = createCronContext(createCronJob({ agentId: "main" }));
      const { respond } = await invokeCron(
        "cron.list",
        { agentId: "客服", compact: true },
        { context, ...(scope === "caller" ? { client: callerClient("main") } : {}) },
      );
      expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: "agentId" });
      expect(context.cron.listPage).not.toHaveBeenCalled();
    },
  );

  it("rejects an unrepresentable sessionAgentId for a global session", async () => {
    const context = createCronContext(
      createCronJob({ agentId: "main", sessionTarget: "session:global" }),
    );
    const { respond } = await invokeCron(
      "cron.list",
      { sessionKey: "global", sessionAgentId: "客服", compact: true },
      { context },
    );
    expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: "sessionAgentId" });
    expect(context.cron.listPage).not.toHaveBeenCalled();
  });

  it("keeps an agent-qualified session authoritative over a redundant sessionAgentId", async () => {
    const sessionKey = "agent:ops:daily";
    const context = createCronContext(createCronJob({ agentId: "ops", sessionKey }));
    const { respond } = await invokeCron(
      "cron.list",
      { sessionKey, sessionAgentId: "客服", compact: true },
      { context },
    );
    expectCronReply(
      respond,
      expect.objectContaining({ jobs: [expect.objectContaining({ id: "cron-1" })] }),
    );
  });

  it("filters archived job effects before paging, including paused temporary creators", async () => {
    const sessionKey = "agent:main:travel";
    const sourceConversation = { sessionKey, sessionId: "current" };
    const check = {
      ...createCronJob({ id: "check", enabled: false, sessionKey }),
      lifetime: "temporary" as const,
      sourceConversation,
    };
    const jobs: CronStoredJob[] = [
      { ...check, id: "old", sourceConversation: { ...sourceConversation, sessionId: "old" } },
      {
        ...check,
        id: "stale",
        sourceConversation: { ...sourceConversation, lifecycleRevision: "previous" },
      },
      { ...check, id: "paused", lifetime: "lasting" },
      { ...check, id: "retired", state: { retiredAtMs: 1 } },
      check,
    ];
    const context = createCronContext(jobs);
    bindCreatorSession(context, sessionKey, "current");
    const { respond } = await invokeCron(
      "cron.list",
      {
        sessionKey,
        sessionId: "current",
        archiveEffects: true,
        includeDisabled: true,
        compact: true,
        limit: 1,
      },
      { context },
    );
    const page = requireRecord(respond.mock.calls[0]?.[1], "archive effects");
    expect(page).toMatchObject({
      total: 1,
      jobs: [{ id: "check", sessionRelation: "source", retirementRetentionMs: 2592000000 }],
    });
  });

  it("rejects caller-scoped cron.list for a foreign explicit agentId", async () => {
    const context = createCronContext(createCronJob({ agentId: "ops" }));

    const { respond } = await invokeCron(
      "cron.list",
      { agentId: "worker" },
      { context, client: callerClient("ops") },
    );

    expect(context.cron.listPage).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "agentId outside caller scope",
    });
  });

  it("filters caller-scoped cron.list jobs with foreign session targets before pagination", async () => {
    const foreignSessionJob = createCronJob({
      id: "cron-foreign",
      agentId: "ops",
      sessionTarget: "session:agent:worker:telegram:direct:alice",
    });
    const firstSafeJob = createCronJob({
      id: "cron-safe-1",
      agentId: "ops",
      sessionTarget: "session:agent:ops:telegram:direct:bob",
    });
    const secondSafeJob = createCronJob({
      id: "cron-safe-2",
      agentId: "ops",
    });
    const context = createCronContext([foreignSessionJob, firstSafeJob, secondSafeJob]);

    const { respond } = await invokeCron(
      "cron.list",
      { compact: true, limit: 1 },
      { context, client: callerClient("ops") },
    );

    expect(context.cron.listPage).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: undefined }),
      expect.any(Function),
    );
    expectCronReply(
      respond,
      expect.objectContaining({
        total: 2,
        offset: 0,
        limit: 1,
        hasMore: true,
        nextOffset: 1,
        jobs: [expect.objectContaining({ id: "cron-safe-1" })],
      }),
    );
  });

  const reservedSessionKey = "agent:main:harness:codex:supervision:native-thread";

  it("rejects cron.add for current target resolved from a reserved caller session", async () => {
    const { context, respond } = await invokeCronAdd(
      agentTurnCronParams({ sessionTarget: "current", sessionKey: reservedSessionKey }),
    );
    expect(context.cron.add).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "reserved for agent harness-owned sessions",
    });
  });

  it("allows cron.update to target a pre-existing unlocked harness-prefixed session", async () => {
    const sessionKey = "agent:main:harness:legacy-notes";
    loadGatewaySessionEntry.mockReturnValue({
      canonicalKey: sessionKey,
      entry: { agentHarnessId: "codex", sessionId: "legacy-session" },
    });
    const result = await invokeCronUpdate(
      { id: "cron-1", patch: { sessionTarget: `session:${sessionKey}` } },
      createCronJob({ agentId: "main" }),
    );
    expect(result.context.cron.update).toHaveBeenCalled();
    expectCronSuccess(result.respond);
  });

  function mockLockedSession(canonicalKey: string) {
    loadGatewaySessionEntry.mockReturnValue({
      canonicalKey,
      entry: { agentHarnessId: "codex", modelSelectionLocked: true, sessionId: "native-session" },
    });
  }

  it("rejects cron.add targeting an existing locked harness session", async () => {
    mockLockedSession(reservedSessionKey);
    const { context, respond } = await invokeCronAdd(
      agentTurnCronParams({ sessionTarget: `session:${reservedSessionKey}` }),
    );
    expect(context.cron.add).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "reserved for agent harness-owned sessions",
    });
  });

  it.each([
    {
      name: "rejects cron.update targeting an existing locked ordinary session",
      canonicalKey: "agent:main:project-native-session",
      current: {},
      patch: { sessionTarget: "session:agent:main:project-native-session" },
    },
    {
      name: "revalidates an unchanged session target when cron.update changes its agent",
      canonicalKey: "agent:worker:project-native-session",
      current: { sessionTarget: "session:project-native-session" },
      patch: { agentId: "worker" },
    },
  ] as const)("$name", async ({ canonicalKey, current, patch }) => {
    mockLockedSession(canonicalKey);
    const { context, respond } = await invokeCronUpdate(
      { id: "cron-1", patch },
      createCronJob({ agentId: "main", ...current }),
    );
    expect(context.cron.update).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "identity is locked and cannot be replaced or shared",
    });
  });

  it("keeps a harness-origin key as routing context for a main-session job", async () => {
    const { context, respond } = await invokeCronAdd({
      name: "main reminder",
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "main",
      sessionKey: reservedSessionKey,
      wakeMode: "now",
      payload: { kind: "systemEvent", text: "remind me" },
    });

    expect(context.cron.add).toHaveBeenCalled();
    expectCronSuccess(respond);
  });

  it("rejects wake requests targeting reserved harness sessions", async () => {
    const { context, respond } = await invokeWake({
      mode: "now",
      text: "ping",
      sessionKey: reservedSessionKey,
    });

    expect(context.cron.wake).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "reserved for agent harness-owned sessions",
    });
  });

  it.each([
    {
      sessionKey: "agent:main:harness:legacy-notes",
      entry: { agentHarnessId: "codex", sessionId: "legacy-session" },
    },
  ])("allows wake for existing harness session $sessionKey", async ({ sessionKey, entry }) => {
    loadGatewaySessionEntry.mockReturnValueOnce({ canonicalKey: sessionKey, entry });
    const { context, respond } = await invokeWake({ mode: "now", text: "ping", sessionKey });
    expect(context.cron.wake).toHaveBeenCalledWith({
      commitGuard: expect.any(Function),
      agentId: "main",
      mode: "now",
      text: "ping",
      sessionKey,
    });
    expect(respond).toHaveBeenCalledWith(true, { ok: true }, undefined);
  });

  it("stamps declaration ownership from the trusted caller and scopes key lookup", async () => {
    const { context, respond } = await invokeCronAdd(
      agentTurnCronParams({
        declarationKey: "daily-report",
        owner: { agentId: "spoofed", sessionKey: "agent:spoofed:main" },
      }),
      { client: callerClient("ops", "work") },
    );

    const payload = requireCronAddPayload(context);
    expect(payload.agentId).toBe("ops");
    expect(payload).not.toHaveProperty("callerScope");
    expect(payload.owner).toEqual({
      agentId: "ops",
      sessionKey: "agent:ops:main",
      accountId: "work",
    });
    const options = requireRecord(context.cron.add.mock.calls[0]?.[1], "cron.add options");
    expect(options.scheduledToolPolicy).toEqual({
      version: 1,
      mode: "account",
      ownerSessionKey: "agent:ops:main",
      ownerAccountId: "work",
    });
    const matchesExisting = options.matchesExisting as ((job: CronJob) => boolean) | undefined;
    expect(matchesExisting?.(createCronJob({ agentId: "ops" }))).toBe(true);
    expect(matchesExisting?.(createCronJob({ agentId: "worker" }))).toBe(false);
    expect(matchesExisting?.(createCronJob({ agentId: "worker", owner: { agentId: "ops" } }))).toBe(
      true,
    );
    expect(
      matchesExisting?.(
        createCronJob({
          agentId: "worker",
          owner: { agentId: "ops", accountId: "personal" },
        }),
      ),
    ).toBe(false);
    expect(matchesExisting?.(createCronJob({ agentId: "ops", owner: { agentId: "worker" } }))).toBe(
      false,
    );
    expectCronSuccess(respond);
  });

  registerCronCreatorSessionTests({
    invokeCron,
    loadGatewaySessionEntry,
    resolveCronDeliveryPreview,
  });

  it.each(["add", "update"] as const)(
    "captures creator authority once at cron.%s commit and rejects replay",
    async (method) => {
      const runtimeAuthority = {
        version: 1 as const,
        runtimeId: "codex",
        namespace: "codex.apps",
        payload: { apps: [{ id: "calendar" }] },
      };
      const scope = createCronCreatorAuthorityRunScope(`run-${method}`);
      const grant = mintCronCreatorAuthorityGrant(scope, undefined, runtimeAuthority);
      const currentJob = createCronJob({
        agentId: "ops",
        owner: { agentId: "ops", sessionKey: "agent:ops:main", accountId: "default" },
        scheduledToolPolicy: cronAccountPolicy("agent:ops:main", "default"),
      });
      const context = createCronContext(method === "update" ? currentJob : undefined);
      context.validateAgentRuntimeApprovalAuthority = () => true;
      const client = callerClientWithCronCreatorAuthority(grant);
      const params =
        method === "add"
          ? agentTurnCronParams()
          : {
              jobId: currentJob.id,
              patch: { payload: { kind: "agentTurn", message: "updated", toolsAllow: ["read"] } },
            };
      const committed = method === "add" ? context.committedAdds : context.committedUpdates;
      try {
        const first = await invokeCron(`cron.${method}`, params, { context, client });
        expectCronSuccess(first.respond);
        expect(committed).toHaveLength(1);
        expect(context.committedRuntimeAuthorityCaptures).toEqual([true]);
        expect(context.committedRuntimeAuthorities).toEqual([runtimeAuthority]);
        const replay = await invokeCron(`cron.${method}`, params, { context, client });
        expectResponseError(replay.respond, {
          code: "INVALID_REQUEST",
          messageIncludes: "This run's MCP cron access has ended",
        });
        expect(committed).toHaveLength(1);
      } finally {
        revokeCronCreatorAuthorityRunScope(scope);
      }
    },
  );

  it("rejects a mismatched cron.add runId without consuming the exact grant", async () => {
    const scope = createCronCreatorAuthorityRunScope("run-add");
    const grant = mintCronCreatorAuthorityGrant(scope);
    const context = createCronContext();

    const mismatch = await invokeCron("cron.add", agentTurnCronParams(), {
      context,
      client: callerClientWithCronCreatorAuthority({ ...grant, runId: "run-other" }),
    });
    expectResponseError(mismatch.respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "This run's MCP cron access has ended",
    });
    expect(context.committedAdds).toHaveLength(0);

    const exact = await invokeCron("cron.add", agentTurnCronParams(), {
      context,
      client: callerClientWithCronCreatorAuthority(grant),
    });
    expectCronSuccess(exact.respond);
    expect(context.committedAdds).toHaveLength(1);
    revokeCronCreatorAuthorityRunScope(scope);
  });

  it.each(["add", "update"] as const)(
    "keeps cron.%s mutation at zero after its creator grant is revoked",
    async (method) => {
      const scope = createCronCreatorAuthorityRunScope(`run-${method}-revoked`);
      const grant = mintCronCreatorAuthorityGrant(scope);
      revokeCronCreatorAuthorityRunScope(scope);
      const context = createCronContext(
        method === "add"
          ? undefined
          : createCronJob({
              agentId: "ops",
              owner: { agentId: "ops", sessionKey: "agent:ops:main", accountId: "default" },
              scheduledToolPolicy: cronAccountPolicy("agent:ops:main", "default"),
            }),
      );
      const params =
        method === "add"
          ? agentTurnCronParams()
          : {
              jobId: "cron-1",
              patch: { payload: { kind: "agentTurn", message: "updated", toolsAllow: ["read"] } },
            };
      const { respond } = await invokeCron(`cron.${method}`, params, {
        context,
        client: callerClientWithCronCreatorAuthority(grant),
      });
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes: "This run's MCP cron access has ended",
      });
      expect(context.committedAdds).toHaveLength(0);
      expect(context.committedUpdates).toHaveLength(0);
    },
  );

  it.each([
    ["cron.add", agentTurnCronParams(), "add"],
    ["cron.update", { id: "cron-1", patch: { description: "changed" } }, "updateWithPrecondition"],
    ["cron.scratch.set", { id: "cron-1", content: "notes" }, "writeScratch"],
    ["cron.remove", { id: "cron-1" }, "remove"],
    ["cron.run", { id: "cron-1", mode: "force" }, "enqueueRun"],
  ] as const)(
    "carries the original caller fence to the %s commit owner",
    async (method, params, owner) => {
      const context = createCronContext(createCronJob({ agentId: "ops" }));
      const client = callerClient("ops");
      client.internal!.agentRuntimeIdentity!.cronToolsAllowCapture = "final-executable-surface";
      client.internal!.agentRuntimeIdentity!.turnSourceLocal = true;
      const sessionMutationCommitGuard = vi.fn(() => {
        if (context.cron[owner].mock.calls.length > 0) {
          throw new TypeError("original caller was revoked");
        }
      });

      const result = await invokeCron(method, params, {
        context,
        client,
        sessionMutationCommitGuard,
      });

      expect(context.cron[owner]).toHaveBeenCalledOnce();
      expect(sessionMutationCommitGuard).toHaveBeenCalled();
      expectResponseError(result.respond, {
        code: "INVALID_REQUEST",
        messageIncludes: "original caller was revoked",
      });
      expect(context.committedAdds).toHaveLength(0);
      expect(context.committedUpdates).toHaveLength(0);
    },
  );

  it.each([
    ["cron.scratch.set", { id: "cron-1", content: "notes" }, "writeScratch"],
    ["cron.remove", { id: "cron-1" }, "remove"],
    ["cron.run", { id: "cron-1", mode: "force" }, "enqueueRun"],
  ] as const)("revalidates caller scope at the %s commit owner", async (method, params, owner) => {
    const { storePath } = await makeStorePath();
    const runIsolatedAgentJob = vi.fn(async () => ({ status: "ok" as const }));
    const cron = new CronService({
      scheduler: createTestGatewayScheduler(),
      nowMs: () => Date.now(),
      storePath,
      cronEnabled: true,
      defaultAgentId: "main",
      log: cronLogger,
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob,
    });
    await cron.start();
    const releaseReplacement = createDeferred();
    try {
      const staleJob = await cron.add({
        id: "cron-1",
        name: "scoped job",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "main",
        wakeMode: "next-heartbeat",
        agentId: "main",
        payload: { kind: "systemEvent", text: "before replacement" },
        delivery: { mode: "none" },
      });
      const replacementEntered = createDeferred();
      const replacement = cron.updateWithPrecondition(
        staleJob.id,
        {
          agentId: "worker",
          sessionTarget: "isolated",
          payload: { kind: "agentTurn", message: "replacement" },
        },
        async () => {
          replacementEntered.resolve();
          await releaseReplacement.promise;
        },
      );
      await replacementEntered.promise;

      const mutationQueued = createDeferred();
      const context = createCronContext();
      context.cron.readJob.mockResolvedValue(staleJob);
      context.cron.getJob.mockImplementation((id) => cron.getJob(id));
      context.cron.getDefaultAgentId.mockImplementation(() => "main");
      if (owner === "writeScratch") {
        context.cron.writeScratch.mockImplementationOnce(async (id, write) => {
          mutationQueued.resolve();
          const result = await cron.writeScratch(id, write);
          if (!result.ok || !result.scratch) {
            throw new Error("expected scratch write to succeed");
          }
          return {
            ok: true,
            scratch: {
              content: result.scratch.content,
              revision: result.scratch.revision,
            },
            currentRevision: result.currentRevision,
          };
        });
      } else if (owner === "remove") {
        context.cron.remove.mockImplementationOnce(async (id, options) => {
          mutationQueued.resolve();
          return await cron.remove(id, options);
        });
      } else {
        context.cron.enqueueRun.mockImplementationOnce(async (id, mode, options) => {
          mutationQueued.resolve();
          const result = await cron.enqueueRun(
            id,
            mode as "due" | "force" | "if-enabled" | undefined,
            options,
          );
          if (!result.ok || !("enqueued" in result) || !result.enqueued) {
            throw new Error("expected cron run to enqueue");
          }
          return { ok: true, enqueued: true, runId: result.runId };
        });
      }

      const invocation = invokeCron(method, params, {
        context,
        client: callerClient("main"),
      });
      await mutationQueued.promise;
      expect(context.cron.getJob).not.toHaveBeenCalled();

      releaseReplacement.resolve();
      await replacement;
      const { respond } = await invocation;

      expect(context.cron[owner]).toHaveBeenCalledOnce();
      if (owner === "writeScratch") {
        expect(await cron.readScratch(staleJob.id)).toMatchObject({ currentRevision: 0 });
      } else if (owner === "remove") {
        expect(await cron.readJob(staleJob.id)).toMatchObject({
          agentId: "worker",
          payload: { kind: "agentTurn", message: "replacement" },
        });
      } else {
        expect(runIsolatedAgentJob).not.toHaveBeenCalled();
      }
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes: "unknown cron job id: cron-1",
      });
    } finally {
      releaseReplacement.resolve();
      cron.stop();
    }
  });

  it.each(["expired capability", "replaced capability target", "replaced owner target"] as const)(
    "rejects removal at commit after %s",
    async (change) => {
      const ownerSessionKey = "agent:ops:discord:work:group:creator";
      const job = createCronJob({
        agentId: "ops",
        owner: { agentId: "ops", sessionKey: ownerSessionKey, accountId: "work" },
        scheduledToolPolicy: cronAccountPolicy(ownerSessionKey, "work"),
      });
      const context = createCronContext(job);
      const client = callerClient(
        "ops",
        "work",
        change === "replaced owner target" ? ownerSessionKey : `agent:ops:cron:${job.id}:run:run-1`,
        job.id,
      );
      context.cron.remove.mockImplementationOnce(async (_id, options) => {
        if (change === "expired capability") {
          client.internal!.agentRuntimeIdentity!.cronSelfManagementContext!.expiresAtMs =
            Date.now() - 1;
        } else {
          context.cron.getJob.mockReturnValue(
            createCronJob({
              agentId: "ops",
              owner: { agentId: "ops", sessionKey: "agent:ops:main", accountId: "default" },
              scheduledToolPolicy: { version: 1, mode: "trusted" },
            }),
          );
        }
        options?.commitGuard?.();
        return { ok: true, removed: true };
      });
      const { respond } = await invokeCron("cron.remove", { id: job.id }, { context, client });
      expect(context.cron.remove).toHaveBeenCalledOnce();
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes: `unknown cron job id: ${job.id}`,
      });
    },
  );

  it.each([
    {
      name: "creator-owned job hidden from another account",
      owner: { agentId: "ops", sessionKey: "agent:ops:main", accountId: "work" },
      account: "default",
      expected: { total: 0, jobs: [] },
    },
    {
      name: "creator-owned job visible to its account",
      owner: { agentId: "ops", sessionKey: "agent:ops:main", accountId: "work" },
      account: "work",
      expected: { total: 1 },
    },
    {
      name: "accountless legacy job visible to another account",
      owner: { agentId: "ops", sessionKey: "agent:ops:main" },
      account: "other",
      expected: { total: 1 },
    },
    {
      name: "account-only ownership hidden from another account",
      agentId: "ops",
      owner: { accountId: "work" },
      account: "other",
      expected: { total: 0, jobs: [] },
    },
    {
      name: "account-only ownership visible to its account",
      agentId: "ops",
      owner: { accountId: "work" },
      account: "work",
      expected: { total: 1 },
    },
  ])("keeps $name", async ({ owner, agentId, account, expected }) => {
    const context = createCronContext(createCronJob({ agentId, owner }));
    const { respond } = await invokeCron(
      "cron.list",
      { compact: true },
      { context, client: callerClient("ops", account) },
    );
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining(expected), undefined);
  });

  it("binds scheduled authority access to its exact creator session", async () => {
    const ownerSessionKey = "agent:ops:discord:work:group:creator";
    const accountJob = createCronJob({
      owner: { agentId: "ops", sessionKey: ownerSessionKey, accountId: "work" },
      scheduledToolPolicy: cronAccountPolicy(ownerSessionKey, "work"),
    });
    const context = createCronContext(accountJob);

    const siblingClient = callerClient("ops", "work", "agent:ops:discord:work:group:sibling");
    const siblingList = await invokeCron(
      "cron.list",
      { compact: true },
      { context, client: siblingClient },
    );
    expectCronReply(siblingList.respond, expect.objectContaining({ total: 0, jobs: [] }));

    const siblingUpdate = await invokeCron(
      "cron.update",
      {
        id: accountJob.id,
        patch: {
          payload: {
            kind: "agentTurn",
            message: "replace creator prompt",
            toolsAllow: ["*"],
          },
        },
      },
      { context, client: siblingClient },
    );
    expectRpcError(siblingUpdate.respond, {
      message: expect.stringContaining("Automation not found: cron-1"),
    });
    expect(context.cron.updateWithPrecondition).not.toHaveBeenCalled();

    const ownerList = await invokeCron(
      "cron.list",
      { compact: true },
      { context, client: callerClient("ops", "work", ownerSessionKey) },
    );
    expectCronReply(ownerList.respond, expect.objectContaining({ total: 1 }));
  });

  it("preserves only current-job self-management across delivery accounts", async () => {
    const ownerSessionKey = "agent:ops:discord:work:group:creator";
    const accountJob = createCronJob({
      agentId: "ops",
      owner: { agentId: "ops", sessionKey: ownerSessionKey, accountId: "work" },
      scheduledToolPolicy: cronAccountPolicy(ownerSessionKey, "work"),
    });
    const siblingJob = createCronJob({
      id: "cron-2",
      agentId: "ops",
      owner: { agentId: "ops", sessionKey: ownerSessionKey, accountId: "work" },
      scheduledToolPolicy: accountJob.scheduledToolPolicy,
    });
    const context = createCronContext([accountJob, siblingJob]);
    const runClient = callerClient(
      "ops",
      "delivery-account",
      `agent:ops:cron:${accountJob.id}:run:run-1`,
      accountJob.id,
    );

    const list = await invokeCron("cron.list", { compact: true }, { context, client: runClient });
    expectCronReply(
      list.respond,
      expect.objectContaining({ total: 1, jobs: [expect.objectContaining({ id: accountJob.id })] }),
    );

    const get = await invokeCron("cron.get", { id: accountJob.id }, { context, client: runClient });
    expectCronSuccess(get.respond);

    const siblingGet = await invokeCron(
      "cron.get",
      { id: siblingJob.id },
      { context, client: runClient },
    );
    expectResponseError(siblingGet.respond, {
      code: "INVALID_REQUEST",
      messageIncludes: `cron job not found: ${siblingJob.id}`,
    });

    const expiredRunClient = callerClient(
      "ops",
      "work",
      `agent:ops:cron:${accountJob.id}:run:expired`,
      accountJob.id,
      Date.now() - 1,
    );
    const expiredGet = await invokeCron(
      "cron.get",
      { id: accountJob.id },
      { context, client: expiredRunClient },
    );
    expectResponseError(expiredGet.respond, {
      code: "INVALID_REQUEST",
      messageIncludes: `cron job not found: ${accountJob.id}`,
    });

    const runs = await invokeCron(
      "cron.runs",
      { id: accountJob.id },
      { context, client: runClient },
    );
    expectCronReply(runs.respond, expect.objectContaining({ entries: [], total: 0 }));

    const update = await invokeCron(
      "cron.update",
      { id: accountJob.id, patch: { enabled: false } },
      { context, client: runClient },
    );
    expectResponseError(update.respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "Automation not found: cron-1",
    });

    const run = await invokeCron("cron.run", { id: accountJob.id }, { context, client: runClient });
    expectResponseError(run.respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "Automation not found: cron-1",
    });
    expect(context.cron.enqueueRun).not.toHaveBeenCalled();

    const admission = prepareAgentRunAdmission({
      cfg: {},
      operationalRunInstance: createOperationalRunInstanceRef("run-current-job-self-management"),
      facts: {
        runId: "run-current-job-self-management",
        agentId: "ops",
        ingress: { kind: "schedule", boundary: "cron.isolated-agent", state: "present" },
      },
    });
    const marker = markCronJobActive(accountJob.id);
    try {
      const admitted = await admission.admit("embedded");
      const identity = expectDefined(runClient.internal?.agentRuntimeIdentity, "scheduled caller");
      identity.operationalRunInstance = admitted.operationalRunInstance;
      identity.delegatedAuthority = {
        kind: "local",
        ...expectDefined(getAdmittedRunDelegatedAuthority(admitted), "scheduled admission"),
      };
      bindCronJobAdmittedRun(marker, admitted, new AbortController().signal);
      const remove = await invokeCron(
        "cron.remove",
        { id: accountJob.id },
        { context, client: runClient },
      );
      expect(remove.respond).toHaveBeenCalledWith(true, { ok: true, removed: true }, undefined);
    } finally {
      clearCronJobActive(accountJob.id, marker);
      admission.close();
    }

    cronRunRecordsOverride.mockImplementationOnce(async () => {
      runClient.internal!.agentRuntimeIdentity!.cronSelfManagementContext!.expiresAtMs =
        Date.now() - 1;
      return [];
    });
    const expiredHistory = await invokeCron(
      "cron.runs",
      { id: accountJob.id },
      { context, client: runClient },
    );
    expectResponseError(expiredHistory.respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "Automation not found",
    });
  });

  it("scopes operator declaration convergence by normalized owner account", async () => {
    const owner = {
      agentId: "ops",
      sessionKey: "agent:ops:main",
      accountId: "work",
    };
    const { context, respond } = await invokeCronAdd(
      agentTurnCronParams({ declarationKey: "daily-report", owner }),
    );

    const options = requireRecord(context.cron.add.mock.calls[0]?.[1], "cron.add options");
    const matchesExisting = options.matchesExisting as ((job: CronJob) => boolean) | undefined;
    expect(
      matchesExisting?.(
        createCronJob({ declarationKey: "daily-report", owner: { ...owner, accountId: "WORK" } }),
      ),
    ).toBe(true);
    expect(
      matchesExisting?.(
        createCronJob({
          declarationKey: "daily-report",
          owner: { ...owner, accountId: "personal" },
        }),
      ),
    ).toBe(false);
    expect(
      matchesExisting?.(
        createCronJob({
          declarationKey: "daily-report",
          owner: { agentId: owner.agentId, sessionKey: owner.sessionKey },
        }),
      ),
    ).toBe(false);
    expectCronSuccess(respond);
  });

  it("returns the published declarative cron.add result shape", async () => {
    const context = createCronContext();
    const job = createCronJob({ declarationKey: "daily-report" });
    context.cron.add.mockImplementationOnce(
      async () => ({ ...job, created: false, updated: false, job }) as never,
    );
    const { respond } = await invokeCron(
      "cron.add",
      agentTurnCronParams({ declarationKey: "daily-report" }),
      { context },
    );

    expectCronReply(respond, {
      created: false,
      updated: false,
      job: expect.objectContaining({ id: "cron-1", declarationKey: "daily-report" }),
      deliveryPreview: { label: "not requested", detail: "not requested" },
    });
  });

  it.each([
    { declarationKey: "x".repeat(201) },
    { displayName: "   " },
    { declarationKey: "daily", enabled: null },
    { trigger: "return {fire:false}" },
    { trigger: 123 },
    { trigger: false },
    { trigger: [] },
    { trigger: { script: "return {fire:false}", once: "invalid" } },
  ])("rejects invalid authored cron.add fields %j", async (fields) => {
    const { context, respond } = await invokeCronAdd(agentTurnCronParams(fields));
    expect(context.cron.add).not.toHaveBeenCalled();
    expectResponseError(respond, { code: "INVALID_REQUEST" });
  });

  it("projects declaration metadata and existing run and delivery state in compact lists", async () => {
    const job = createCronJob({
      declarationKey: "daily-report",
      displayName: "Daily report",
      owner: { agentId: "ops", sessionKey: "agent:ops:main" },
      state: {
        nextRunAtMs: 2000,
        lastRunAtMs: 1000,
        lastRunStatus: "error",
        lastError: "boom",
        lastDelivered: false,
        lastDeliveryStatus: "not-delivered",
        lastDeliveryError: "offline",
        lastFailureNotificationDelivered: true,
        lastFailureNotificationDeliveryStatus: "delivered",
      },
    });
    const context = createCronContext(job);
    const { respond } = await invokeCron("cron.list", { compact: true }, { context });

    expectCronReply(
      respond,
      expect.objectContaining({
        jobs: [
          expect.objectContaining({
            declarationKey: "daily-report",
            displayName: "Daily report",
            owner: { agentId: "ops", sessionKey: "agent:ops:main" },
            nextRunAtMs: 2000,
            lastRunAtMs: 1000,
            lastRunStatus: "error",
            lastRunError: "boom",
            lastDelivered: false,
            lastDeliveryStatus: "not-delivered",
            lastDeliveryError: "offline",
            lastFailureNotificationDelivered: true,
            lastFailureNotificationDeliveryStatus: "delivered",
          }),
        ],
      }),
    );
  });

  it.each([
    { params: { agentId: "worker" }, messageIncludes: "This chat can only create automations" },
    {
      params: { agentId: "ops", sessionTarget: "session:agent:worker:telegram:direct:alice" },
      messageIncludes: "invalid cron.add params: session target outside caller scope",
    },
    {
      params: { payload: { kind: "agentTurn", message: "hello" } },
      messageIncludes: "explicit payload.toolsAllow cap",
    },
  ])("rejects scoped cron.add params %j", async ({ params, messageIncludes }) => {
    const { context, respond } = await invokeCronAdd(agentTurnCronParams(params), {
      client: callerClient("ops"),
    });
    expect(context.cron.add).not.toHaveBeenCalled();
    expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes });
  });

  it("directs an administrator’s cross-agent creation to the Automations page without saving", async () => {
    const client = callerClient("ops");
    const identity = client.internal!.agentRuntimeIdentity!;
    const scope = createCronCreatorAuthorityRunScope(
      identity.operationalRunInstance.runId,
      { kind: "local" },
      { source: "operator" },
    );
    identity.cronToolsAllowCapture = "final-executable-surface";
    identity.cronCreatorAuthorityGrant = mintCronCreatorAuthorityGrant(scope);
    try {
      const { context, respond } = await invokeCronAdd(agentTurnCronParams({ agentId: "worker" }), {
        client,
      });
      expect(context.cron.add).not.toHaveBeenCalled();
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes:
          "This chat can only create automations for the agent you’re talking to. Create it on the Automations page and choose the other agent.",
      });
    } finally {
      revokeCronCreatorAuthorityRunScope(scope);
    }
  });

  it.each([{ agentId: "ops", sessionKey: "agent:ops:discord:group:ops" }])(
    "rejects capless prompt edits without a proven owner account: %j",
    async (owner) => {
      const { context, respond } = await invokeCronUpdate(
        {
          id: "cron-1",
          patch: { payload: { kind: "agentTurn", message: "updated" } },
        },
        createCronJob({
          agentId: "ops",
          owner,
          payload: { kind: "agentTurn", message: "legacy" },
        }),
        { client: callerClient("ops", undefined, owner?.sessionKey) },
      );

      expect(context.cron.update).not.toHaveBeenCalled();
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes: "belongs to another conversation or account",
      });
    },
  );

  async function repairLegacyJob(identity: Pick<Partial<CronJob>, "owner" | "sessionKey">) {
    const { storePath } = await makeStorePath();
    const legacy = createCronJob({
      enabled: false,
      agentId: "ops",
      ...identity,
      payload: { kind: "agentTurn", message: "legacy" },
    });
    await saveCronStore(storePath, { version: 1, jobs: [legacy] });
    const cfg: OpenClawConfig = { agents: { entries: { ops: {} } } };
    const state = expectDefined(
      await loadLegacyCronRepairState({ cfg, storePath }),
      "legacy cron repair state",
    );
    const repair = await applyLegacyCronStoreRepair({ cfg, state });
    return { storePath, repair, id: legacy.id };
  }

  function createLegacyEditor(storePath: string, jobId: string) {
    const cron = new CronService({
      scheduler: createTestGatewayScheduler(),
      nowMs: () => Date.now(),
      storePath,
      cronEnabled: false,
      defaultAgentId: "ops",
      log: cronLogger,
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });
    const context = createCronContext();
    context.cron.getJob.mockImplementation((id) => cron.getJob(id));
    context.cron.readJob.mockImplementation((id) => cron.readJob(id));
    context.cron.updateWithPrecondition.mockImplementation((...args) =>
      cron.updateWithPrecondition(...args),
    );
    const edit = async (client: GatewayClient, patch: Record<string, unknown>) =>
      await updateCronJobFromAgentTool({
        id: jobId,
        patch,
        creatorToolAllowlist: [{ name: "read" }],
        gatewayOpts: {},
        prepareStreamExecAuthority: async () => {
          throw new Error("Legacy scheduled edits must not request stream authority");
        },
        callGateway: async (method, _opts, params) => {
          if (method !== "cron.get" && method !== "cron.update") {
            throw new Error(`unexpected method: ${method}`);
          }
          const { respond } = await invokeCron(method, requireRecord(params, "cron params"), {
            context,
            client,
          });
          const [ok, result, error] = expectDefined(respond.mock.calls[0], "cron response");
          if (!ok) {
            throw new Error(error.message);
          }
          return result;
        },
      });
    return { cron, edit };
  }

  it("updates a legacy creator's prompt through the tool after Doctor without adopting permissions", async () => {
    const sessionKey = "agent:ops:discord:work:direct:user-1";
    const owner = { agentId: "ops", sessionKey };
    const { storePath, repair, id } = await repairLegacyJob({ owner });
    const { cron, edit: editJob } = createLegacyEditor(storePath, id);
    let client = callerClient("ops", "work", sessionKey);
    const edit = (payload: Record<string, unknown>) => editJob(client, { payload });
    try {
      await expect(edit({ message: "updated" })).resolves.toMatchObject({
        owner: { ...owner, accountId: "work" },
        payload: { kind: "agentTurn", message: "updated" },
      });
      const updated = expectDefined((await loadCronStore(storePath)).jobs[0], "updated cron job");
      expect(updated.payload).toEqual({ kind: "agentTurn", message: "updated" });
      expect(updated.scheduledToolPolicy).toBeUndefined();
      expect(repair.changes).toContain(
        "Reconciled 1 cron job owner account from persisted creator identity; existing tool permissions were preserved.",
      );
      client = callerClient("ops", "personal", sessionKey);
      await expect(edit({ message: "foreign" })).rejects.toThrow("cron job not found: cron-1");
      expect((await loadCronStore(storePath)).jobs[0]?.payload).toEqual(updated.payload);
      client = callerClient("ops", "work", "agent:ops:discord:work:direct:user-2");
      await expect(edit({ message: "another session" })).rejects.toThrow(
        "belongs to another conversation or account",
      );
      expect((await loadCronStore(storePath)).jobs[0]?.payload).toEqual(updated.payload);
      client = callerClient("ops", "work", sessionKey);
      await expect(edit({ kind: "agentTurn", toolsAllow: ["read"] })).resolves.toMatchObject({
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: sessionKey,
          ownerAccountId: "work",
        },
      });
    } finally {
      cron.stop();
    }
  });

  it("refuses chat edits to an ownerless legacy job's prompt or tools in plain words", async () => {
    const sessionKey = "agent:ops:telegram:group:-1001";
    const { storePath, id } = await repairLegacyJob({ sessionKey });
    const seeded = expectDefined((await loadCronStore(storePath)).jobs[0], "seeded job");
    expect(seeded.owner).toBeUndefined();
    const { cron, edit } = createLegacyEditor(storePath, id);
    const client = callerClient("ops", "default", sessionKey);
    try {
      for (const payload of [
        { message: "prompt only" },
        { kind: "agentTurn", message: "new", toolsAllow: [] },
      ]) {
        await expect(edit(client, { enabled: true, payload })).rejects.toThrow(
          "open it on the Automations page and choose Edit",
        );
      }
      expect((await loadCronStore(storePath)).jobs[0]).toEqual(seeded);
      await expect(edit(client, { enabled: true })).resolves.toMatchObject({ enabled: true });
    } finally {
      cron.stop();
    }
  });

  it.each(["cron.add", "cron.update"] as const)(
    "rejects an unrepresentable agentId before %s changes a job",
    async (method) => {
      const agentId = "客服";
      const { context, respond } =
        method === "cron.add"
          ? await invokeCronAdd(agentTurnCronParams({ agentId }))
          : await invokeCronUpdate(
              { id: "cron-1", patch: { agentId } },
              createCronJob({ agentId: "ops" }),
            );
      expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: "agentId" });
      expect(context.cron.add).not.toHaveBeenCalled();
      expect(context.cron.updateWithPrecondition).not.toHaveBeenCalled();
    },
  );

  it("rejects an unrepresentable owner.agentId before cron.add saves the owner", async () => {
    const { context, respond } = await invokeCronAdd(
      agentTurnCronParams({ agentId: "ops", owner: { agentId: "客服" } }),
    );
    expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: "owner.agentId" });
    expect(context.cron.add).not.toHaveBeenCalled();
  });

  it("rejects the entire cron.update when the trigger is malformed", async () => {
    const script = "return {fire:false}";
    const { context, respond } = await invokeCronUpdate(
      { id: "cron-1", patch: { name: "renamed", trigger: script } },
      createCronJob({ trigger: { script } }),
    );
    expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: "/patch/trigger" });
    expect(context.cron.updateWithPrecondition).not.toHaveBeenCalled();
  });

  it("rejects a blank cron.update display name", async () => {
    const { context, respond } = await invokeCronUpdate(
      { id: "cron-1", patch: { displayName: "   " } },
      createCronJob({ displayName: "Daily report" }),
    );

    expect(context.cron.update).not.toHaveBeenCalled();
    expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: "must not be blank" });
  });

  it.each([
    {
      name: "agentId null",
      patch: { agentId: null },
      messageIncludes: "can assign an automation to another agent",
    },
    {
      name: "a foreign sessionTarget",
      patch: { sessionTarget: "session:agent:worker:telegram:direct:alice" },
      messageIncludes: "session target outside caller scope",
    },
  ])("rejects caller-scoped cron.update with $name", async ({ patch, messageIncludes }) => {
    const { context, respond } = await invokeCronUpdate(
      { id: "cron-1", patch },
      createCronJob({ agentId: "ops" }),
      { client: callerClient("ops") },
    );
    expect(context.cron.update).not.toHaveBeenCalled();
    expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes });
  });

  it("rejects execution-derived diagnostics in cron.update state patches", async () => {
    const { context, respond } = await invokeCronUpdate(
      {
        id: "cron-1",
        patch: {
          state: {
            lastDiagnostics: {
              summary: "forged",
              entries: [
                {
                  ts: 1,
                  source: "agent-run",
                  severity: "error",
                  message: "forged",
                },
              ],
            },
          },
        },
      },
      createCronJob(),
    );

    expect(context.cron.update).not.toHaveBeenCalled();
    expectResponseError(respond, { code: "INVALID_REQUEST" });
  });

  it.each([
    {
      name: "noncanonical disabled account key",
      config: {
        channels: {
          telegram: {
            accounts: {
              primary: { botToken: "telegram-token-primary" },
              "Team Ops": { botToken: "telegram-token-team", enabled: false },
            },
          },
        },
        plugins: pluginEntries("telegram"),
      },
      delivery: {
        mode: "announce",
        channel: "telegram",
        to: "telegram:123456",
        accountId: "team-ops",
      },
      messageIncludes: "delivery.accountId",
    },
    {
      name: "disabled account through a channel alias",
      config: {
        channels: {
          msteams: { accounts: { work: { botToken: "teams-token-work", enabled: false } } },
        },
        plugins: pluginEntries("msteams"),
      } as OpenClawConfig,
      delivery: {
        mode: "announce",
        channel: "teams",
        to: "msteams:conversation",
        accountId: "work",
      },
      messageIncludes: "delivery.accountId",
    },
    {
      name: "mismatched underscored provider prefix",
      config: slackSynologyConfig(),
      delivery: { mode: "announce", channel: "slack", to: "synology_chat:123" },
      messageIncludes: "belongs to synology-chat, not slack",
    },
  ])("rejects cron.add delivery with $name", async ({ config, delivery, messageIncludes }) => {
    setRuntimeConfig(config);
    const { context, respond } = await invokeCronAdd(agentTurnCronParams({ delivery }));
    expect(context.cron.add).not.toHaveBeenCalled();
    expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes });
  });

  it("rejects blank cron.add delivery.to before normalization", async () => {
    const delivery = { mode: "announce", channel: "telegram", to: "   " };
    const { context, respond } = await invokeCronAdd(
      agentTurnCronParams({ name: "invalid delivery target", delivery }),
    );
    expect(context.cron.add).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "delivery.to must be a non-empty string",
    });
  });

  const failureAlertChannelError = {
    code: "INVALID_REQUEST",
    messageIncludes: "failureAlert.channel",
  } as const;

  it("rejects a malformed failure-alert URL when an edit keeps the stored webhook mode", async () => {
    const { context, respond } = await invokeCronUpdate(
      { id: "cron-1", patch: { failureAlert: { to: "https//alerts.example.invalid/cron" } } },
      createCronJob({
        failureAlert: { mode: "webhook", to: "https://alerts.example.invalid/cron" },
      }),
    );
    expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: "failureAlert.to" });
    expect(context.cron.update).not.toHaveBeenCalled();
  });

  function globalFailureAlertConfig(
    config: OpenClawConfig,
    failureAlert: NonNullable<OpenClawConfig["cron"]>["failureAlert"],
  ): OpenClawConfig {
    return { ...config, cron: { failureAlert } };
  }

  function createRoutedCronJob(
    channel: string,
    to: string,
    overrides: Pick<Partial<CronJob>, "failureAlert"> = {},
  ): CronJob {
    return createCronJob({ delivery: { mode: "announce", channel, to }, ...overrides });
  }

  function failureAlertUpdateAccepted(
    title: string,
    patch: Record<string, unknown>,
    currentJob: CronJob = createCronJob(),
    config: OpenClawConfig = telegramSlackConfig(),
  ): void {
    it(title, async () => {
      setRuntimeConfig(config);
      const { context, respond } = await invokeCronUpdate({ id: "cron-1", patch }, currentJob);
      expect(context.cron.update).toHaveBeenCalled();
      expectCronSuccess(respond);
    });
  }

  function failureAlertUpdateRejected(
    title: string,
    patch: Record<string, unknown>,
    currentJob: CronJob = createCronJob(),
    config: OpenClawConfig = telegramSlackConfig(),
  ): void {
    it(title, async () => {
      setRuntimeConfig(config);
      const { context, respond } = await invokeCronUpdate({ id: "cron-1", patch }, currentJob);
      expect(context.cron.update).not.toHaveBeenCalled();
      expectResponseError(respond, failureAlertChannelError);
    });
  }

  function failureAlertAddRejected(
    title: string,
    params: Record<string, unknown>,
    config: OpenClawConfig,
  ): void {
    it(title, async () => {
      setRuntimeConfig(config);
      const { context, respond } = await invokeCronAdd(params);
      expect(context.cron.add).not.toHaveBeenCalled();
      expectResponseError(respond, failureAlertChannelError);
    });
  }

  failureAlertUpdateAccepted(
    "moves delivery to the job's alert chat even when the global alert is a webhook",
    { delivery: { to: "telegram:2" } },
    createRoutedCronJob("telegram", "telegram:1", { failureAlert: { to: "telegram:2" } }),
    globalFailureAlertConfig(telegramConfig(), {
      mode: "webhook",
      to: "https://alerts.example.invalid/cron",
    }),
  );

  const nestedAnnouncement = { mode: "announce" } as const;
  failureAlertUpdateAccepted(
    "returns from a webhook to the known report channel with multiple configured channels",
    { delivery: { failureDestination: nestedAnnouncement } },
    createCronJob({
      delivery: {
        mode: "announce",
        channel: "telegram",
        to: "123",
        failureDestination: { mode: "webhook", to: "https://example.test/notify" },
      },
    }),
  );

  it("allows a mode-only failure destination to use the agent's default report channel on add", async () => {
    setRuntimeConfig({
      ...telegramSlackConfig(),
      cron: { agents: { main: { delivery: { channel: "telegram", to: "123" } } } },
    });
    const { context, respond } = await invokeCronAdd(
      agentTurnCronParams({
        agentId: "main",
        delivery: { mode: "announce", failureDestination: nestedAnnouncement },
      }),
    );
    expect(context.cron.add).toHaveBeenCalled();
    expectCronSuccess(respond);
  });

  async function storedCronGateway(listConfiguredChannels = () => ["telegram", "slack"]) {
    const cfg = getRuntimeConfig();
    const send = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(async () => undefined);
    const { storePath } = await makeStorePath();
    const open = () =>
      new CronService({
        scheduler: createTestGatewayScheduler(),
        storePath,
        cronEnabled: false,
        cronConfig: cfg.cron,
        resolveReportDestination: (job, plan) =>
          resolveCronReportDestination({ cfg, job, plan, defaultAgentId: "main" }),
        defaultAgentId: "main",
        log: cronLogger,
        listConfiguredChannels,
        enqueueSystemEvent: vi.fn(),
        runIsolatedAgentJob: async () => ({ status: "error", error: "synthetic failure" }),
        sendCronFailureAlert: send,
      });
    const cron = open();
    const context = createDirectChatContext({ cron, cronStorePath: storePath, getRuntimeConfig });
    const invoke = async (
      method: "cron.add" | "cron.update",
      params: Record<string, unknown>,
      client: GatewayClient | null = null,
    ) => {
      const respond = vi.fn();
      await expectDefined(
        cronHandlers[method],
        "cron handler",
      )({
        req: { type: "req", id: "last-route", method, params },
        params,
        respond,
        context,
        client,
        isWebchatConnect: () => false,
      });
      return respond;
    };

    return { cron, storePath, invoke, open, send };
  }

  it("keeps the configured webhook on the first identical keyed announcement replay", async () => {
    const webhook = { mode: "webhook", to: "https://example.test/global" } as const;
    setRuntimeConfig({
      ...telegramSlackConfig(),
      cron: { delivery: { channel: "telegram", to: "-1001111111111" }, failureAlert: webhook },
    });
    const { cron, storePath, invoke, open, send } = await storedCronGateway();
    const delivery = { mode: "announce", failureDestination: nestedAnnouncement } as const;
    const params = agentTurnCronParams({ agentId: "main", declarationKey: "same-alert", delivery });
    let resumed: CronService | undefined;
    try {
      expectCronReply(await invoke("cron.add", params), expect.objectContaining({ created: true }));
      const original = expectDefined((await loadCronStore(storePath)).jobs[0], "original job");
      expect(original.delivery).toStrictEqual(delivery);
      expectCronReply(
        await invoke("cron.add", params),
        expect.objectContaining({ created: false, updated: false }),
      );
      expect((await loadCronStore(storePath)).jobs).toStrictEqual([original]);
      cron.stop();
      resumed = open();
      await resumed.start();
      await resumed.run(original.id, "force");
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(webhook));
    } finally {
      (resumed ?? cron).stop();
    }
  });

  it("resolves the current owner at dispatch after switching off the only webhook URL", async () => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]),
    );
    const cfg = {
      ...telegramConfig(),
      commands: { ownerAllowFrom: ["telegram:111111111"] },
      cron: { failureAlert: { mode: "webhook", channel: "slack", threadId: 41 } },
    } satisfies OpenClawConfig;
    setRuntimeConfig(cfg);
    const { cron, storePath, invoke, open, send } = await storedCronGateway();
    const report = {
      mode: "announce",
      channel: "telegram",
      target: "owner",
      directPolicy: "allow",
    } as const;
    let resumed: CronService | undefined;
    try {
      const declare = (failureDestination: CronDelivery["failureDestination"]) =>
        invoke(
          "cron.add",
          agentTurnCronParams({
            agentId: "main",
            declarationKey: "owner-alert",
            delivery: { ...report, failureDestination },
          }),
        );
      expectCronReply(
        await declare({ mode: "webhook", to: "https://example.test/old" }),
        expect.objectContaining({ created: true }),
      );
      const original = expectDefined((await loadCronStore(storePath)).jobs[0], "owner job");
      expectCronReply(
        await invoke("cron.update", {
          id: original.id,
          patch: { delivery: { failureDestination: nestedAnnouncement } },
        }),
        expect.objectContaining({ id: original.id }),
      );
      const stored = expectDefined((await loadCronStore(storePath)).jobs[0], "saved owner job");
      expect(stored.delivery).toStrictEqual({
        ...report,
        failureDestination: { mode: "announce", channel: undefined, threadId: undefined },
      });
      expectCronReply(
        await declare(nestedAnnouncement),
        expect.objectContaining({ created: false, updated: false }),
      );
      cron.stop();
      resumed = open();
      await resumed.start();
      await resumed.run(original.id, "force");
      expect(send).toHaveBeenCalledOnce();
      const route = expectDefined(send.mock.calls[0]?.[0], "owner alert");
      expect(route).toMatchObject({ ...report, to: undefined, threadId: undefined });
      const resolve = (ownerAllowFrom: string[]) =>
        resolveDeliveryTarget({ ...cfg, commands: { ownerAllowFrom } }, "main", route, {
          dryRun: true,
        });
      expect(await resolve(["telegram:222222222"])).toMatchObject({
        ok: true,
        channel: "telegram",
        to: "222222222",
      });
      expect(await resolve([])).toMatchObject({ ok: false, channel: "none" });
    } finally {
      (resumed ?? cron).stop();
    }
  });

  it("retains an unavailable automatic failure chat across keyed prompt edits until the channel returns", async () => {
    const telegram = { channel: "telegram", to: "-1001111111111", threadId: 33 };
    const webhook = { mode: "webhook" as const, to: "https://example.test/failure" };
    const config = {
      ...telegramSlackConfig(),
      cron: { delivery: telegram, failureAlert: webhook },
    };
    setRuntimeConfig(config);
    const { cron, storePath, invoke, open, send } = await storedCronGateway(() =>
      Object.keys(getRuntimeConfig().channels ?? {}),
    );
    const { enabled: _enabled, ...params } = agentTurnCronParams({
      declarationKey: "retained-nested-chat",
      agentId: "main",
    });
    const delivery = { mode: "announce", failureDestination: nestedAnnouncement };
    const replay = { ...params, delivery };
    const edited = { ...replay, payload: { ...params.payload, message: "Revised prompt" } };
    const readSaved = async () =>
      expectDefined((await loadCronStore(storePath)).jobs[0], "saved job");
    const nestedError = {
      code: "INVALID_REQUEST",
      messageIncludes: "delivery.failureDestination.channel",
    } as const;
    let resumed: CronService | undefined;
    try {
      expectCronReply(
        await invoke("cron.add", {
          ...params,
          delivery: { ...delivery, failureDestination: webhook },
        }),
        expect.objectContaining({ created: true }),
      );
      expectCronReply(await invoke("cron.add", replay), expect.objectContaining({ updated: true }));
      const selected = await readSaved();
      const pin = expectDefined(selected.delivery?.failureDestination, "saved Telegram topic");
      expect(pin).toMatchObject({ mode: "announce", channel: "telegram", threadId: 33 });
      expect(selected.failureDeliveryIntent).toBeDefined();
      config.cron.delivery = { channel: "slack", to: "channel:C999", threadId: 88 };
      Object.assign(config, slackConfig());
      for (const [request, updated] of [
        [replay, false],
        [edited, true],
        [{ ...edited, failureAlert: { after: 2 } }, false],
        [edited, false],
      ] as const) {
        expectCronReply(
          await invoke("cron.add", request),
          expect.objectContaining({ created: false, updated }),
        );
      }
      const retained = await readSaved();
      expect(retained).toMatchObject({
        id: selected.id,
        createdAtMs: selected.createdAtMs,
        enabled: true,
        payload: edited.payload,
        failureDeliveryIntent: selected.failureDeliveryIntent,
      });
      expect(retained.delivery).toStrictEqual(selected.delivery);
      for (const failureDestination of [pin, { ...pin, to: "-1002222222222" }]) {
        expectResponseError(
          await invoke("cron.add", { ...edited, delivery: { ...delivery, failureDestination } }),
          nestedError,
        );
      }
      expectResponseError(
        await invoke("cron.add", {
          ...edited,
          delivery: { ...delivery, ...telegram, failureDestination: pin },
        }),
        { code: "INVALID_REQUEST", messageIncludes: "delivery.channel" },
      );
      expectResponseError(
        await invoke("cron.add", { ...edited, failureAlert: telegram }),
        failureAlertChannelError,
      );
      expect(await readSaved()).toStrictEqual(retained);
      const standalone = { channel: "slack", to: "channel:C123" };
      const setAlert = (failureAlert: typeof standalone | null) =>
        invoke("cron.update", { id: selected.id, patch: { failureAlert } });
      expectCronReply(
        await setAlert(standalone),
        expect.objectContaining({ failureAlert: expect.objectContaining(standalone) }),
      );
      expectCronReply(
        await invoke("cron.add", { ...edited, failureAlert: standalone }),
        expect.objectContaining({ updated: false }),
      );
      const withStandalone = await readSaved();
      expectResponseError(
        await invoke("cron.add", { ...replay, failureAlert: telegram }),
        failureAlertChannelError,
      );
      expectResponseError(await setAlert(telegram), failureAlertChannelError);
      expect(await readSaved()).toStrictEqual(withStandalone);
      expectCronReply(
        await invoke("cron.add", { ...replay, failureAlert: { after: 2 } }),
        expect.objectContaining({ updated: true }),
      );
      expect(await readSaved()).toMatchObject({
        payload: params.payload,
        failureAlert: standalone,
        delivery: selected.delivery,
      });
      Object.assign(config, telegramSlackConfig());
      expectCronReply(await setAlert(null), expect.objectContaining({ id: selected.id }));
      Object.assign(config, slackConfig());
      expectCronReply(
        await invoke("cron.add", { ...edited, enabled: false }),
        expect.objectContaining({ updated: true }),
      );
      expectCronReply(
        await invoke("cron.add", edited),
        expect.objectContaining({ updated: false }),
      );
      expectResponseError(await invoke("cron.add", { ...edited, enabled: true }), nestedError);
      expect((await readSaved()).enabled).toBe(false);
      Object.assign(config, telegramSlackConfig());
      expectCronReply(
        await invoke("cron.add", { ...edited, enabled: true }),
        expect.objectContaining({ updated: true }),
      );
      cron.stop();
      resumed = open();
      await resumed.start();
      await resumed.run(selected.id, "force");
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(pin));
    } finally {
      (resumed ?? cron).stop();
    }
  });

  it("saves a keyed Slack prompt edit without revalidating a retained Telegram alert", async () => {
    setRuntimeConfig(telegramSlackConfig());
    const { cron, storePath, invoke } = await storedCronGateway(() =>
      Object.keys(getRuntimeConfig().channels ?? {}),
    );
    const delivery = { mode: "announce", channel: "slack", to: "channel:C123" } as const;
    const failureAlert = { channel: "telegram", to: "123" };
    const params = agentTurnCronParams({
      agentId: "main",
      declarationKey: "retained-channel",
      delivery,
    });
    const payload = { kind: "agentTurn", message: "Revised report", toolsAllow: ["*"] };
    try {
      expectCronReply(
        await invoke("cron.add", { ...params, failureAlert }),
        expect.objectContaining({ created: true }),
      );
      const original = expectDefined((await loadCronStore(storePath)).jobs[0], "original job");
      await cron.run(original.id, "force");
      const history = async () =>
        (await readCronRunHistoryCandidates(cronStoreKey(storePath), original.id)).records;
      const priorRuns = await history();
      expect(priorRuns).toHaveLength(1);
      setRuntimeConfig(slackConfig());
      const edited = { ...params, payload };
      for (const [message, policy] of [
        ["Threshold only", { after: 2 }],
        ["No route selected", false],
      ] as const) {
        expectCronReply(
          await invoke("cron.add", {
            ...params,
            payload: { ...payload, message },
            failureAlert: policy,
          }),
          expect.objectContaining({ created: false, updated: true }),
        );
        expect((await loadCronStore(storePath)).jobs).toMatchObject([
          { id: original.id, payload: { message }, failureAlert, delivery },
        ]);
      }
      expectCronReply(
        await invoke("cron.add", edited),
        expect.objectContaining({ created: false, updated: true }),
      );
      expectCronReply(
        await invoke("cron.add", edited),
        expect.objectContaining({ created: false, updated: false }),
      );
      expect((await loadCronStore(storePath)).jobs).toMatchObject([
        {
          id: original.id,
          createdAtMs: original.createdAtMs,
          enabled: true,
          payload,
          delivery,
          failureAlert,
        },
      ]);
      expectResponseError(
        await invoke("cron.add", { ...params, declarationKey: "new-channel", failureAlert }),
        failureAlertChannelError,
      );
      expectResponseError(
        await invoke("cron.add", { ...params, failureAlert }),
        failureAlertChannelError,
      );
      expectResponseError(
        await invoke("cron.add", {
          ...params,
          delivery: { ...delivery, failureDestination: failureAlert },
        }),
        {
          code: "INVALID_REQUEST",
          messageIncludes: "delivery.failureDestination.channel",
        },
      );
      expectCronReply(
        await invoke("cron.add", { ...edited, enabled: false }),
        expect.objectContaining({ updated: true }),
      );
      expectResponseError(
        await invoke("cron.add", { ...params, enabled: true }),
        failureAlertChannelError,
      );
      expect((await loadCronStore(storePath)).jobs).toMatchObject([
        { id: original.id, enabled: false, payload, delivery, failureAlert },
      ]);
      expect(await history()).toStrictEqual(priorRuns);
    } finally {
      cron.stop();
    }
  });

  it("validates a template retry without revalidating or replacing the user's unavailable report", async () => {
    setRuntimeConfig(telegramConfig());
    const { cron, storePath, invoke } = await storedCronGateway(() => ["telegram"]);
    const agentId = "main";
    const sessionKey = "agent:main:setup";
    const store = path.resolve(storePath, "../../agents/main/sessions/sessions.json");
    setRuntimeConfig({ ...telegramConfig(), session: { store } });
    const declarationKey = "template:main:weekly";
    const job = createCronJob({
      agentId,
      declarationKey,
      owner: { agentId, sessionKey, accountId: "default" },
      delivery: { mode: "announce", channel: "slack", to: "channel:C123" },
    });
    try {
      await replaceSessionEntry(
        { agentId, sessionKey, storePath: store },
        {
          sessionId: "setup-session",
          updatedAt: 1,
          templateSetup: {
            source: { packageName: "weekly" },
            report: { failures: [], mcpServers: [] },
            requiredAutomationIds: ["weekly"],
          },
        },
      );
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      const before = await loadCronStore(storePath);
      const client = callerClient(agentId, "default", sessionKey);
      const retry = (channel: string) =>
        invoke(
          "cron.add",
          agentTurnCronParams({
            agentId,
            declarationKey,
            enabled: false,
            delivery: { mode: "announce", channel, to: "123" },
          }),
          client,
        );
      expectCronReply(
        await retry("telegram"),
        expect.objectContaining({
          created: false,
          updated: false,
          job: expect.objectContaining({ id: job.id, delivery: job.delivery, enabled: true }),
        }),
      );
      expectResponseError(await retry("discord"), {
        code: "INVALID_REQUEST",
        messageIncludes: "delivery.channel",
      });
      expect(await loadCronStore(storePath)).toStrictEqual(before);
    } finally {
      cron.stop();
    }
  });

  it("retains a legacy last-channel alert on a keyed prompt edit without admitting a new ambiguous route", async () => {
    setRuntimeConfig(telegramSlackConfig());
    const { cron, storePath, invoke, open, send } = await storedCronGateway();
    const delivery = { mode: "announce", channel: "slack", to: "channel:C123" } as const;
    const failureAlert = { to: "222222222" };
    const job = createCronJob({
      agentId: "main",
      declarationKey: "legacy-alert",
      delivery,
      failureAlert,
    });
    const payload = { ...job.payload, message: "Revised report" };
    const params = agentTurnCronParams({
      agentId: job.agentId,
      declarationKey: job.declarationKey,
      delivery,
      payload,
    });
    let resumed: CronService | undefined;
    try {
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      expectCronReply(
        await invoke("cron.add", params),
        expect.objectContaining({ created: false, updated: true }),
      );
      const full = {
        ...params,
        failureAlert,
        payload: { ...payload, message: "Full declaration" },
      };
      expectCronReply(
        await invoke("cron.add", full),
        expect.objectContaining({ created: false, updated: true }),
      );
      const saved = await loadCronStore(storePath);
      expect(saved.jobs).toMatchObject([
        { id: job.id, payload: full.payload, delivery, failureAlert },
      ]);
      for (const alert of [failureAlert, { ...failureAlert, after: 2 }]) {
        expectCronReply(
          await invoke("cron.add", { ...full, failureAlert: alert }),
          expect.objectContaining({ created: false, updated: false }),
        );
      }
      for (const request of [
        { ...params, declarationKey: "new-alert", failureAlert },
        { ...params, failureAlert: { to: "333333333" } },
        { ...params, failureAlert: { ...failureAlert, accountId: "other" } },
        { ...params, failureAlert: { ...failureAlert, threadId: 42 } },
        { ...params, failureAlert: { ...failureAlert, channel: "discord" } },
      ]) {
        expectResponseError(await invoke("cron.add", request), failureAlertChannelError);
      }
      expect(await loadCronStore(storePath)).toStrictEqual(saved);
      expectCronReply(
        await invoke("cron.add", { ...params, enabled: false }),
        expect.objectContaining({ updated: true }),
      );
      expectResponseError(
        await invoke("cron.add", { ...params, enabled: true }),
        failureAlertChannelError,
      );
      expectResponseError(
        await invoke("cron.add", { ...full, enabled: true }),
        failureAlertChannelError,
      );
      cron.stop();
      resumed = open();
      await resumed.start();
      expect(await resumed.readJob(job.id)).toMatchObject({
        enabled: false,
        payload,
        failureAlert,
      });
      await resumed.run(job.id, "force");
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ channel: "last", to: "222222222" }),
      );
    } finally {
      cron.stop();
      resumed?.stop();
    }
  });

  it("validates the retained channel before rearming an enabled but exhausted stream", async () => {
    setRuntimeConfig(slackConfig());
    const { cron, storePath, invoke } = await storedCronGateway(() =>
      Object.keys(getRuntimeConfig().channels ?? {}),
    );
    const schedule = { kind: "stream" as const, command: ["fixture-watcher-command"] };
    const delivery = { mode: "announce", channel: "slack", to: "channel:C123" } as const;
    const failureAlert = { channel: "telegram", to: "123" };
    const job = createCronJob({
      agentId: "main",
      declarationKey: "exhausted-report",
      enabled: true,
      schedule,
      delivery,
      failureAlert,
      state: { streamRestartExhausted: true, streamConsecutiveFailures: 5 },
    });
    const { enabled: _enabled, ...params } = agentTurnCronParams({
      agentId: job.agentId,
      declarationKey: job.declarationKey,
      schedule,
      delivery,
      payload: { ...job.payload, message: "Revised stream prompt" },
      failureAlert: { after: 2 },
    });
    try {
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      expectCronReply(await invoke("cron.add", params), expect.objectContaining({ updated: true }));
      const before = await loadCronStore(storePath);
      expect(before.jobs).toMatchObject([
        { id: job.id, enabled: true, failureAlert, state: job.state },
      ]);
      const rearm = { ...params, enabled: true };
      expectResponseError(await invoke("cron.add", rearm), failureAlertChannelError);
      expect(await loadCronStore(storePath)).toStrictEqual(before);
      setRuntimeConfig(telegramSlackConfig());
      expectCronReply(await invoke("cron.add", rearm), expect.objectContaining({ updated: true }));
      const restored = expectDefined((await loadCronStore(storePath)).jobs[0], "rearmed stream");
      expect(restored).toMatchObject({
        id: job.id,
        enabled: true,
        failureAlert,
        state: { streamConsecutiveFailures: 0 },
      });
      expect(restored.state.streamRestartExhausted).toBeUndefined();
    } finally {
      cron.stop();
    }
  });

  it.each([{ channel: "slack", to: "channel:C456" }, undefined, false] as const)(
    "rejects an unavailable requested channel before editing a keyed Slack job with saved alert %j",
    async (savedAlert) => {
      setRuntimeConfig(slackConfig());
      const { cron, storePath, invoke } = await storedCronGateway(() => ["slack"]);
      const params = agentTurnCronParams({
        agentId: "main",
        declarationKey: "standalone-request",
        delivery: { mode: "announce", channel: "slack", to: "channel:C123" },
      });
      try {
        expectCronReply(
          await invoke(
            "cron.add",
            savedAlert === undefined ? params : { ...params, failureAlert: savedAlert },
          ),
          expect.objectContaining({ created: true }),
        );
        const before = await loadCronStore(storePath);
        const payload = { ...params.payload, message: "Do not save this edit" };
        for (const failureAlert of [{ channel: "telegram", to: "123" }, { to: "telegram:123" }]) {
          expectResponseError(
            await invoke("cron.add", { ...params, payload, failureAlert }),
            failureAlertChannelError,
          );
        }
        expectResponseError(
          await invoke("cron.add", {
            ...params,
            payload,
            failureAlert: { channel: "slack", to: "telegram:123" },
          }),
          { code: "INVALID_REQUEST", messageIncludes: "belongs to telegram, not slack" },
        );
        expect(await loadCronStore(storePath)).toStrictEqual(before);
      } finally {
        cron.stop();
      }
    },
  );

  it("validates an alert whose recipient changes when a keyed report moves to another channel", async () => {
    setRuntimeConfig(telegramSlackConfig());
    const { cron, storePath, invoke } = await storedCronGateway(() =>
      Object.keys(getRuntimeConfig().channels ?? {}),
    );
    const params = agentTurnCronParams({ agentId: "main", declarationKey: "inherited-recipient" });
    const delivery = { mode: "announce", channel: "telegram", to: "123" };
    const failureAlert = { channel: "telegram" };
    try {
      expectCronReply(
        await invoke("cron.add", { ...params, delivery, failureAlert }),
        expect.objectContaining({ created: true }),
      );
      setRuntimeConfig(slackConfig());
      expectResponseError(
        await invoke("cron.add", {
          ...params,
          delivery: { mode: "announce", channel: "slack", to: "channel:C123" },
        }),
        failureAlertChannelError,
      );
      expect((await loadCronStore(storePath)).jobs).toMatchObject([{ delivery, failureAlert }]);
    } finally {
      cron.stop();
    }
  });

  it("validates a redeclared report against its retained job alert instead of a bare global recipient", async () => {
    setRuntimeConfig({ ...telegramSlackConfig(), cron: { failureAlert: { to: "456" } } });
    const { cron, storePath, invoke } = await storedCronGateway();
    const params = agentTurnCronParams({
      agentId: "main",
      enabled: false,
      declarationKey: "retained-alert",
      delivery: { mode: "none" },
    });
    const failureAlert = { channel: "telegram", to: "123" };
    try {
      expectResponseError(await invoke("cron.add", params), failureAlertChannelError);
      expectCronReply(
        await invoke("cron.add", { ...params, failureAlert }),
        expect.objectContaining({ created: true }),
      );
      expectCronReply(
        await invoke("cron.add", params),
        expect.objectContaining({ created: false, updated: false }),
      );
      expect((await loadCronStore(storePath)).jobs).toMatchObject([{ failureAlert }]);
    } finally {
      cron.stop();
    }
  });

  it.each([
    ["telegram", "-1002222222222"],
    ["last", "-1002222222222"],
    ["last", "telegram:-1002222222222"],
  ] as const)(
    "converges a manually pinned %s failure recipient %s to the declared report",
    async (channel, to) => {
      setRuntimeConfig(telegramSlackConfig());
      const { cron, storePath, invoke } = await storedCronGateway();
      const report = {
        mode: "announce",
        channel: "telegram",
        to: "-1001111111111",
        threadId: 33,
      } as const;
      const declare = (failureDestination: CronDelivery["failureDestination"]) =>
        invoke(
          "cron.add",
          agentTurnCronParams({
            agentId: "main",
            enabled: false,
            declarationKey: "manual-pin",
            delivery: { ...report, failureDestination },
          }),
        );
      try {
        const pin = { mode: "announce", channel, to, threadId: 41, accountId: "other" } as const;
        expectCronReply(await declare(pin), expect.objectContaining({ created: true }));
        const original = expectDefined((await loadCronStore(storePath)).jobs[0], "manual pin");
        expect(original.delivery?.failureDestination).toStrictEqual(pin);
        for (const updated of [true, false]) {
          expectCronReply(
            await declare(nestedAnnouncement),
            expect.objectContaining({ created: false, updated }),
          );
          const { jobs } = await loadCronStore(storePath);
          expect(jobs).toHaveLength(1);
          expect(jobs[0]?.id).toBe(original.id);
          expect(jobs[0]?.createdAtMs).toBe(original.createdAtMs);
          expect(jobs[0]?.delivery).toStrictEqual({
            ...report,
            failureDestination: nestedAnnouncement,
          });
        }
      } finally {
        cron.stop();
      }
    },
  );

  it.each([
    [false, false, "default"],
    [true, false, "default"],
    [false, true, "default"],
    [true, true, "default"],
    [true, true, "embedded"],
    [false, true, "matching-channel"],
    [true, true, "plain"],
    [false, true, "inherited"],
    [true, true, "alert-account"],
  ] as const)(
    "saves the selected report during an operator edit (payload=%s, clear topic=%s, report=%s)",
    async (changePayload, clearTopic, report) => {
      const chat = "-1001111111111";
      const target = "-1001111111111:topic:33";
      const cfg = telegramSlackConfig();
      const named = report === "alert-account";
      if (named && cfg.channels) {
        cfg.channels.telegram = {
          accounts: { reports: { botToken: "test-reports" }, alerts: { botToken: "test-alerts" } },
        };
      }
      setRuntimeConfig({
        ...cfg,
        cron: {
          delivery: { channel: "telegram", to: target },
          failureAlert: named
            ? { accountId: "alerts" }
            : report === "inherited"
              ? undefined
              : { mode: "webhook", to: "https://example.test/global" },
        },
      });
      const { cron, storePath, invoke, open } = await storedCronGateway();
      let reopened: CronService | undefined;
      try {
        const original = await cron.add(
          createCronJob({
            agentId: "main",
            enabled: false,
            delivery: {
              mode: "announce",
              ...(report === "default" || report === "inherited"
                ? {}
                : { channel: "telegram", to: report === "plain" ? chat : target }),
              ...(named ? { accountId: "reports" } : {}),
              failureDestination: { mode: "webhook", to: "https://example.test/old" },
            },
          }),
        );
        const payload = { kind: "agentTurn", message: "Changed prompt", toolsAllow: ["read"] };
        const response = await invoke("cron.update", {
          id: original.id,
          patch: {
            ...(changePayload ? { payload } : {}),
            delivery: {
              failureDestination: {
                mode: "announce",
                ...(report === "matching-channel" ? { channel: "telegram" } : { to: null }),
                ...(clearTopic ? { threadId: null } : {}),
              },
            },
          },
        });
        expectCronReply(response, expect.objectContaining({ id: original.id }));
        const saved = expectDefined((await loadCronStore(storePath)).jobs[0], "saved switch");
        expect(saved.delivery?.failureDestination).toStrictEqual(
          report === "plain"
            ? { mode: "announce", to: undefined, threadId: undefined }
            : {
                mode: "announce",
                channel: "telegram",
                accountId: named ? "alerts" : "default",
                to: clearTopic ? chat : target,
                threadId: clearTopic ? undefined : 33,
              },
        );
        cron.stop();
        reopened = open();
        await reopened.start();
        const reloaded = expectDefined(await reopened.readJob(original.id), "reloaded switch");
        const route = expectDefined(
          resolveFailureAlert(
            { deps: { cronConfig: getRuntimeConfig().cron, defaultAgentId: "main" } },
            reloaded,
          ),
          "effective failure route",
        );
        const targetRoute = await resolveDeliveryTarget(getRuntimeConfig(), "main", route, {
          dryRun: true,
          inheritSessionThread: false,
        });
        expect(targetRoute).toMatchObject({
          ok: true,
          channel: "telegram",
          to: clearTopic ? chat : target,
          threadId: clearTopic ? undefined : 33,
        });
        if (named) {
          expect(targetRoute).toMatchObject({ accountId: "alerts" });
          expect(reloaded.delivery?.accountId).toBe("reports");
        }
        expect(saved.payload).toMatchObject(changePayload ? payload : original.payload);
        expect(saved.scheduledToolPolicy).toStrictEqual(original.scheduledToolPolicy);
      } finally {
        (reopened ?? cron).stop();
      }
    },
  );

  it.each(["cron.add", "cron.update"] as const)(
    "keeps the automatic %s selection private until a matching manual pin replaces it",
    async (method) => {
      const report = { channel: "telegram", to: "-1001111111111", threadId: 33 };
      const config = {
        ...telegramSlackConfig(),
        cron: {
          delivery: report,
          failureAlert: { mode: "webhook" as const, to: "https://example.test/global" },
        },
      };
      setRuntimeConfig(config);
      const { cron, storePath, invoke } = await storedCronGateway(() =>
        Object.keys(getRuntimeConfig().channels ?? {}),
      );
      const { enabled: _enabled, ...params } = agentTurnCronParams({
        agentId: "main",
        declarationKey: "remember-chat",
      });
      const declare = (failureDestination: CronDelivery["failureDestination"]) =>
        invoke("cron.add", {
          ...params,
          ...(failureDestination?.mode === "webhook" ? { enabled: false } : {}),
          delivery: { mode: "announce", failureDestination },
        });
      const readSaved = async () =>
        expectDefined((await loadCronStore(storePath)).jobs[0], "saved selection");
      try {
        expectCronReply(
          await declare({ mode: "webhook", to: "https://example.test/old" }),
          expect.objectContaining({ created: true }),
        );
        const original = await readSaved();
        expect(original.failureDeliveryIntent).toBeUndefined();
        const response =
          method === "cron.add"
            ? await declare(nestedAnnouncement)
            : await invoke("cron.update", {
                id: original.id,
                patch: { delivery: { failureDestination: nestedAnnouncement } },
              });
        expectCronReply(
          response,
          expect.objectContaining(method === "cron.add" ? { updated: true } : { id: original.id }),
        );
        const selected = await readSaved();
        expect(selected.failureDeliveryIntent).toMatch(/^sha256:[\w-]{43}$/);
        expect(JSON.stringify(response.mock.calls[0]?.[1])).not.toContain("failureDeliveryIntent");
        const pin = expectDefined(selected.delivery?.failureDestination, "selected Telegram chat");
        expect(pin).toMatchObject({ mode: "announce", channel: "telegram", threadId: 33 });
        expectCronReply(
          await invoke("cron.update", {
            id: original.id,
            patch: { delivery: { failureDestination: nestedAnnouncement } },
          }),
          expect.objectContaining({ id: original.id }),
        );
        expect((await readSaved()).failureDeliveryIntent).toBe(selected.failureDeliveryIntent);
        config.cron.delivery = { channel: "slack", to: "channel:C999", threadId: 88 };
        expectCronReply(
          await declare(nestedAnnouncement),
          expect.objectContaining({ updated: false }),
        );
        expect(await readSaved()).toMatchObject({ enabled: false, delivery: selected.delivery });
        const manual =
          method === "cron.add"
            ? await declare(pin)
            : await invoke("cron.update", {
                id: original.id,
                patch: { delivery: { failureDestination: pin } },
              });
        expectCronReply(
          manual,
          expect.objectContaining(method === "cron.add" ? { updated: true } : { id: original.id }),
        );
        const pinned = await readSaved();
        expect(pinned.failureDeliveryIntent).toBeUndefined();
        expect(pinned.delivery).toStrictEqual(selected.delivery);
        expect(resolveCronJobGrantDefinitionRevision(pinned)).toBe(
          resolveCronJobGrantDefinitionRevision(selected),
        );
        expect(resolveCronJobConfigRevision(pinned)).toBe(resolveCronJobConfigRevision(selected));
        Object.assign(config, slackConfig());
        expectResponseError(await declare(pin), {
          code: "INVALID_REQUEST",
          messageIncludes: "delivery.failureDestination.channel",
        });
        Object.assign(config, telegramSlackConfig());
        const forged = { failureDeliveryIntent: selected.failureDeliveryIntent };
        for (const patch of [forged, { delivery: { failureDestination: { ...pin, ...forged } } }]) {
          expectResponseError(await invoke("cron.update", { id: original.id, patch }), {
            code: "INVALID_REQUEST",
          });
        }
        expectCronReply(
          await declare(nestedAnnouncement),
          expect.objectContaining({ updated: true }),
        );
        expect((await readSaved()).delivery?.failureDestination).toMatchObject({
          channel: "slack",
          to: "channel:C999",
          threadId: 88,
        });
      } finally {
        cron.stop();
      }
    },
  );

  it("validates the saved declaration after replacing its only failure webhook URL", async () => {
    setRuntimeConfig({
      ...telegramSlackConfig(),
      cron: { failureAlert: { mode: "webhook", channel: "discord" } },
    });
    const { cron, storePath, invoke } = await storedCronGateway();
    const report = { mode: "announce", channel: "telegram", to: "123", threadId: 33 } as const;
    const declare = (failureDestination: CronDelivery["failureDestination"]) =>
      invoke(
        "cron.add",
        agentTurnCronParams({
          agentId: "main",
          enabled: false,
          declarationKey: "failure-route",
          delivery: { ...report, failureDestination },
        }),
      );
    try {
      expectResponseError(await declare(nestedAnnouncement), {
        code: "INVALID_REQUEST",
        messageIncludes: "delivery.failureDestination.channel must be one of",
      });
      expect((await loadCronStore(storePath)).jobs).toHaveLength(0);
      expectCronReply(
        await declare({ mode: "webhook", to: "https://example.test/alerts" }),
        expect.objectContaining({ created: true }),
      );
      const original = expectDefined((await loadCronStore(storePath)).jobs[0], "original job");
      for (const updated of [true, false]) {
        expectCronReply(
          await declare(nestedAnnouncement),
          expect.objectContaining({ created: false, updated }),
        );
        const { jobs } = await loadCronStore(storePath);
        expect(jobs).toHaveLength(1);
        expect(jobs[0]?.id).toBe(original.id);
        expect(jobs[0]?.delivery?.failureDestination).toStrictEqual({
          ...report,
          to: "123:topic:33",
          accountId: "default",
        });
      }
    } finally {
      cron.stop();
    }
  });

  it.each([
    [undefined, undefined],
    [undefined, nestedAnnouncement],
    ["agent:main:telegram:direct:123", undefined],
    ["agent:main:telegram:direct:123", nestedAnnouncement],
  ] as const)(
    "persists last-channel reports only with session %s and nested route %j",
    async (sessionKey, failureDestination) => {
      setRuntimeConfig(telegramSlackConfig());
      const { cron, storePath, invoke } = await storedCronGateway();
      const delivery = {
        mode: "announce" as const,
        to: "123",
        ...(failureDestination ? { failureDestination } : {}),
      };
      try {
        const added = await invoke(
          "cron.add",
          agentTurnCronParams({ enabled: false, sessionKey, delivery }),
        );
        const jobs = (await loadCronStore(storePath)).jobs;
        if (sessionKey) {
          expectCronReply(
            added,
            expect.objectContaining({ sessionKey, delivery: expect.objectContaining(delivery) }),
          );
          expect(jobs).toHaveLength(1);
        } else {
          expectResponseError(added, {
            code: "INVALID_REQUEST",
            messageIncludes: "cron announce delivery requires an explicit channel",
          });
          expect(jobs).toHaveLength(0);
        }
        const job = sessionKey
          ? expectDefined(jobs[0], "saved report")
          : await cron.add(
              createCronJob({
                enabled: false,
                delivery: { mode: "announce", channel: "telegram", to: "456" },
              }),
            );
        const updatedDelivery = { ...delivery, channel: null, to: "789" };
        const updated = await invoke("cron.update", {
          id: job.id,
          patch: { delivery: updatedDelivery },
        });
        const stored = expectDefined((await loadCronStore(storePath)).jobs[0], "stored report");
        if (sessionKey) {
          expectCronReply(updated, expect.objectContaining({ id: job.id }));
          expect(stored.delivery).toMatchObject({ mode: "announce", to: "789" });
          expect(stored.delivery?.channel).toBeUndefined();
          expect(stored.delivery?.failureDestination).toEqual(failureDestination);
        } else {
          expectResponseError(updated, {
            code: "INVALID_REQUEST",
            messageIncludes: "cron announce delivery requires an explicit channel",
          });
          expect(stored.delivery).toEqual(job.delivery);
        }
      } finally {
        cron.stop();
      }
    },
  );

  failureAlertAddRejected(
    "still validates an unconfigured inherited report channel",
    agentTurnCronParams(),
    { ...telegramSlackConfig(), cron: { delivery: { channel: "discord", to: "user:123" } } },
  );

  it("allows a mode-only failure destination through the creating agent's saved owner conversation", async () => {
    setRuntimeConfig(telegramSlackConfig());
    const sessionKey = "agent:main:conversation";
    loadGatewaySessionEntry.mockReturnValue({
      canonicalKey: sessionKey,
      entry: { sessionId: "creating-session" },
    });
    const { context, respond } = await invokeCron(
      "cron.add",
      agentTurnCronParams({
        delivery: { mode: "none", failureDestination: nestedAnnouncement },
      }),
      { client: callerClient("main", undefined, sessionKey) },
    );
    expectCronSuccess(respond);
    expect(context.cron.add).toHaveBeenCalledWith(
      expect.objectContaining({ owner: expect.objectContaining({ sessionKey }) }),
      expect.objectContaining({
        sourceConversation: {
          sessionKey,
          sessionId: "creating-session",
          lifecycleRevision: undefined,
        },
      }),
    );
  });

  it("still rejects an ambiguous nested recipient with multiple configured channels", async () => {
    setRuntimeConfig(telegramSlackConfig());
    const { context, respond } = await invokeCronUpdate(
      {
        id: "cron-1",
        patch: { delivery: { failureDestination: { mode: "announce", to: "456" } } },
      },
      createRoutedCronJob("telegram", "123"),
    );
    expect(context.cron.update).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "delivery.failureDestination.channel",
    });
  });

  failureAlertUpdateAccepted(
    "keeps a job alert ahead of an unconfigured agent channel when editing a nested topic",
    { delivery: { failureDestination: { mode: "announce", threadId: 41 } } },
    createCronJob({
      agentId: "main",
      delivery: { mode: "announce", channel: "telegram", to: "123" },
      failureAlert: { channel: "telegram", to: "456" },
    }),
    {
      ...telegramSlackConfig(),
      cron: { agents: { main: { failureAlert: { channel: "discord", to: "channel:987" } } } },
    },
  );

  failureAlertUpdateAccepted(
    "allows failure-topic edits through the saved conversation while reports are muted",
    { delivery: { failureDestination: { threadId: 41 } } },
    createCronJob({
      agentId: "main",
      sessionKey: "agent:main:telegram:direct:123",
      delivery: {
        mode: "none",
        channel: "telegram",
        to: "123",
        failureDestination: { accountId: "alerts", threadId: 33 },
      },
    }),
  );

  it("rejects a mode-only alert that would borrow a muted report channel", async () => {
    setRuntimeConfig(telegramSlackConfig());
    const { context, respond } = await invokeCronUpdate(
      { id: "cron-1", patch: { delivery: { failureDestination: nestedAnnouncement } } },
      createCronJob({
        delivery: {
          mode: "none",
          channel: "telegram",
          to: "123",
          failureDestination: { mode: "webhook", to: "https://example.test/notify" },
        },
      }),
    );
    expect(context.cron.update).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "delivery.failureDestination.channel",
    });
  });

  it.each([
    [{ bestEffort: true }, false, true],
    [{ failureDestination: { channel: "unconfigured-channel" } }, false, false],
    [{ bestEffort: true }, undefined, true],
  ] as const)(
    "validates only edited failure routes: %j, policy %s",
    async (delivery, failureAlert, accepted) => {
      setRuntimeConfig(telegramSlackConfig());
      const { context, respond } = await invokeCronUpdate(
        { id: "cron-1", patch: { delivery } },
        createCronJob({
          failureAlert,
          delivery: {
            mode: "none",
            channel: "telegram",
            to: "123",
            failureDestination: { mode: "announce", threadId: 41 },
          },
        }),
      );
      if (accepted) {
        expect(context.cron.update).toHaveBeenCalled();
        expectCronSuccess(respond);
      } else {
        expect(context.cron.update).not.toHaveBeenCalled();
        expectResponseError(respond, {
          code: "INVALID_REQUEST",
          messageIncludes: "delivery.failureDestination.channel",
        });
      }
    },
  );

  it.each([
    [{ to: "123" }, false],
    [{ to: "telegram:123" }, true],
    [{ channel: "last", to: "123" }, true],
  ] as const)(
    "requires a selected channel for inherited recipient %j",
    async (failureAlert, accepted) => {
      setRuntimeConfig({ ...telegramSlackConfig(), cron: { failureAlert } });
      const { context, respond } = await invokeCronAdd(
        agentTurnCronParams({
          delivery: { mode: "none", failureDestination: nestedAnnouncement },
        }),
      );
      if (accepted) {
        expect(context.cron.add).toHaveBeenCalled();
        expectCronSuccess(respond);
      } else {
        expect(context.cron.add).not.toHaveBeenCalled();
        expectResponseError(respond, {
          code: "INVALID_REQUEST",
          messageIncludes: "delivery.failureDestination.channel",
        });
      }
    },
  );

  failureAlertUpdateAccepted(
    "keeps muted report edits independent of globally disabled failure alerts",
    { delivery: { bestEffort: true } },
    createCronJob({
      delivery: {
        mode: "none",
        channel: "telegram",
        to: "123",
        failureDestination: { mode: "announce", threadId: 41 },
      },
    }),
    { ...telegramSlackConfig(), cron: { failureAlert: { enabled: false } } },
  );

  it.each([
    ["add", "job"],
    ["add", "global"],
    ["update", "job"],
    ["update", "global"],
  ] as const)(
    "validates the failure topic on %s while alerts are paused by %s",
    async (method, pausedBy) => {
      setRuntimeConfig({
        ...telegramSlackConfig(),
        ...(pausedBy === "global" ? { cron: { failureAlert: { enabled: false } } } : {}),
      });
      const definition = {
        delivery: {
          mode: "announce" as const,
          channel: "telegram",
          to: "123",
          failureDestination: { mode: "announce" as const, threadId: 41 },
        },
        ...(pausedBy === "job" ? { failureAlert: false as const } : {}),
      };
      const { context, respond } =
        method === "add"
          ? await invokeCronAdd(agentTurnCronParams(definition))
          : await invokeCronUpdate(
              { id: "cron-1", patch: { delivery: { failureDestination: { threadId: 42 } } } },
              createCronJob(definition),
            );
      expect(context.cron[method]).toHaveBeenCalled();
      expectCronSuccess(respond);
    },
  );

  it.each(["add", "update"] as const)(
    "rejects an unselected failure channel on %s when defaults replace the primary last selector",
    async (method) => {
      setRuntimeConfig({
        ...telegramSlackConfig(),
        cron: {
          delivery: { channel: "telegram", to: "123" },
          failureAlert: { to: "456" },
        },
      });
      const delivery = { mode: "announce", channel: "last" } as const;
      const { context, respond } =
        method === "add"
          ? await invokeCronAdd(
              agentTurnCronParams({
                delivery: { ...delivery, failureDestination: nestedAnnouncement },
              }),
            )
          : await invokeCronUpdate(
              { id: "cron-1", patch: { delivery: { failureDestination: nestedAnnouncement } } },
              createCronJob({ delivery }),
            );
      expect(context.cron[method]).not.toHaveBeenCalled();
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes: "delivery.failureDestination.channel",
      });
    },
  );

  it.each([
    ["job", undefined, false],
    ["global", undefined, false],
    ["job", "agent:main:telegram:direct:123", true],
  ] as const)(
    "checks the inherited channel when re-enabling %s alerts with session %s",
    async (pausedBy, sessionKey, accepted) => {
      setRuntimeConfig({
        ...telegramSlackConfig(),
        ...(pausedBy === "global" ? { cron: { failureAlert: { enabled: false } } } : {}),
      });
      const { context, respond } = await invokeCronUpdate(
        { id: "cron-1", patch: { failureAlert: {} } },
        createCronJob({
          sessionKey,
          ...(pausedBy === "job" ? { failureAlert: false } : {}),
          delivery: {
            mode: "none",
            channel: "telegram",
            to: "123",
            failureDestination: nestedAnnouncement,
          },
        }),
      );
      if (accepted) {
        expect(context.cron.update).toHaveBeenCalled();
        expectCronSuccess(respond);
      } else {
        expect(context.cron.update).not.toHaveBeenCalled();
        expectResponseError(respond, failureAlertChannelError);
      }
    },
  );

  it.each([
    ["456", false],
    ["telegram:456", true],
  ] as const)(
    "validates the failure channel introduced by an agent-only move to %s",
    async (to, accepted) => {
      setRuntimeConfig({
        ...telegramSlackConfig(),
        agents: { entries: { main: {}, other: {} } },
        cron: {
          agents: {
            main: { failureAlert: { channel: "telegram", to: "123" } },
            other: { failureAlert: { to } },
          },
        },
      });
      const { context, respond } = await invokeCronUpdate(
        { id: "cron-1", patch: { agentId: "other" } },
        createCronJob({ agentId: "main", delivery: { mode: "none" } }),
      );
      if (accepted) {
        expect(context.cron.update).toHaveBeenCalled();
        expectCronSuccess(respond);
      } else {
        expect(context.cron.update).not.toHaveBeenCalled();
        expectResponseError(respond, failureAlertChannelError);
      }
    },
  );

  it.each([
    [{ enabled: true, after: 2 }, true],
    [{ enabled: true, after: 2, to: "123" }, false],
    [{ enabled: true, after: 2, to: "telegram:123" }, true],
  ] as const)(
    "distinguishes main-reminder policy from an explicit failure recipient: %j",
    async (failureAlert, accepted) => {
      setRuntimeConfig({ ...telegramSlackConfig(), cron: { failureAlert } });
      const { context, respond } = await invokeCronAdd(
        agentTurnCronParams({
          sessionTarget: "main",
          payload: { kind: "systemEvent", text: "Reminder" },
        }),
      );
      if (accepted) {
        expect(context.cron.add).toHaveBeenCalled();
        expectCronSuccess(respond);
      } else {
        expect(context.cron.add).not.toHaveBeenCalled();
        expectResponseError(respond, failureAlertChannelError);
      }
    },
  );

  it.each([
    ["123", false],
    ["telegram:123", true],
  ] as const)(
    "validates an agent move from explicit last to recipient %s",
    async (to, accepted) => {
      setRuntimeConfig({
        ...telegramSlackConfig(),
        agents: { entries: { main: {}, other: {} } },
        cron: {
          agents: {
            main: { failureAlert: { channel: "last", to: "123" } },
            other: { failureAlert: { to } },
          },
        },
      });
      const { context, respond } = await invokeCronUpdate(
        { id: "cron-1", patch: { agentId: "other" } },
        createCronJob({ agentId: "main", delivery: { mode: "none" } }),
      );
      if (accepted) {
        expect(context.cron.update).toHaveBeenCalled();
        expectCronSuccess(respond);
      } else {
        expect(context.cron.update).not.toHaveBeenCalled();
        expectResponseError(respond, failureAlertChannelError);
      }
    },
  );

  it("revalidates a failure route when an agent move loses the saved creator conversation", async () => {
    setRuntimeConfig({ ...telegramSlackConfig(), agents: { entries: { main: {}, other: {} } } });
    const current = {
      ...createCronJob({
        agentId: "main",
        failureAlert: {},
        delivery: { mode: "none", failureDestination: nestedAnnouncement },
      }),
      sourceConversation: {
        sessionKey: "agent:main:telegram:direct:123",
        sessionId: "saved-conversation",
      },
    };
    const { context, respond } = await invokeCronUpdate(
      { id: "cron-1", patch: { agentId: "other" } },
      current,
    );
    expect(context.cron.update).not.toHaveBeenCalled();
    expectResponseError(respond, failureAlertChannelError);
  });

  it.each(["global", "agent", "creator"] as const)(
    "keeps the implicit announce mode when re-enabling alerts with a %s report default",
    async (scope) => {
      const delivery = { channel: "telegram", to: "123" };
      setRuntimeConfig({
        ...telegramSlackConfig(),
        cron:
          scope === "global"
            ? { delivery }
            : scope === "agent"
              ? { agents: { main: { delivery } } }
              : { creators: { alice: { delivery } } },
      });
      const current: CronStoredJob = {
        ...createCronJob({ agentId: "main", delivery: undefined, failureAlert: false }),
        ...(scope === "creator"
          ? { createdActor: { type: "human", source: "profile", id: "alice" } as const }
          : {}),
      };
      const { context, respond } = await invokeCronUpdate(
        { id: "cron-1", patch: { failureAlert: { threadId: 41 } } },
        current,
      );
      expect(context.cron.update).toHaveBeenCalledWith(
        "cron-1",
        expect.objectContaining({ failureAlert: { threadId: 41 } }),
      );
      expectCronSuccess(respond);
    },
  );

  describe.each(["add", "update"] as const)("failure route validation on %s", (method) => {
    it.each([
      [{ threadId: 41 }, undefined, false],
      [{ accountId: "alerts" }, undefined, false],
      [{ threadId: 41 }, "agent:main:telegram:direct:123", true],
      [{ accountId: "alerts" }, "agent:main:telegram:direct:123", true],
      [{ threadId: 41, to: "telegram:123" }, undefined, true],
      [{ accountId: "alerts", to: "telegram:123" }, undefined, true],
    ] as const)(
      "validates %j using saved session %s",
      async (failureAlert, sessionKey, accepted) => {
        setRuntimeConfig(telegramSlackConfig());
        const definition = { agentId: "main", sessionKey, delivery: { mode: "none" as const } };
        const { context, respond } =
          method === "add"
            ? await invokeCronAdd(
                agentTurnCronParams({ ...definition, failureAlert: { after: 2, ...failureAlert } }),
              )
            : await invokeCronUpdate(
                { id: "cron-1", patch: { failureAlert } },
                createCronJob({ ...definition, failureAlert: { after: 2 } }),
              );
        if (accepted) {
          expect(context.cron[method]).toHaveBeenCalled();
          expectCronSuccess(respond);
        } else {
          expect(context.cron[method]).not.toHaveBeenCalled();
          expectResponseError(respond, failureAlertChannelError);
        }
      },
    );
  });

  const legacyWebhook = { mode: "webhook", to: "https//alerts.example.invalid/cron" } as const;
  failureAlertUpdateAccepted(
    "allows an editor to resend an unchanged legacy webhook when editing the description",
    { description: "New description", failureAlert: legacyWebhook },
    createCronJob({ failureAlert: legacyWebhook }),
  );

  failureAlertUpdateRejected(
    "validates an explicit failureAlert channel ahead of a global webhook on cron.update",
    { failureAlert: { channel: "C0EXAMPLE01", to: "https://example.invalid/hook" } },
    createCronJob(),
    globalFailureAlertConfig(telegramSlackConfig(), { enabled: true, mode: "webhook" }),
  );

  failureAlertAddRejected(
    "validates an explicit failureAlert channel ahead of a global webhook on cron.add",
    agentTurnCronParams({
      name: "inherited webhook alert",
      failureAlert: { channel: "C0EXAMPLE01", to: "https://example.invalid/hook" },
    }),
    globalFailureAlertConfig(slackConfig(), { enabled: true, mode: "webhook" }),
  );

  failureAlertUpdateAccepted(
    "does not revalidate a route-backed legacy channel for a threshold-only edit",
    { failureAlert: { after: 3 } },
    createRoutedCronJob("c0legacyinvalid", "123"),
  );

  it.each([
    {
      name: "provider-alias recipient",
      delivery: { mode: "announce", channel: "slack", to: "slack:C123" },
      alertTo: "tg:123",
    },
  ] as const)("lets a $name select its own alert channel", async ({ delivery, alertTo }) => {
    setRuntimeConfig(telegramSlackConfig());

    const { context, respond } = await invokeCronUpdate(
      { id: "cron-1", patch: { failureAlert: { to: alertTo } } },
      createCronJob({ delivery }),
    );

    expect(context.cron.update).toHaveBeenCalled();
    expectCronSuccess(respond);
  });

  failureAlertUpdateAccepted(
    "does not inherit a primary recipient for another explicit failure-alert channel",
    { failureAlert: { channel: "slack" } },
    createRoutedCronJob("telegram", "telegram:1"),
  );

  failureAlertAddRejected(
    "rejects an unconfigured inherited global failure-alert channel",
    agentTurnCronParams({
      delivery: { mode: "announce", channel: "telegram", to: "telegram:1" },
    }),
    globalFailureAlertConfig(telegramConfig(), {
      enabled: true,
      channel: "slack",
      to: "slack:C123",
    }),
  );

  const cliBackedModelRef = "anthropic/claude-sonnet-4-6";
  const embeddedModelRef = "anthropic/claude-opus-4-6";
  function cliBackedModelConfig(runtime = "claude-cli"): OpenClawConfig {
    return {
      agents: {
        ownership: "explicit",
        entries: { main: {} },
        defaults: {
          model: { primary: cliBackedModelRef, fallbacks: [] },
          models: {
            [cliBackedModelRef]: { agentRuntime: { id: runtime } },
            [embeddedModelRef]: { agentRuntime: { id: "openclaw" } },
          },
        },
      },
      models: {
        providers: {
          anthropic: {
            api: "anthropic-messages",
            baseUrl: "https://api.anthropic.com",
            apiKey: "synthetic-unused-model-key",
            models: ["claude-sonnet-4-6", "claude-opus-4-6"].map((id) =>
              modelDefinition(id, {
                name: `Synthetic ${id}`,
                reasoning: false,
                contextWindow: 200_000,
              }),
            ),
          },
        },
      },
    } as OpenClawConfig;
  }
  const cliModelPatch = (model: string) => ({
    payload: { kind: "agentTurn", message: "updated", model },
  });

  it("requires the account owner to write a personal fallback, but not to inherit it", async () => {
    const pin = `openai/test@personal:${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const payload = {
      kind: "agentTurn" as const,
      message: "hello",
      fallbacks: ["openai/shared", pin],
    };
    const added = await invokeCronAdd(agentTurnCronParams({ payload }));
    const updated = await invokeCronUpdate({ id: "cron-1", patch: { payload } }, createCronJob());
    for (const { respond } of [added, updated]) {
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes: "authorized connection",
      });
    }
    expect(added.context.cron.add).not.toHaveBeenCalled();
    expect(updated.context.cron.update).not.toHaveBeenCalled();

    const inherited = await invokeCronUpdate(
      { id: "cron-1", patch: { description: "New description" } },
      createCronJob({ payload }),
    );
    expectCronSuccess(inherited.respond);
    expect(inherited.context.committedUpdates[0]?.patch).not.toHaveProperty("payload");
  });

  it("accepts a CLI-backed model with a selected profile on cron.update", async () => {
    setRuntimeConfig(cliBackedModelConfig());

    const accepted = await invokeCronUpdate(
      { id: "cron-1", patch: cliModelPatch(`${cliBackedModelRef}@selected-profile`) },
      createCronJob(),
    );
    expect(accepted.context.cron.update).toHaveBeenCalled();
    expectCronSuccess(accepted.respond);
  });

  it.each([false, true])(
    "keeps a model-only reminder account edit as a system event (pinned: %s)",
    async (pinned) => {
      const model = `anthropic/claude-opus-4-6${pinned ? "@selected-profile" : ""}`;
      const { context, respond } = await invokeCronUpdate(
        { id: "cron-1", patch: { payload: { kind: "agentTurn", model } } },
        createCronJob({
          sessionTarget: "main",
          payload: { kind: "systemEvent", text: "remind me" },
        }),
      );
      if (pinned) {
        expect(context.cron.update).not.toHaveBeenCalled();
        expectResponseError(respond, {
          code: "INVALID_REQUEST",
          messageIncludes: "A system event uses its main session’s model and account.",
        });
      } else {
        expectCronSuccess(respond);
        expect(context.cron.updateWithPrecondition).toHaveBeenCalledWith(
          "cron-1",
          {},
          expect.any(Function),
          expect.objectContaining({ inferenceBinding: null }),
        );
      }
    },
  );

  it("accepts provider-prefixed announce targets when delivery.channel uses a channel alias", async () => {
    setRuntimeConfig(msteamsConfig());

    for (const to of ["teams:19:meeting_abc@thread.tacv2", "msteams:19:meeting_abc@thread.tacv2"]) {
      const { context, respond } = await invokeCronAdd(
        agentTurnCronParams({
          name: `aliased announce add ${to}`,
          delivery: {
            mode: "announce",
            channel: "teams",
            to,
          },
        }),
      );

      expect(context.cron.add).toHaveBeenCalled();
      expectCronSuccess(respond);
    }
  });

  it.each([
    {
      name: "bare target returns to last",
      config: telegramSlackConfig(),
      current: { mode: "announce", channel: "telegram", to: "123" },
      patch: { channel: null },
      messageIncludes: undefined,
    },
    {
      name: "explicitly disabled account",
      config: telegramDisabledAccountConfig(),
      current: { mode: "announce", channel: "telegram", to: "telegram:123456" },
      patch: { accountId: "retired" },
      messageIncludes: "delivery.accountId",
    },
  ] satisfies Array<{
    name: string;
    config: OpenClawConfig;
    current: CronDelivery;
    patch: Record<string, unknown>;
    messageIncludes?: string;
  }>)(
    "validates merged delivery when $name",
    async ({ config, current, patch, messageIncludes }) => {
      setRuntimeConfig(config);
      const { context, respond } = await invokeCronUpdate(
        { id: "cron-1", patch: { delivery: patch } },
        createCronJob({ delivery: current }),
      );
      if (messageIncludes) {
        expect(context.cron.update).not.toHaveBeenCalled();
        expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes });
      } else {
        expect(context.cron.update).toHaveBeenCalled();
        expectCronSuccess(respond);
      }
    },
  );

  it("rejects blank delivery.completionDestination.to patches before normalization", async () => {
    const delivery = { completionDestination: { mode: "webhook", to: " " } };
    const { context, respond } = await invokeCronUpdate(
      { id: "cron-1", patch: { delivery } },
      createCronJob({ delivery: { mode: "announce" } }),
    );
    expect(context.cron.update).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "delivery.completionDestination.to must be a non-empty string",
    });
  });

  it.each(["add", "update"] as const)(
    "classifies cron.%s parse errors as INVALID_REQUEST (#74066)",
    async (method) => {
      const context = createCronContext(createCronJob());
      context.cron[method].mockRejectedValueOnce(
        method === "add"
          ? new TypeError("CronPattern: Expected 5 or 6 fields")
          : new RangeError("CronPattern: Value out of range (99)"),
      );
      const { respond } = await invokeCron(
        `cron.${method}`,
        method === "add"
          ? agentTurnCronParams({
              name: "bad-cron",
              schedule: { kind: "cron", expr: "not-a-cron-expr" },
              payload: { kind: "agentTurn", message: "ping" },
            })
          : { id: "cron-1", patch: { schedule: { kind: "cron", expr: "99 * * * *" } } },
        { context },
      );
      expectInvalidCronPatternError(respond);
    },
  );

  it("keeps malformed cron.run params classified as invalid params", async () => {
    const { context, respond } = await invokeCron("cron.run", { id: 42 });

    expect(context.cron.readJob).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "invalid cron.run params",
    });
    expect(requireRecord(respond.mock.calls[0]?.[2], "response error").details).toBeUndefined();
  });

  registerCronRunWaitTests({ handlers: cronHandlers, getRuntimeConfig });

  it.each([
    { caller: "allowed", releasesOutcome: true },
    { caller: "revoked during the history read", releasesOutcome: false },
  ])("returns the finished run only to a caller still $caller", async ({ releasesOutcome }) => {
    const context = createCronContext(createCronJob({ id: "cron-1", agentId: "ops" }));
    context.cron.waitForManualRun.mockResolvedValueOnce(true);
    let authorized = true;
    cronRunRecordsOverride.mockImplementation(async () => {
      authorized = releasesOutcome;
      return [
        {
          id: "cron-1-history",
          jobId: "cron-1",
          runId: "run-1",
          agentId: "ops",
          createdAt: 1,
          startedAt: 1,
          endedAt: 1,
          status: "succeeded",
          detail: cronRunLogEntryToDetail(
            { jobId: "cron-1", runId: "run-1", action: "finished", status: "ok", ts: 1 },
            { storeKey: cronStoreKey(context.cronStorePath) },
          ),
        },
      ];
    });

    const { respond } = await invokeCron(
      "cron.run",
      { id: "cron-1", waitTimeoutMs: 60_000 },
      { context, client: callerClient("ops"), hasCurrentClientAuthority: () => authorized },
    );

    const ack = {
      ok: true,
      enqueued: true,
      runId: "run-1",
      processInstanceId: getGatewayProcessInstanceId(),
    };
    expectCronReply(
      respond,
      releasesOutcome
        ? { ...ack, run: expect.objectContaining({ runId: "run-1", status: "ok" }) }
        : ack,
    );
  });

  it("rejects cron.run before enqueue when the Gateway process changed after preflight", async () => {
    const context = createCronContext(createCronJob({ id: "cron-1", agentId: "ops" }));

    const { respond } = await invokeCron(
      "cron.run",
      { id: "cron-1", expectedProcessInstanceId: "stale-process" },
      { context, client: callerClient("ops") },
    );

    expect(context.cron.enqueueRun).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "Gateway process changed after preflight",
    });
  });

  it("rejects caller-scoped cron.runs all-scope history", async () => {
    const context = createCronContext(createCronJob({ id: "cron-1", agentId: "ops" }));

    const { respond } = await invokeCron(
      "cron.runs",
      { scope: "all" },
      { context, client: callerClient("ops") },
    );

    expect(context.cron.list).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "scope all is not allowed by caller scope",
    });
  });

  function retainedRunRecords(storePath: string): CronRunRecord[] {
    return [
      {
        id: "retained-run",
        jobId: "cron-1",
        agentId: "ops",
        createdAt: 1,
        status: "succeeded",
        detail: { kind: "cron-run", storeKey: cronStoreKey(storePath), status: "ok" },
      },
    ];
  }

  it.each([
    { scope: "job", phase: "candidate" },
    { scope: "all", phase: "candidate" },
    { scope: "job", phase: "detail" },
    { scope: "all", phase: "detail" },
  ] as const)(
    "withholds $scope history when client authority closes during the $phase read",
    async ({ scope, phase }) => {
      const context = createCronContext(createCronJob({ id: "cron-1", agentId: "ops" }));
      const respond = vi.fn();
      let current = true;
      const records = retainedRunRecords(context.cronStorePath);
      cronRunRecordsOverride.mockImplementation(async () => {
        current = phase !== "candidate";
        return records;
      });
      cronRunDetailsOverride.mockImplementation(async () => {
        current = false;
        return records;
      });

      await expect(
        invokeCron("cron.runs", scope === "job" ? { id: "cron-1" } : { scope }, {
          context,
          respond,
          hasCurrentClientAuthority: () => current,
        }),
      ).rejects.toThrow("Cron history authority closed");
      expect(respond).not.toHaveBeenCalled();
    },
  );

  it.each(["candidate", "detail"] as const)(
    "rechecks the scoped job after reading history %s",
    async (phase) => {
      const context = createCronContext(createCronJob({ id: "cron-1", agentId: "ops" }));
      const records = retainedRunRecords(context.cronStorePath);
      cronRunRecordsOverride.mockImplementation(async () => {
        if (phase === "candidate") {
          context.cron.getJob.mockReturnValue(undefined);
        }
        return records;
      });
      cronRunDetailsOverride.mockImplementation(async () => {
        context.cron.getJob.mockReturnValue(undefined);
        return records;
      });

      const { respond } = await invokeCron(
        "cron.runs",
        { id: "cron-1" },
        {
          context,
          client: callerClient("ops"),
        },
      );
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes: "Automation not found",
      });
    },
  );

  it("does not widen a whitespace-only cron.runs selector to all history", async () => {
    const { context, respond } = await invokeCron("cron.runs", { id: "   " });

    expect(context.cron.list).not.toHaveBeenCalled();
    expect(context.cron.readJob).not.toHaveBeenCalled();
    expectResponseError(respond, {
      code: "INVALID_REQUEST",
      messageIncludes: "invalid cron.runs params: missing id",
    });
  });

  it("re-throws non-parse errors from cron.add instead of masking as INVALID_REQUEST", async () => {
    const context = createCronContext();
    context.cron.add.mockRejectedValueOnce(new Error("DB write failed"));
    const respond = vi.fn();
    await expect(
      invokeCron(
        "cron.add",
        agentTurnCronParams({
          name: "db-fail",
          payload: { kind: "agentTurn", message: "ping" },
        }),
        { context, respond },
      ),
    ).rejects.toThrow("DB write failed");
    expect(respond).not.toHaveBeenCalled();
  });

  describe("wake", () => {
    beforeEach(() => {
      setRuntimeConfig({
        agents: {
          entries: { main: {}, ops: {}, "agent-123": {}, "agent-456": {} },
        },
      });
    });

    it("keeps untargeted role-free wakes independent of default-agent resolution", async () => {
      setRuntimeConfig({ agents: { ownership: "explicit", entries: { ops: {}, dev: {} } } });
      const context = createCronContext();
      context.cron.getDefaultAgentId.mockImplementation(() => {
        throw new Error("No default agent");
      });
      const { respond } = await invokeCron("wake", { mode: "now", text: "ping" }, { context });
      expect(context.cron.wake).toHaveBeenCalledOnce();
      expect(context.cron.getDefaultAgentId).not.toHaveBeenCalled();
      expect(respond).toHaveBeenCalledWith(true, { ok: true }, undefined);
    });

    it.each([
      {
        name: "matching explicit agent",
        params: {
          mode: "now",
          text: "ping",
          sessionKey: "agent:agent-456:discord:thread-xyz",
          agentId: "agent-456",
        },
        expected: {
          mode: "now",
          text: "ping",
          sessionKey: "agent:agent-456:discord:thread-xyz",
          agentId: "agent-456",
        },
      },
      {
        name: "blank session key",
        params: { mode: "now", text: "ping", sessionKey: "   " },
        expected: { mode: "now", text: "ping" },
      },
    ])("resolves wake target for $name", async ({ params, expected }) => {
      const { context, respond } = await invokeWake(params);
      expect(context.cron.wake).toHaveBeenCalledWith({
        ...expected,
        commitGuard: expect.any(Function),
      });
      expect(context.cron.prepareWake).toHaveBeenCalledOnce();
      expect(context.cron.prepareWake.mock.invocationCallOrder[0]).toBeLessThan(
        context.cron.wake.mock.invocationCallOrder[0]!,
      );
      expect(respond).toHaveBeenCalledWith(true, { ok: true }, undefined);
    });

    it.each([
      { name: "non-string sessionKey at schema", sessionKey: 42 },
      {
        name: "subagent sessionKey targets before enqueueing",
        sessionKey: "agent:main:subagent:worker",
      },
    ])("rejects $name", async ({ sessionKey }) => {
      const { context, respond } = await invokeWake({
        mode: "now",
        text: "ping",
        sessionKey,
      });
      expect(context.cron.wake).not.toHaveBeenCalled();
      expect(context.cron.prepareWake).not.toHaveBeenCalled();
      expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: "sessionKey" });
    });

    it("rejects a contradictory explicit agentId + agent-prefixed sessionKey pair", async () => {
      const { context, respond } = await invokeWake({
        mode: "now",
        text: "ping",
        sessionKey: "agent:agent-456:discord:thread-xyz",
        agentId: "ops",
      });
      expect(context.cron.wake).not.toHaveBeenCalled();
      expectResponseError(respond, {
        code: "INVALID_REQUEST",
        messageIncludes: "does not match session key agent",
      });
    });

    it.each([
      {
        name: "agentId",
        params: { agentId: "agent-456" },
        message: "wake agentId outside caller scope",
      },
      {
        name: "sessionKey",
        params: { sessionKey: "agent:agent-456:discord:thread-xyz" },
        message: "does not match session key agent",
      },
    ])("rejects a cross-agent $name for agent-runtime callers", async ({ params, message }) => {
      const { context, respond } = await invokeWake(
        { mode: "now", text: "ping", ...params },
        callerClient("agent-123"),
      );
      expect(context.cron.wake).not.toHaveBeenCalled();
      expectResponseError(respond, { code: "INVALID_REQUEST", messageIncludes: message });
    });
  });
});
