import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCronRegressionState } from "../../../test/helpers/cron/service-regression-fixtures.js";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { updateSessionLastRoute } from "../../config/sessions/session-accessor.js";
import { operatorRecoverySnapshotFixture } from "../../gateway/server/client-fixtures.test-support.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createDirectOutboundTestAdapter,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { resolveCronStoredDeliveryContext } from "../delivery-context.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { resolveDeliveryTarget } from "../isolated-agent/delivery-target.js";
import type { CronJob } from "../types.js";
import { resolveFailureAlert } from "./failure-alerts.js";
import { resolveCronOperatorExecutionRevision } from "./jobs-tool-policy.js";
import {
  cronNotificationJob,
  resolveCronFailureAlertSessionRoute,
} from "./notification-intents.js";
import { readJob, withCronGatewayState } from "./ops.gateway.test-support.js";
import type { DeferredCronNotifications } from "./state.js";
import { runPostPersistCronNotifications } from "./store.js";
import { applyJobResult } from "./timer-outcomes.js";

type RoutingDeps = Partial<Parameters<typeof createCronRegressionState>[0]>;
function routingFixture(overrides: Partial<CronJob> = {}, deps: RoutingDeps = {}) {
  const send = vi.fn(async () => undefined);
  const state = createCronRegressionState({
    storePath: "/tmp/openclaw-cron-failure-alert-account-routing.json",
    cronConfig: { failureAlert: { enabled: true, after: 1 } },
    sendCronFailureAlert: send,
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    ...deps,
  });
  const job = makeCronJob({
    name: "Topic-routed job",
    delivery: primaryDelivery,
    ...overrides,
  });
  const deferredNotifications: DeferredCronNotifications = [];
  return {
    job,
    send,
    apply: (result: Omit<Parameters<typeof applyJobResult>[2], "errorReason">) =>
      applyJobResult(state, job, { ...result, errorReason: undefined }, { deferredNotifications }),
    drain: async () => {
      expect(send).not.toHaveBeenCalled();
      await runPostPersistCronNotifications(state, structuredClone(deferredNotifications));
    },
  };
}

const failureDestination = {
  channel: "telegram",
  to: "telegram:19098680",
  accountId: "telegram-bot",
};
const primaryDelivery = { ...failureDestination, mode: "announce" as const, threadId: 42 };
const alternateRoute = { ...failureDestination, threadId: undefined, alternateRoute: true };

function testPlugin(id: string, aliases: string[], targetPrefixes: string[], outputPrefix = "") {
  const plugin = createChannelTestPluginBase({ id });
  return {
    pluginId: id,
    source: `test:${id}`,
    plugin: {
      ...plugin,
      meta: { ...plugin.meta, aliases },
      outbound: createDirectOutboundTestAdapter({ channel: id }),
      messaging: {
        targetPrefixes,
        normalizeTarget: (raw: string) => {
          const target = raw
            .trim()
            .replace(new RegExp(`^(?:${targetPrefixes.join("|")}):`, "i"), "")
            .trim();
          return target ? `${outputPrefix}${target}` : undefined;
        },
      },
    },
  };
}

beforeEach(() => {
  setActivePluginRegistry(
    createTestRegistry([
      testPlugin("telegram", [], ["telegram", "tg"], "telegram:"),
      testPlugin("slack", [], ["slack"]),
      testPlugin("googlechat", ["gchat", "google-chat"], ["googlechat", "google-chat", "gchat"]),
    ]),
  );
});

afterEach(resetPluginRuntimeStateForTest);

type RoutingCase = [Partial<NonNullable<CronJob["delivery"]>>, CronJob["failureAlert"], object];
it.each<RoutingCase>([
  [
    { threadId: 0, failureDestination: { ...failureDestination, to: "tg:19098680" } },
    undefined,
    { ...alternateRoute, to: "tg:19098680" },
  ],
  [
    { failureDestination },
    { to: "tg:19098680" },
    { ...failureDestination, to: "tg:19098680", threadId: 42, alternateRoute: false },
  ],
  [{ failureDestination }, { mode: "announce" }, alternateRoute],
  [
    { channel: "googlechat", to: "googlechat:RoomA" },
    { to: "gchat:rooma" },
    { channel: "googlechat", to: "gchat:rooma", accountId: undefined, threadId: undefined },
  ],
])("resolves the account and thread for %j / %j", (delivery, failureAlert, expected) => {
  expect(
    resolveFailureAlert(
      { deps: { cronConfig: { failureAlert: { enabled: true, after: 1 } } } },
      { delivery: { ...primaryDelivery, ...delivery }, failureAlert },
    ),
  ).toMatchObject(expected);
});

it("persists the account for the effective failure alert channel", async () => {
  await withCronGatewayState(async (fixture) => {
    fixture.state.deps.cronConfig = { failureAlert: { channel: "telegram", to: "42" } };
    const operatorSource = {
      version: 1,
      kind: "gateway",
      agentId: "main",
      sourceRunId: "alert-edit",
      snapshot: operatorRecoverySnapshotFixture("owner", "device", { sourceIngress: "control-ui" }),
    } as const;
    for (const [route, patch, accountId] of [
      [{ channel: "telegram" }, { channel: "slack" }, undefined],
      [{}, { channel: "telegram" }, "tg-ops"],
      [{}, { channel: "slack" }, undefined],
      [{ channel: "slack" }, { channel: null }, undefined],
      [
        { mode: "webhook", channel: "telegram", to: "https://example.com/alerts" },
        { channel: "slack" },
        "tg-ops",
      ],
      [{ channel: "Telegram", to: "tg:42" }, { channel: "last" }, "tg-ops"],
      [{ to: "tg:42" }, { channel: "slack", to: "C123" }, undefined],
    ] as const) {
      const job = await fixture.cron.add(
        makeCronJob({ id: crypto.randomUUID(), failureAlert: { ...route, accountId: "tg-ops" } }),
        { operatorSource },
      );
      const expected = { ...route, ...patch, channel: patch.channel ?? undefined, accountId };
      const revision = resolveCronOperatorExecutionRevision({
        ...job,
        failureAlert: expected,
        directFailureAlert: patch.channel === null ? "failureAlert" : undefined,
      });
      await fixture.cron.update(
        job.id,
        { failureAlert: patch },
        {
          operatorSource,
          operatorSourceExecutionRevision: revision,
        },
      );
      const stored = await readJob(fixture, job.id);
      expect.soft(stored?.failureAlert).toEqual(expected);
      expect.soft(stored?.operatorSource?.executionRevision).toBe(revision);
    }
  });
});

it("persists primary and both failure account changes with the authorized definition", async () => {
  await withCronGatewayState(async (fixture) => {
    const operatorSource = {
      version: 1,
      kind: "gateway",
      agentId: "main",
      sourceRunId: "delivery-edit",
      snapshot: operatorRecoverySnapshotFixture("owner", "device", { sourceIngress: "control-ui" }),
    } as const;
    for (const [route, patch, accountId] of [
      [{ channel: "telegram", to: "42" }, { channel: "slack", to: "C123" }, undefined],
      [{ channel: "last", to: "tg:42" }, { to: "slack:C123" }, undefined],
      [{ channel: "Telegram", to: "tg:42" }, { channel: "last" }, "tg-ops"],
      [{ channel: "telegram", to: "42" }, { channel: "last" }, "tg-ops"],
      [
        { channel: "telegram", to: "42" },
        { channel: "slack", to: "C123", accountId: "slack-ops" },
        "slack-ops",
      ],
    ] as const) {
      const delivery = {
        mode: "announce" as const,
        ...route,
        accountId: "tg-ops",
        failureDestination: { ...route, accountId: "tg-ops" },
      };
      const job = await fixture.cron.add(
        makeCronJob({
          id: crypto.randomUUID(),
          delivery,
          failureAlert: { channel: "telegram", accountId: "tg-ops" },
        }),
        { operatorSource },
      );
      const expected = {
        ...delivery,
        ...patch,
        accountId,
        failureDestination: { ...route, ...patch, accountId },
      };
      const failureAlert = { channel: "slack" };
      const revision = resolveCronOperatorExecutionRevision({
        ...job,
        delivery: expected,
        failureAlert,
      });
      await fixture.cron.update(
        job.id,
        { delivery: { ...patch, failureDestination: patch }, failureAlert },
        { operatorSource, operatorSourceExecutionRevision: revision },
      );
      const stored = await readJob(fixture, job.id);
      expect.soft(stored?.delivery).toEqual(expected);
      expect.soft(stored?.failureAlert).toEqual(failureAlert);
      expect.soft(stored?.operatorSource?.executionRevision).toBe(revision);
    }
  });
});

it.each(["known", "unknown", "pinned"] as const)(
  "retargets keyless reports without guessing %s alert accounts",
  async (origin) => {
    await withCronGatewayState(async (fixture) => {
      fixture.cfg.session = { ...fixture.cfg.session, mainKey: "report-home" };
      fixture.state.deps.resolveStoredDeliveryContext = (route) =>
        resolveCronStoredDeliveryContext({ cfg: fixture.cfg, ...route, fallbackToMain: true });
      if (origin !== "unknown") {
        await updateSessionLastRoute({
          storePath: resolveSessionStorePathCore(fixture.cfg.session?.store, { agentId: "main" }),
          sessionKey: resolveAgentMainSessionKey({ cfg: fixture.cfg, agentId: "main" }),
          channel: "slack",
          to: "C123",
          accountId: "slack-reports",
        });
      }
      for (const field of ["failureAlert", "failureDestination"] as const) {
        const alert = {
          accountId: "slack-alerts",
          ...(origin === "pinned" ? { channel: "slack", to: "C456" } : {}),
        };
        const job = await fixture.cron.add(
          makeCronJob({
            id: crypto.randomUUID(),
            agentId: "main",
            delivery: {
              mode: "announce",
              channel: "last",
              to: "C789",
              ...(origin !== "unknown" ? { accountId: "slack-reports" } : {}),
              ...(field === "failureDestination" ? { failureDestination: alert } : {}),
            },
            ...(field === "failureAlert" ? { failureAlert: alert } : {}),
          }),
        );
        await fixture.cron.update(job.id, { delivery: { channel: "telegram", to: "42" } });
        const stored = expectDefined(await readJob(fixture, job.id), "moved keyless report");
        const retainedAlert = origin === "known" ? {} : alert;
        expect(stored.delivery).toEqual({
          mode: "announce",
          channel: "telegram",
          to: "42",
          ...(field === "failureDestination" ? { failureDestination: retainedAlert } : {}),
        });
        expect(stored.failureAlert).toEqual(field === "failureAlert" ? retainedAlert : undefined);
        const route = expectDefined(resolveFailureAlert(fixture.state, stored), "configured alert");
        const selected = resolveCronFailureAlertSessionRoute(
          cronNotificationJob(stored),
          "main",
          route,
        );
        expect(
          await resolveDeliveryTarget(
            fixture.cfg,
            "main",
            {
              ...route,
              sessionKey: selected.sessionKey,
              sessionTarget: stored.sessionTarget,
              sourceConversation: selected.sourceConversation,
            },
            { boundConversationKey: selected.conversationKey },
          ),
        ).toMatchObject({
          ok: true,
          channel: origin === "pinned" ? "slack" : "telegram",
          to: origin === "pinned" ? "C456" : "42",
          accountId: origin === "known" ? undefined : "slack-alerts",
        });
      }
    });
  },
);

it("keeps an owner-selected account when pinning its existing delivery channel", async () => {
  const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
    pluginId: "telegram",
    artifactBasename: "api.ts",
  });
  setActivePluginRegistry(
    createTestRegistry([
      { pluginId: "telegram", plugin: telegramPlugin, source: "test" },
      testPlugin("slack", [], ["slack"]),
    ]),
  );
  await withCronGatewayState(async (fixture) => {
    fixture.cfg.channels = {
      telegram: {
        defaultAccount: "alerts",
        accounts: {
          alerts: { botToken: "alerts-token" },
          reports: { botToken: "reports-token" },
        },
      },
      slack: { enabled: true },
    };
    fixture.cfg.commands = { ownerAllowFrom: ["telegram:123456789"] };
    fixture.state.deps.resolveStoredDeliveryContext = (route) =>
      resolveCronStoredDeliveryContext({ cfg: fixture.cfg, ...route, fallbackToMain: true });
    await updateSessionLastRoute({
      storePath: resolveSessionStorePathCore(fixture.cfg.session?.store, { agentId: "main" }),
      sessionKey: resolveAgentMainSessionKey({ cfg: fixture.cfg, agentId: "main" }),
      channel: "slack",
      to: "C123",
      accountId: "default",
    });
    const job = await fixture.cron.add(
      makeCronJob({
        agentId: "main",
        delivery: { mode: "announce", target: "owner", accountId: "reports" },
      }),
    );
    const resolve = (candidate: CronJob) =>
      resolveDeliveryTarget(fixture.cfg, "main", {
        ...candidate.delivery,
        sessionKey: candidate.sessionKey,
        sessionTarget: candidate.sessionTarget,
      });
    const expected = { ok: true, channel: "telegram", to: "123456789", accountId: "reports" };
    expect(await resolve(job)).toMatchObject(expected);
    await fixture.cron.update(job.id, { delivery: { channel: "telegram" } });
    const stored = expectDefined(await readJob(fixture, job.id), "owner report");
    expect(await resolve(stored)).toMatchObject(expected);
  });
});

it("retargets a declared report without replacing retained alert policy", async () => {
  await withCronGatewayState(async (fixture) => {
    const policy = {
      after: 4,
      cooldownMs: 60_000,
      includeSkipped: true,
      accountId: "slack-alerts",
    };
    for (const failureAlert of [
      policy,
      { ...policy, channel: "slack", to: "slack:C456" },
      false,
    ] as const) {
      const input = makeCronJob({
        id: crypto.randomUUID(),
        declarationKey: crypto.randomUUID(),
        delivery: { mode: "announce", channel: "slack", to: "slack:C123" },
        failureAlert,
      });
      const job = await fixture.cron.add(input);
      const next = {
        ...input,
        delivery: {
          mode: "announce" as const,
          channel: "telegram",
          to: "telegram:42",
          accountId: "tg-reports",
        },
        failureAlert: { after: 99, accountId: "ignored-declaration-account" },
      };
      expect(await fixture.cron.add(next)).toMatchObject({ id: job.id, updated: true });
      const stored = await readJob(fixture, job.id);
      expect(stored?.failureAlert).toEqual(
        failureAlert === false
          ? false
          : {
              ...failureAlert,
              accountId: "channel" in failureAlert ? "slack-alerts" : undefined,
            },
      );
      expect(await fixture.cron.add(next)).toMatchObject({ id: job.id, updated: false });
    }
  });
});

it("clears the account when resuming muted reports on another channel", async () => {
  await withCronGatewayState(async (fixture) => {
    const job = await fixture.cron.add(makeCronJob({ delivery: primaryDelivery }));
    const muted = await fixture.cron.update(job.id, { delivery: { mode: "none" } });
    expect(muted.delivery?.accountId).toBe(primaryDelivery.accountId);
    const delivery = { mode: "announce", channel: "slack", to: "C123" } as const;
    await fixture.cron.update(job.id, { delivery });
    expect((await readJob(fixture, job.id))?.delivery).toEqual(delivery);
  });
});

it.each([
  [{ to: "slack:C123" }, undefined],
  [{ to: "slack:C123", accountId: "slack-ops" }, "slack-ops"],
  [{ to: "tg:42" }, "telegram-bot"],
] as const)("routes the account after a muted edit %j", async (patch, accountId) => {
  await withCronGatewayState(async (fixture) => {
    const delivery = { ...failureDestination, mode: "none" as const, channel: "last" };
    const job = await fixture.cron.add(makeCronJob({ delivery }));
    const muted = await fixture.cron.update(job.id, { delivery: patch });
    const expected = { ...delivery, to: patch.to, accountId };
    expect(muted.delivery).toEqual(expected);
    await fixture.cron.update(job.id, { delivery: { mode: "announce" } });
    expect((await readJob(fixture, job.id))?.delivery).toEqual({ ...expected, mode: "announce" });
  });
});

it("keeps nested accounts with their channel beneath an overriding alert policy", async () => {
  await withCronGatewayState(async (fixture) => {
    fixture.state.deps.cronConfig = {
      failureAlert: { enabled: false, channel: "telegram", to: "42" },
    };
    for (const [route, patch, accountId] of [
      [{}, { channel: "slack", to: "C123" }, undefined],
      [{ channel: "slack" }, { channel: null, to: "tg:42" }, undefined],
      [{ channel: "telegram", to: "42" }, { to: "43" }, "tg-ops"],
      [
        { channel: "telegram", to: "42" },
        { channel: "slack", to: "C123", accountId: "slack-ops" },
        "slack-ops",
      ],
    ] as const) {
      const failureAlert = { channel: "slack", to: "C456", accountId: "slack-alerts" };
      const job = await fixture.cron.add(
        makeCronJob({
          id: crypto.randomUUID(),
          delivery: {
            mode: "none",
            failureDestination: { ...route, accountId: "tg-ops" },
          },
          failureAlert,
        }),
      );
      await fixture.cron.update(job.id, { delivery: { failureDestination: patch } });
      const stored = await readJob(fixture, job.id);
      expect.soft(stored?.delivery?.failureDestination).toEqual({
        ...route,
        ...patch,
        ...("channel" in patch && patch.channel === null ? { channel: undefined } : {}),
        accountId,
      });
      expect.soft(stored?.failureAlert).toEqual(failureAlert);
    }
  });
});

it("does not inherit the primary account for another channel", () => {
  expect(
    resolveFailureAlert(
      { deps: { cronConfig: { failureAlert: { enabled: true, after: 1, channel: "slack" } } } },
      { delivery: primaryDelivery },
    ),
  ).toMatchObject({ channel: "slack", to: undefined, accountId: undefined });
});

it("keeps an explicit failure destination without the owner target when the global webhook has no URL", () => {
  expect(
    resolveFailureAlert(
      { deps: { cronConfig: { failureAlert: { mode: "webhook", after: 1 } } } },
      {
        delivery: {
          mode: "announce",
          channel: "last",
          target: "owner",
          failureDestination: { channel: "last" },
        },
      },
    ),
  ).toMatchObject({ mode: "announce", channel: "last", target: undefined });
});

it.each([
  ["failureAlert", { failureAlert: { mode: "webhook" as const, accountId: "a" } }],
  ["failureDestination", { failureDestination: { mode: "webhook" as const, accountId: "a" } }],
])("treats a %s webhook without a URL as no alert route", (_name, route) => {
  const delivery = { mode: "announce" as const, channel: "last", target: "owner" as const };
  expect(
    resolveFailureAlert(
      { deps: { cronConfig: { failureAlert: { after: 1 } } } },
      "failureAlert" in route
        ? { delivery, failureAlert: route.failureAlert }
        : { delivery: { ...delivery, failureDestination: route.failureDestination } },
    ),
  ).toMatchObject({ mode: "announce", channel: "last", accountId: undefined, target: "owner" });
});

it.each([
  [
    "job webhook mode with the global URL",
    { to: "https://hooks.example.test/cron" },
    { mode: "webhook" },
  ],
  [
    "global webhook mode with the job URL",
    { mode: "webhook" },
    { to: "https://hooks.example.test/cron" },
  ],
] as const)("combines %s", (_name, failureAlert, jobAlert) => {
  expect(
    resolveFailureAlert(
      { deps: { cronConfig: { failureAlert } } },
      { delivery: primaryDelivery, failureAlert: jobAlert },
    ),
  ).toMatchObject({ mode: "webhook", to: "https://hooks.example.test/cron" });
});

it("routes required delivery failure outside the failed topic", async () => {
  const { send, apply, drain } = routingFixture({
    delivery: { ...primaryDelivery, bestEffort: false, failureDestination },
  });
  apply({
    status: "ok",
    deliveryAttempted: true,
    delivered: false,
    deliveryError: "topic closed",
    startedAt: 1_000,
    endedAt: 2_000,
  });

  await drain();
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      ...failureDestination,
      threadId: undefined,
      inheritSessionThread: false,
      payload: expect.objectContaining({
        text: "Automation “Topic-routed job” finished, but OpenClaw couldn’t deliver the result.\nCheck automation history for details.",
      }),
    }),
  );
});

it("does not wake the owner's session when a plain refusal alert has no transport", async () => {
  const wake = vi.fn(async () => ({ ok: true as const }));
  const repair = vi.fn(async () => {});
  const { apply, drain } = routingFixture(
    { agentId: "main", owner: { sessionKey: "agent:main:owner" } },
    { sendCronFailureAlert: undefined, enqueueSessionEvent: wake, runCronFailureRepair: repair },
  );
  apply({
    status: "error",
    error: "The automation's human owner no longer exists.",
    failureNotificationDetail: { kind: "human-owner-unavailable", catalogUnavailable: false },
    startedAt: 1_000,
    endedAt: 2_000,
  });

  await drain();
  expect(repair).not.toHaveBeenCalled();
  expect(wake).not.toHaveBeenCalled();
});

it("preserves the aliased primary route and run time while starting cooldown at completion", async () => {
  const runAtMs = Date.parse("2026-07-30T00:00:00.000Z");
  const endedAt = runAtMs + 5 * 60_000;
  const { job, send, apply, drain } = routingFixture(
    { failureAlert: { to: "tg:19098680" } },
    {
      cronConfig: { failureAlert: { enabled: true, after: 1, cooldownMs: 60_000 } },
      nowMs: () => endedAt,
    },
  );
  apply({
    status: "error",
    error: "provider unavailable",
    startedAt: runAtMs,
    endedAt,
  });

  expect(job.state.lastFailureAlertAtMs).toBe(endedAt);
  await drain();
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      runAtMs,
      ...failureDestination,
      to: "tg:19098680",
      threadId: 42,
    }),
  );
});
