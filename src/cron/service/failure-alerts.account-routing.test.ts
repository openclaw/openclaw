import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCronRegressionState } from "../../../test/helpers/cron/service-regression-fixtures.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { updateSessionLastRoute } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureGatewayDeviceRevocation } from "../../gateway/device-revocation.js";
import { recoveryFixture } from "../../gateway/operator-run-recovery.test-support.js";
import {
  dispatchGatewayRequestInProcess,
  dispatchGatewayRequestInProcessRaw,
} from "../../gateway/server-in-process-dispatch.js";
import {
  assertValidCronUpdatePatch,
  captureCronCreatorSession,
} from "../../gateway/server-methods/cron-input-validation.js";
import { operatorRecoverySnapshotFixture } from "../../gateway/server/client-fixtures.test-support.js";
import { listConfiguredMessageChannels } from "../../infra/outbound/channel-selection.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createChannelTestPluginBase,
  createDirectOutboundTestAdapter,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { resolveCronStoredDeliveryContext } from "../delivery-context.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { resolveDeliveryTarget } from "../isolated-agent/delivery-target.js";
import { resolveCronDeliverySessionKey } from "../session-target.js";
import type { CronJob } from "../types.js";
import { resolveFailureAlert } from "./failure-alerts.js";
import { resolveCronOperatorExecutionRevision } from "./jobs-tool-policy.js";
import {
  cronNotificationJob,
  resolveCronFailureAlertSessionRoute,
  type CronNotificationJob,
  type ResolvedFailureAlert,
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

async function resolveAlertTarget(
  cfg: OpenClawConfig,
  job: CronNotificationJob,
  route: Pick<ResolvedFailureAlert, "mode" | "channel" | "to" | "accountId" | "threadId">,
) {
  const selected = resolveCronFailureAlertSessionRoute(job, "main", route);
  return resolveDeliveryTarget(
    cfg,
    "main",
    {
      ...route,
      sessionKey: selected.sessionKey,
      sessionTarget: job.sessionTarget,
      sourceConversation: selected.sourceConversation,
    },
    { boundConversationKey: selected.conversationKey },
  );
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

it.each(["announce", "none"] as const)(
  "moves inherited failure accounts with a %s report without moving pinned alerts",
  async (mode) => {
    await withCronGatewayState(async (fixture) => {
      const operatorSource = {
        version: 1,
        kind: "gateway",
        agentId: "main",
        sourceRunId: "report-move",
        snapshot: operatorRecoverySnapshotFixture("owner", "device", {
          sourceIngress: "control-ui",
        }),
      } as const;
      const sessionKey = "agent:main:muted-report";
      fixture.state.deps.resolveStoredDeliveryContext = (origin) =>
        resolveCronStoredDeliveryContext({ cfg: fixture.cfg, ...origin, fallbackToMain: true });
      await updateSessionLastRoute({
        storePath: resolveSessionStorePathCore(fixture.cfg.session?.store, { agentId: "main" }),
        sessionKey,
        channel: "slack",
        to: "C123",
        accountId: "slack-reports",
      });
      const delivery = {
        mode,
        channel: "slack",
        to: "slack:C123",
        accountId: "slack-reports",
      } as const;
      const target = { channel: "telegram", to: "telegram:42", accountId: "tg-reports" };
      for (const field of ["failureAlert", "failureDestination"] as const) {
        for (const route of [{}, { channel: "slack", to: "slack:C456" }]) {
          const alert = { ...route, accountId: "slack-alerts" };
          const job = await fixture.cron.add(
            makeCronJob({
              id: crypto.randomUUID(),
              agentId: "main",
              sessionKey,
              delivery: {
                ...delivery,
                ...(field === "failureDestination" ? { failureDestination: alert } : {}),
              },
              ...(field === "failureAlert" ? { failureAlert: alert } : {}),
            }),
            { operatorSource },
          );
          const currentJob = await readJob(fixture, job.id);
          if (!currentJob) {
            throw new Error("Report was not persisted");
          }
          const patch = { delivery: { ...target, mode: "announce" as const } };
          const preview = await assertValidCronUpdatePatch({
            cfg: fixture.cfg,
            defaultAgentId: fixture.cron.getDefaultAgentId(),
            currentJob,
            patch,
          });
          await fixture.cron.update(job.id, patch, {
            operatorSource,
            operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(preview),
          });
          const stored = await readJob(fixture, job.id);
          if (!stored) {
            throw new Error("Moved report was not persisted");
          }
          expect(resolveFailureAlert(fixture.state, stored)).toMatchObject(
            route.channel ? alert : target,
          );
        }
      }
    });
  },
);

it("uses the remembered alert channel without guessing unknown routes", async () => {
  await withCronGatewayState(async (fixture) => {
    fixture.state.deps.cronConfig = {
      delivery: { channel: "slack", to: "channel:C-default" },
    };
    const scenarios: {
      channel?: string;
      destinationChannel?: string;
      dormantChannel?: string;
      noStoredDestination?: boolean;
      primaryAccountId?: string;
      replaceAccount?: boolean;
      accountId: string | undefined;
    }[] = [
      { channel: "slack", accountId: "tg-reports" },
      {
        channel: "slack",
        primaryAccountId: "slack-reports",
        replaceAccount: false,
        accountId: undefined,
      },
      { channel: "telegram", accountId: "alert-bot" },
      { channel: "webchat", accountId: "alert-bot" },
      { accountId: "alert-bot" },
      { channel: "slack", destinationChannel: "telegram", accountId: "tg-reports" },
      { channel: "telegram", dormantChannel: "slack", accountId: "alert-bot" },
      { channel: "slack", dormantChannel: "telegram", accountId: "tg-reports" },
      { noStoredDestination: true, accountId: "alert-bot" },
    ];
    for (const scenario of scenarios) {
      const sessionKey = "agent:main:remembered-report";
      const destinationSessionKey = scenario.destinationChannel
        ? "agent:main:moved-report"
        : sessionKey;
      fixture.state.deps.resolveStoredDeliveryContext = async (origin) => {
        const channel =
          origin.sessionKey === destinationSessionKey && scenario.destinationChannel
            ? scenario.destinationChannel
            : scenario.channel;
        return channel ? { channel, to: channel === "slack" ? "channel:C123" : "42" } : undefined;
      };
      const target = {
        mode: "announce" as const,
        channel: scenario.destinationChannel ? "last" : "telegram",
        to: "42",
        ...(scenario.replaceAccount === false ? {} : { accountId: "tg-reports" }),
      };
      for (const field of ["failureAlert", "failureDestination"] as const) {
        const alert = { accountId: "alert-bot" };
        const job = await fixture.cron.add(
          makeCronJob({
            id: crypto.randomUUID(),
            sessionKey,
            delivery: {
              mode: scenario.noStoredDestination || scenario.dormantChannel ? "none" : "announce",
              channel: scenario.noStoredDestination
                ? undefined
                : (scenario.dormantChannel ?? "last"),
              to: scenario.noStoredDestination
                ? undefined
                : (scenario.dormantChannel ?? scenario.channel) === "slack"
                  ? "channel:C123"
                  : "42",
              ...(scenario.primaryAccountId ? { accountId: scenario.primaryAccountId } : {}),
              ...(field === "failureDestination" ? { failureDestination: alert } : {}),
            },
            ...(field === "failureAlert" ? { failureAlert: alert } : {}),
          }),
        );
        await fixture.cron.update(job.id, {
          delivery: target,
          sessionKey: destinationSessionKey,
        });
        const stored = await readJob(fixture, job.id);
        if (!stored) {
          throw new Error("Moved report was not persisted");
        }
        if (scenario.replaceAccount === false) {
          expect(stored.delivery?.accountId).toBeUndefined();
        }
        expect.soft(resolveFailureAlert(fixture.state, stored)).toMatchObject({
          ...target,
          accountId: scenario.accountId,
        });
      }
    }
  });
});

it.each([
  ["session-only", "failureAlert"],
  ["creator-bound", "failureAlert"],
  ["keyless", "failureAlert"],
  ["keyless", "failureDestination"],
] as const)(
  "clears carried primary accounts after a %s report move (%s)",
  async (scenario, field) => {
    await withCronGatewayState(async (fixture) => {
      const creatorBound = scenario === "creator-bound";
      const keyless = scenario === "keyless";
      if (keyless) {
        fixture.cfg.session = { ...fixture.cfg.session, mainKey: "report-home" };
      }
      const slackKey = keyless
        ? resolveAgentMainSessionKey({ cfg: fixture.cfg, agentId: "main" })
        : "agent:main:slack-report";
      const telegramKey = "agent:main:telegram-report";
      const storePath = resolveSessionStorePathCore(fixture.cfg.session?.store, {
        agentId: "main",
      });
      fixture.state.deps.resolveStoredDeliveryContext = (origin) =>
        resolveCronStoredDeliveryContext({ cfg: fixture.cfg, ...origin, fallbackToMain: true });
      const failureAlert = {
        ...(field === "failureAlert" ? { after: 1 } : {}),
        accountId: "slack-alerts",
        ...(creatorBound ? { channel: "slack", to: "channel:C456" } : {}),
      };
      const input = makeCronJob({
        agentId: "main",
        sessionKey: keyless ? undefined : slackKey,
        delivery: {
          mode: "announce",
          channel: "last",
          accountId: "slack-reports",
          ...(keyless ? { to: "C789" } : {}),
          ...(field === "failureDestination" ? { failureDestination: failureAlert } : {}),
        },
        ...(field === "failureAlert" ? { failureAlert } : {}),
      });
      const add = async () =>
        fixture.cron.add(
          input,
          await captureCronCreatorSession(
            input,
            undefined,
            { client: null, context: fixture.context },
            fixture.cfg,
          ),
        );
      const unboundJob = creatorBound ? undefined : await add();
      for (const route of [
        { sessionKey: slackKey, channel: "slack", to: "channel:C123", accountId: "slack-reports" },
        { sessionKey: telegramKey, channel: "telegram", to: "42", accountId: "tg-reports" },
      ]) {
        await updateSessionLastRoute({ storePath, ...route });
      }
      const job = unboundJob ?? (await add());
      if (creatorBound) {
        await fixture.cron.update(job.id, { sessionKey: telegramKey });
      }
      const before = await readJob(fixture, job.id);
      if (!before) {
        throw new Error("Report was not persisted");
      }
      expect(before.sourceConversation?.sessionKey).toBe(creatorBound ? slackKey : undefined);
      expect(before.sessionKey).toBe(keyless ? undefined : creatorBound ? telegramKey : slackKey);
      expect(before.delivery?.accountId).toBe("slack-reports");
      expect(
        await resolveDeliveryTarget(fixture.cfg, "main", {
          ...before.delivery,
          sessionKey: resolveCronDeliverySessionKey(before),
          sessionTarget: before.sessionTarget,
          sourceConversation: before.sourceConversation,
        }),
      ).toMatchObject({
        ok: true,
        channel: "slack",
        accountId: "slack-reports",
        ...(keyless ? { to: "C789" } : {}),
      });
      expect(
        field === "failureAlert" ? before.failureAlert : before.delivery?.failureDestination,
      ).toEqual(failureAlert);

      await fixture.cron.update(
        job.id,
        creatorBound || keyless
          ? { delivery: { channel: "telegram", to: "42" } }
          : { sessionKey: telegramKey },
      );
      const stored = expectDefined(await readJob(fixture, job.id), "moved report");
      expect.soft(
        await resolveDeliveryTarget(fixture.cfg, "main", {
          ...stored.delivery,
          sessionKey: resolveCronDeliverySessionKey(stored),
          sessionTarget: stored.sessionTarget,
          sourceConversation: stored.sourceConversation,
        }),
      ).toMatchObject({
        ok: true,
        channel: "telegram",
        to: "42",
        accountId: scenario === "session-only" ? "tg-reports" : undefined,
      });
      expect.soft(
        await resolveAlertTarget(
          fixture.cfg,
          cronNotificationJob(stored),
          expectDefined(resolveFailureAlert(fixture.state, stored), "configured alert"),
        ),
      ).toMatchObject(
        creatorBound
          ? { ok: true, channel: "slack", accountId: "slack-alerts" }
          : { ok: true, channel: "telegram", to: "42", accountId: keyless ? undefined : "tg-reports" },
      );
      expect(stored.delivery).toEqual({
        mode: "announce",
        channel: creatorBound || keyless ? "telegram" : "last",
        ...(creatorBound || keyless ? { to: "42" } : {}),
        ...(field === "failureDestination" ? { failureDestination: {} } : {}),
      });
      expect(stored.failureAlert).toEqual(
        field === "failureAlert" ? (creatorBound ? failureAlert : { after: 1 }) : undefined,
      );
    });
  },
);

it.each(["failureAlert", "failureDestination"] as const)(
  "dispatches a muted %s alert to the selected session after clearing its carried account",
  async (field) => {
    await withCronGatewayState(async (fixture) => {
      const slackKey = "agent:main:alert-creator";
      const telegramKey = "agent:main:alert-selection";
      const storePath = resolveSessionStorePathCore(fixture.cfg.session?.store, {
        agentId: "main",
      });
      fixture.state.deps.resolveStoredDeliveryContext = (origin) =>
        resolveCronStoredDeliveryContext({ cfg: fixture.cfg, ...origin, fallbackToMain: true });
      for (const route of [
        { sessionKey: slackKey, channel: "slack", to: "C123", accountId: "slack-reports" },
        { sessionKey: telegramKey, channel: "telegram", to: "42", accountId: "tg-reports" },
      ]) {
        await updateSessionLastRoute({ storePath, ...route });
      }
      const input = makeCronJob({
        agentId: "main",
        sessionKey: slackKey,
        delivery: {
          mode: "none",
          channel: "last",
          accountId: "slack-reports",
          ...(field === "failureDestination"
            ? { failureDestination: { accountId: "slack-alerts" } }
            : {}),
        },
        ...(field === "failureAlert" ? { failureAlert: { accountId: "slack-alerts" } } : {}),
      });
      const job = await fixture.cron.add(
        input,
        await captureCronCreatorSession(
          input,
          undefined,
          { client: null, context: fixture.context },
          fixture.cfg,
        ),
      );
      const before = expectDefined(await readJob(fixture, job.id), "saved creator-bound report");
      expect(before.sourceConversation?.sessionKey).toBe(slackKey);
      expect(before.owner).toBeUndefined();
      expect(fixture.state.deps.cronConfig?.failureAlert).toBeUndefined();
      if (field === "failureDestination") {
        expect(before.failureAlert).toBeUndefined();
      }
      expect(
        await resolveAlertTarget(
          fixture.cfg,
          cronNotificationJob(before),
          expectDefined(resolveFailureAlert(fixture.state, before), "configured alert"),
        ),
      ).toMatchObject({ ok: true, channel: "slack", to: "C123", accountId: "slack-alerts" });

      await fixture.cron.update(job.id, { sessionKey: telegramKey });
      const stored = expectDefined(await readJob(fixture, job.id), "moved alert");
      expect(stored.sourceConversation).toEqual(before.sourceConversation);
      expect(stored.failureAlert).toEqual(field === "failureAlert" ? {} : undefined);
      if (field === "failureDestination") {
        expect(stored.delivery?.failureDestination).toEqual({});
        expect(resolveFailureAlert(fixture.state, { ...stored, failureAlert: false })).toBeNull();
        expect(
          resolveFailureAlert(
            { deps: { ...fixture.state.deps, cronConfig: { failureAlert: { enabled: false } } } },
            stored,
          ),
        ).toBeNull();
      }
      const targets: Awaited<ReturnType<typeof resolveAlertTarget>>[] = [];
      const send = vi.fn<NonNullable<typeof fixture.state.deps.sendCronFailureAlert>>(
        async (request) => {
          targets.push(await resolveAlertTarget(fixture.cfg, request.job, request));
        },
      );
      fixture.state.deps.sendCronFailureAlert = send;
      const notifications: DeferredCronNotifications = [];
      applyJobResult(
        fixture.state,
        stored,
        {
          status: "error",
          error: "Synthetic scheduled failure",
          errorReason: undefined,
          startedAt: Date.now(),
          endedAt: Date.now() + 1,
        },
        { deferredNotifications: notifications },
      );
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.kind).toBe("failure-alert");
      await runPostPersistCronNotifications(fixture.state, notifications);
      expect(send).toHaveBeenCalledOnce();
      await expectDefined(send.mock.results[0], "dispatched alert").value;
      expect(targets).toEqual([
        expect.objectContaining({
          ok: true,
          channel: "telegram",
          to: "42",
          accountId: "tg-reports",
        }),
      ]);
    });
  },
);

it.each(["edit-muted", "resume"] as const)(
  "compares a %s report against the alert's actual main-session fallback",
  async (scenario) => {
    await withCronGatewayState(async (fixture) => {
      const sessionKey = "agent:main:missing-selection";
      fixture.state.deps.resolveStoredDeliveryContext = (origin) =>
        resolveCronStoredDeliveryContext({ cfg: fixture.cfg, ...origin, fallbackToMain: true });
      await updateSessionLastRoute({
        storePath: resolveSessionStorePathCore(fixture.cfg.session?.store, { agentId: "main" }),
        sessionKey: "agent:main:main",
        channel: "slack",
        to: "C123",
        accountId: "slack-reports",
      });
      const input = makeCronJob({
        agentId: "main",
        sessionKey,
        delivery: {
          mode: "none",
          channel: scenario === "resume" ? "telegram" : "slack",
          to: scenario === "resume" ? "42" : "C456",
        },
        failureAlert: { accountId: "slack-alerts" },
      });
      const job = await fixture.cron.add(input);
      const before = expectDefined(await readJob(fixture, job.id), "saved muted report");
      expect(before.sourceConversation).toBeUndefined();
      expect(
        await resolveCronStoredDeliveryContext({ cfg: fixture.cfg, agentId: "main", sessionKey }),
      ).toBeUndefined();
      expect(
        await resolveAlertTarget(
          fixture.cfg,
          cronNotificationJob(before),
          expectDefined(resolveFailureAlert(fixture.state, before), "configured alert"),
        ),
      ).toMatchObject({ ok: true, channel: "slack", to: "C123", accountId: "slack-alerts" });

      await fixture.cron.update(job.id, {
        delivery: scenario === "resume" ? { mode: "announce" } : { channel: "telegram", to: "42" },
      });
      const stored = expectDefined(await readJob(fixture, job.id), "edited report");
      expect(stored.failureAlert).toEqual(scenario === "resume" ? {} : before.failureAlert);
      const target = await resolveAlertTarget(
        fixture.cfg,
        cronNotificationJob(stored),
        expectDefined(resolveFailureAlert(fixture.state, stored), "configured alert after edit"),
      );
      expect(target).toMatchObject(
        scenario === "resume"
          ? { ok: true, channel: "telegram", to: "42" }
          : { ok: true, channel: "slack", to: "C123", accountId: "slack-alerts" },
      );
      if (scenario === "resume") {
        expect(target.accountId).not.toBe("slack-alerts");
      }
    });
  },
);

it("seals an authenticated session-only edit after recapturing its report conversation", async () => {
  await withCronGatewayState(
    async (fixture) => {
      const profiles = await prepareUserProfileCatalog();
      try {
        const { client } = await recoveryFixture(
          path.dirname(path.dirname(fixture.storePath)),
          ensureProfileForEmail("cron-routing@example.test").id,
          {
            config: fixture.cfg,
            context: fixture.context,
            tokenlessDevice: true,
            sourceIngress: "internal",
          },
        );
        client.internal = { ...client.internal, operatorAccessAuthority: null };
        fixture.state.deps.resolveStoredDeliveryContext = (origin) =>
          resolveCronStoredDeliveryContext({ cfg: fixture.cfg, ...origin, fallbackToMain: true });
        const slackKey = "agent:main:gateway-slack";
        const telegramKey = "agent:main:gateway-telegram";
        for (const route of [
          { sessionKey: slackKey, channel: "slack", to: "C123", accountId: "slack-reports" },
          { sessionKey: telegramKey, channel: "telegram", to: "42", accountId: "tg-reports" },
        ]) {
          await updateSessionLastRoute({
            storePath: resolveSessionStorePathCore(fixture.cfg.session?.store, { agentId: "main" }),
            ...route,
          });
        }
        const authority = captureGatewayDeviceRevocation(
          fixture.context,
          { role: "operator" },
          () => true,
        );
        try {
          const options = {
            client,
            context: fixture.context,
            hasCurrentClientAuthority: authority.isCurrent,
          };
          const created = await dispatchGatewayRequestInProcess<{ id: string }>(
            "cron.add",
            {
              name: "Authenticated report",
              enabled: false,
              agentId: "main",
              sessionKey: slackKey,
              sessionTarget: "isolated",
              schedule: { kind: "every", everyMs: 3_600_000 },
              wakeMode: "next-heartbeat",
              payload: { kind: "agentTurn", message: "Report the result" },
              delivery: { mode: "announce", channel: "last", accountId: "slack-reports" },
              failureAlert: false,
            },
            options,
          );
          const before = expectDefined(await readJob(fixture, created.id), "authenticated report");
          expect(before.sourceConversation?.sessionKey).toBe(slackKey);
          expect(before.delivery?.accountId).toBe("slack-reports");
          expect(before.operatorSource).toBeDefined();
          expect(before.operatorSource?.executionRevision).toBe(
            resolveCronOperatorExecutionRevision(before),
          );
          await dispatchGatewayRequestInProcess(
            "cron.update",
            { id: created.id, patch: { sessionKey: telegramKey } },
            options,
          );
          const stored = expectDefined(
            await readJob(fixture, created.id),
            "retargeted authenticated report",
          );
          expect(stored.sourceConversation?.sessionKey).toBe(telegramKey);
          expect(stored.delivery).toEqual({ mode: "announce", channel: "last" });
          expect(stored.failureAlert).toBe(false);
          expect(stored.operatorSource?.executionRevision).toBe(
            resolveCronOperatorExecutionRevision(stored),
          );
          expect(
            await resolveDeliveryTarget(fixture.cfg, "main", {
              ...stored.delivery,
              sessionKey: resolveCronDeliverySessionKey(stored),
              sessionTarget: stored.sessionTarget,
              sourceConversation: stored.sourceConversation,
            }),
          ).toMatchObject({
            ok: true,
            channel: "telegram",
            to: "42",
            accountId: "tg-reports",
          });
          await dispatchGatewayRequestInProcess(
            "cron.update",
            {
              id: created.id,
              patch: {
                delivery: { mode: "announce", channel: "telegram", to: "42" },
                failureAlert: { channel: "slack", accountId: "slack-alerts" },
              },
            },
            options,
          );
          const pinned = expectDefined(await readJob(fixture, created.id), "pinned alert");
          expect(pinned.failureAlert).toEqual({ channel: "slack", accountId: "slack-alerts" });
          expect(pinned.operatorSource?.executionRevision).toBe(
            resolveCronOperatorExecutionRevision(pinned),
          );
          await dispatchGatewayRequestInProcess(
            "cron.update",
            {
              id: created.id,
              patch: {
                payload: { kind: "agentTurn", message: "Report the updated result" },
                failureAlert: { channel: null },
              },
            },
            options,
          );
          const edited = expectDefined(await readJob(fixture, created.id), "edited report");
          expect(edited.ownerProfileId).toBe(pinned.ownerProfileId);
          expect(edited.sourceConversation).toEqual(pinned.sourceConversation);
          expect(edited.delivery).toEqual(pinned.delivery);
          expect(edited.payload).toMatchObject({
            kind: "agentTurn",
            message: "Report the updated result",
          });
          expect(edited.failureAlert).toEqual({});
          expect(edited.operatorSource?.executionRevision).toBe(
            resolveCronOperatorExecutionRevision(edited),
          );
          expect(
            await resolveAlertTarget(
              fixture.cfg,
              cronNotificationJob(edited),
              expectDefined(resolveFailureAlert(fixture.state, edited), "edited alert"),
            ),
          ).toMatchObject({ ok: true, channel: "telegram", to: "42", accountId: "tg-reports" });
        } finally {
          authority.release();
        }
      } finally {
        profiles.release();
      }
    },
    undefined,
    true,
  );
});

it.each([undefined, "announce"] as const)(
  "moves an inherited nested alert after adding a second channel (mode: %s)",
  async (mode) => {
    await withCronGatewayState(
      async (fixture) => {
        const channels = {
          slack: { enabled: true },
          telegram: { enabled: false },
          googlechat: { enabled: false },
        };
        fixture.cfg.channels = channels;
        const profiles = await prepareUserProfileCatalog();
        try {
          const profileId = ensureProfileForEmail("nested-alert-routing@example.test").id;
          const { client } = await recoveryFixture(
            path.dirname(path.dirname(fixture.storePath)),
            profileId,
            {
              config: fixture.cfg,
              context: fixture.context,
              tokenlessDevice: true,
              sourceIngress: "internal",
            },
          );
          client.internal = { ...client.internal, operatorAccessAuthority: null };
          expect(await listConfiguredMessageChannels(fixture.context.getRuntimeConfig())).toEqual([
            "slack",
          ]);
          const authority = captureGatewayDeviceRevocation(
            fixture.context,
            { role: "operator" },
            () => true,
          );
          try {
            const options = {
              client,
              context: fixture.context,
              hasCurrentClientAuthority: authority.isCurrent,
            };
            const nestedFailureDestination = {
              ...(mode ? { mode } : {}),
              accountId: "slack-alerts",
            };
            const created = await dispatchGatewayRequestInProcess<{ id: string }>(
              "cron.add",
              {
                name: "Inherited nested alert",
                enabled: false,
                agentId: "main",
                sessionTarget: "isolated",
                schedule: { kind: "every", everyMs: 3_600_000 },
                wakeMode: "next-heartbeat",
                payload: { kind: "agentTurn", message: "Report the result" },
                delivery: {
                  mode: "announce",
                  channel: "slack",
                  to: "C123",
                  failureDestination: nestedFailureDestination,
                },
              },
              options,
            );
            const before = expectDefined(await readJob(fixture, created.id), "created report");
            expect(before.ownerProfileId).toBe(profileId);
            expect(before.delivery?.failureDestination).toEqual(nestedFailureDestination);
            expect(before.operatorSource?.executionRevision).toBe(
              resolveCronOperatorExecutionRevision(before),
            );
            channels.telegram.enabled = true;
            expect(
              (await listConfiguredMessageChannels(fixture.context.getRuntimeConfig())).toSorted(),
            ).toEqual(["slack", "telegram"]);
            const response = await dispatchGatewayRequestInProcessRaw(
              "cron.update",
              { id: created.id, patch: { delivery: { channel: "telegram", to: "42" } } },
              options,
            );
            const saved = expectDefined(await readJob(fixture, created.id), "moved report");
            if (!response.ok) {
              expect(saved).toEqual(before);
            }
            expect(response.error).toBeUndefined();
            expect(response.ok).toBe(true);
            expect(saved.delivery).toEqual({
              mode: "announce",
              channel: "telegram",
              to: "42",
              failureDestination: mode ? { mode } : {},
            });
            expect(saved.ownerProfileId).toBe(profileId);
            expect(saved.operatorSource?.executionRevision).toBe(
              resolveCronOperatorExecutionRevision(saved),
            );
            expect(resolveFailureAlert(fixture.state, saved)).toMatchObject({
              mode: "announce",
              channel: "telegram",
              to: "42",
              accountId: undefined,
            });
            const malformed = await dispatchGatewayRequestInProcessRaw(
              "cron.update",
              {
                id: created.id,
                patch: {
                  delivery: {
                    failureDestination: {
                      mode: "announce",
                      channel: "slack",
                      to: "telegram:42",
                    },
                  },
                },
              },
              options,
            );
            expect(malformed.ok).toBe(false);
            expect(malformed.error?.message).toContain("belongs to telegram, not slack");
            expect(await readJob(fixture, created.id)).toEqual(saved);
          } finally {
            authority.release();
          }
        } finally {
          profiles.release();
        }
      },
      undefined,
      true,
    );
  },
);

it("allows an explicit agent to repair a report without an ambient owner", async () => {
  await withCronGatewayState(async (fixture) => {
    const created = await fixture.cron.add(
      makeCronJob({
        delivery: { mode: "announce", channel: "slack", to: "channel:C123" },
        failureAlert: { accountId: "slack-alerts" },
      }),
    );
    const currentJob = await readJob(fixture, created.id);
    if (!currentJob) {
      throw new Error("Report was not persisted");
    }
    const target = { channel: "telegram", to: "42", accountId: "tg-reports" };
    const preview = await assertValidCronUpdatePatch({
      cfg: {
        ...fixture.cfg,
        agents: { ...fixture.cfg.agents, entries: { main: {}, other: {} } },
      },
      currentJob,
      patch: { agentId: "main", delivery: target },
    });
    expect(preview.agentId).toBe("main");
    expect(resolveFailureAlert(fixture.state, preview)).toMatchObject(target);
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
