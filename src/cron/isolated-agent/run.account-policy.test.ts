import { basename, dirname, join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createDueIsolatedJob,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import "../../agents/test-helpers/fast-coding-tools.js";
import { getBundledChannelPlugin } from "../../channels/plugins/bundled.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createScheduledGatewayRunner } from "../../gateway/scheduled-run-gateway-context.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { admitScheduledOccurrence } from "../execution-context-admission.js";
import {
  readCronRunHistoryPageForTests,
  readCronRunRecordsForTests,
} from "../run-history.test-support.js";
import { stop } from "../service/ops-lifecycle.js";
import { list } from "../service/ops-read.js";
import { enqueueRun } from "../service/ops-run.js";
import { onTimer } from "../service/timer.test-support.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import { cronJobNeedsCreatorReauthorization } from "../tools-allow.js";
import type { CronEvent, CronStoredJob } from "../types.js";
import {
  getChannelPluginMock,
  loadRunCronIsolatedAgentTurn,
  makeCronSession,
  mockRunCronFallbackPassthrough,
  resetRunCronIsolatedAgentTurnHarness,
  resolveCronDeliveryPlanMock,
  resolveCronSessionMock,
  resolveDeliveryTargetMock,
  runEmbeddedAgentMock,
} from "./run.test-harness.js";

const fixtures = setupCronRegressionFixtures({ prefix: "cron-account-outcome-" });
const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

beforeEach(() => {
  vi.stubEnv("OPENCLAW_TEST_FAST", "1");
  resetRunCronIsolatedAgentTurnHarness();
  mockRunCronFallbackPassthrough();
  getChannelPluginMock.mockReturnValue({
    config: {
      listAccountIds: (cfg: OpenClawConfig) => [
        "default",
        ...Object.keys(cfg.channels?.whatsapp?.accounts ?? {}),
      ],
    },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetPluginRuntimeStateForTest();
});

type AccountCase = [
  name: string,
  accountId: string | undefined,
  toolsAllow: string[] | undefined,
  fails: boolean,
  options?: {
    manual?: boolean;
    channel?: string;
    local?: "routed" | "unrouted" | "ambiguous" | "remembered";
    controlUi?: "direct" | "group";
    privateTopic?: "at" | "every";
  },
];
it.each<AccountCase>([
  ["removed named account", "removed", ["read"], true],
  [
    "removed named account after manual invocation ends",
    "removed",
    ["read"],
    true,
    { manual: true },
  ],
  ["legacy accountless cap", undefined, ["read"], false],
  ["legacy capless job", undefined, undefined, false],
  ["intentional no-tool job", "work", [], false],
  ["configured DM account without delivery", "work", ["read"], false, { channel: "whatsapp" }],
  ["local DM account without a chat route", "work", ["read"], true, { local: "unrouted" }],
  ["local DM account with a chat route", "work", ["read"], false, { local: "routed" }],
  ["local DM account with ambiguous last channel", "work", ["read"], true, { local: "ambiguous" }],
  [
    "local DM account with remembered last channel",
    "work",
    ["read"],
    false,
    { local: "remembered" },
  ],
  ["Control UI named DM account", "work", ["read"], true, { controlUi: "direct" }],
  ["Control UI default DM account", "default", ["read"], false, { controlUi: "direct" }],
  ["Control UI named group account", "work", ["read"], false, { controlUi: "group" }],
  ["DM account with malformed creator origin", "work", ["read"], true, { channel: "" }],
  ["DM no-tool job with malformed creator origin", "work", [], true, { channel: "" }],
  [
    "private topic missing its creator channel for an account named network",
    "network",
    ["read"],
    true,
    { privateTopic: "at" },
  ],
  [
    "recurring private topic missing its creator channel",
    "work",
    ["read"],
    true,
    { privateTopic: "every" },
  ],
])(
  "records %s through scheduler and history",
  async (name, accountId, toolsAllow, fails, options = {}) => {
    const ownerSessionKey = options.privateTopic
      ? "agent:main:main:thread:report"
      : `agent:main:whatsapp:${options.channel !== undefined || options.local || options.controlUi === "direct" ? "direct:sender" : "group:team"}`;
    const { storePath } = fixtures.makeStorePath();
    const sessionRoot = join(dirname(storePath), basename(storePath, ".jobs.json"));
    const sessionStorePath = join(sessionRoot, "sessions.json");
    const cfg: OpenClawConfig = {
      session: { store: sessionStorePath },
      channels: { whatsapp: { accounts: { work: {} } } },
    };
    setRuntimeConfigSnapshot(cfg);
    if (options.privateTopic) {
      const plugin = expectDefined(getBundledChannelPlugin("whatsapp"), "WhatsApp channel plugin");
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: plugin.id, plugin, origin: "bundled", source: "bundled" }]),
      );
    }
    resolveCronSessionMock.mockReturnValue(makeCronSession({ storePath: sessionStorePath }));
    const job: CronStoredJob = {
      ...createDueIsolatedJob({
        id: name.replaceAll(" ", "-"),
        nowMs: Date.now(),
        nextRunAtMs: Date.now(),
      }),
      agentId: "main",
      ...(options.privateTopic === "every"
        ? { schedule: { kind: "every" as const, everyMs: 3 * 60 * 60_000 } }
        : {}),
      ...(options.privateTopic
        ? {
            delivery: { mode: "announce" as const, channel: "whatsapp", to: "team" },
            failureAlert: { after: 1, channel: "whatsapp", to: "owner" },
          }
        : {}),
      owner: {
        agentId: "main",
        sessionKey: ownerSessionKey,
        ...(accountId ? { accountId } : {}),
      },
      payload: { kind: "agentTurn", message: "Summarize the report", toolsAllow },
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey,
        ownerAccountId: accountId ?? "removed",
      },
      toolsAllowProvenance:
        options.channel !== undefined || options.controlUi || options.local
          ? {
              version: 1,
              source: "final-executable-surface",
              callerOrigin:
                options.channel !== undefined
                  ? { kind: "external", channel: options.channel }
                  : { kind: options.local ? "local" : "control-ui" },
            }
          : undefined,
    };
    const routeError =
      "Channel is required when multiple channels are configured. Set delivery.channel explicitly.";
    if (options.local === "ambiguous" || options.local === "remembered") {
      job.delivery = { mode: "announce", channel: "last" };
      resolveCronDeliveryPlanMock.mockReturnValue({
        ...job.delivery,
        requested: true,
        source: "delivery",
      });
      resolveDeliveryTargetMock.mockResolvedValue(
        options.local === "ambiguous"
          ? { ok: false, mode: "implicit", error: new Error(routeError) }
          : { ok: true, mode: "implicit", channel: "whatsapp", to: "sender", accountId },
      );
    } else if (options.local === "routed") {
      const route = { channel: "whatsapp", to: "sender", accountId };
      job.delivery = { mode: "none", ...route };
      resolveCronDeliveryPlanMock.mockReturnValue({
        ...job.delivery,
        requested: false,
        source: "delivery",
      });
      resolveDeliveryTargetMock.mockResolvedValue({ ok: true, ...route, mode: "explicit" });
    }
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const events: CronEvent[] = [];
    const alerts: string[] = [];
    const continuePayload = createDeferredCore();
    const state = createCronRegressionState({
      storePath,
      defaultAgentId: "main",
      sendCronFailureAlert: async ({ payload }) => {
        alerts.push(payload.text ?? "");
      },
      onEvent: (event) => events.push(structuredClone(event)),
      runSchedulerOwned: createScheduledGatewayRunner(),
      admitScheduledOccurrence: ({ job: stored }) =>
        admitScheduledOccurrence({ cfg, job: stored, agentId: "main", trigger: "cron" }),
      runIsolatedAgentJob: async (params) => {
        await continuePayload.promise;
        return await runCronIsolatedAgentTurn({
          ...params,
          cfg,
          deps: {},
          sessionKey: `cron:${params.job.id}`,
        });
      },
    });
    try {
      await list(state);
      if (options.manual) {
        const ack = await withOperatorToolGatewayAuthority(
          { scopes: ["operator.admin"], operatorRoleActor: { kind: "system" } },
          () => enqueueRun(state, job.id, "force"),
        );
        expect(ack).toMatchObject({ ok: true, enqueued: true });
        assert("runId" in ack, "Expected an accepted manual run");
        const settled = expectDefined(state.queuedManualRuns.get(ack.runId), "queued run");
        continuePayload.resolve();
        await settled;
      } else {
        continuePayload.resolve();
        await onTimer(state);
      }
      const persisted = (await loadCronStore(storePath)).jobs[0];
      const history = readCronRunHistoryPageForTests({
        storeKey: cronStoreKey(storePath),
        jobId: job.id,
      });
      const tasks = readCronRunRecordsForTests(job.id);
      const expectedStatus = fails ? "error" : "ok";
      const completionStatus = fails ? "failed" : "succeeded";
      expect(persisted?.state.lastRunStatus).toBe(expectedStatus);
      expect(cronJobNeedsCreatorReauthorization({ job })).toBe(
        persisted?.state.lastError?.includes("no recorded creator channel") === true,
      );
      expect(history.entries).toMatchObject([{ status: expectedStatus, completionStatus }]);
      expect(tasks).toMatchObject([{ status: completionStatus }]);
      expect(events.filter((event) => event.action === "finished")).toEqual([
        expect.objectContaining({ status: expectedStatus }),
      ]);
      if (fails) {
        const reason = persisted?.state.lastError;
        if (options.local === "ambiguous") {
          expect(reason).toBe(routeError);
          expect(persisted?.state.lastDeliveryError).toBe(routeError);
          expect(persisted?.state.lastDeliveryStatus).toBe("not-delivered");
        } else {
          expect(reason).toContain(`Scheduled account "${accountId}" is unavailable`);
        }
        expect(history.entries[0]?.error).toBe(reason);
        expect(history.entries[0]?.diagnostics?.summary).toContain(reason);
        expect(persisted?.state.lastDiagnosticSummary).toContain(reason);
        expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
        if (options.privateTopic) {
          expect(persisted?.state.lastDeliveryStatus).toBe("not-delivered");
          expect(alerts).toEqual([expect.stringContaining("In the chat where you created it")]);
          expect(alerts[0]).not.toContain("toolsAllowMode");
          expect(alerts[0]).not.toContain("couldn't confirm");
          if (options.privateTopic === "at") {
            expect(persisted?.enabled).toBe(false);
            expect(persisted?.state.nextRunAtMs).toBeUndefined();
            expect(alerts[0]).toContain(
              "enable this one-time automation again for one fresh attempt",
            );
          } else {
            expect(persisted?.enabled).toBe(true);
            expect(alerts[0]).not.toContain("one-time");
          }
        }
      } else {
        expect(persisted?.state.lastError).toBeUndefined();
        expect(runEmbeddedAgentMock.mock.calls[0]?.[0].toolsAllow).toEqual(toolsAllow);
        if (!accountId) {
          expect(runEmbeddedAgentMock.mock.calls[0]?.[0].scheduledToolPolicy).toBeUndefined();
        }
      }
    } finally {
      continuePayload.resolve();
      stop(state);
      await state.schedulerDrain;
      await closeOpenClawAgentDatabasesAsync(sessionRoot);
    }
  },
);
