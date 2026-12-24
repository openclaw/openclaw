import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCronRegressionState } from "../../../test/helpers/cron/service-regression-fixtures.js";
import * as optionalArtifacts from "../../channels/plugins/optional-public-artifact.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { updateSessionLastRoute } from "../../config/sessions/session-accessor.js";
import { resolveGatewayCronOriginDeliveryContext } from "../../gateway/server-cron-event-dispatch.js";
import { createGatewayCronTargetResolver } from "../../gateway/server-cron-targets.js";
import { assertValidCronUpdatePatch } from "../../gateway/server-methods/cron-input-validation.js";
import { operatorRecoverySnapshotFixture } from "../../gateway/server/client-fixtures.test-support.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { resolveDeliveryTarget } from "../isolated-agent/delivery-target.js";
import type { CronJob, CronJobPatch } from "../types.js";
import { resolveFailureAlert } from "./failure-alerts.js";
import { resolveCronOperatorExecutionRevision } from "./jobs-tool-policy.js";
import {
  cronNotificationJob,
  resolveCronFailureAlertSessionRoute,
} from "./notification-intents.js";
import {
  type CronGatewayFixture,
  readJob,
  withCronGatewayState,
} from "./ops.gateway.test-support.js";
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
const b = "-1002222222222";
const c = "-1003333333333";
const tg = "telegram";

function testPlugin(id: string, aliases: string[], targetPrefixes: string[], outputPrefix = "") {
  const plugin = createChannelTestPluginBase({ id });
  return {
    pluginId: id,
    source: `test:${id}`,
    plugin: {
      ...plugin,
      meta: { ...plugin.meta, aliases },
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
    { threadId: 0, failureDestination: { channel: "telegram", to: "tg:19098680" } },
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

it("keeps recipient and account inheritance when the optional transport artifact cannot load", () => {
  const lookup = vi
    .spyOn(optionalArtifacts, "loadOptionalBundledChannelPublicArtifact")
    .mockImplementationOnce(() => {
      throw new Error("optional transport artifact failed to load");
    });
  try {
    expect(
      resolveFailureAlert(
        { deps: {} },
        { delivery: primaryDelivery, failureAlert: { to: "tg:19098680" } },
      ),
    ).toMatchObject({
      ...failureDestination,
      to: "tg:19098680",
      threadId: 42,
      alternateRoute: false,
    });
  } finally {
    lookup.mockRestore();
  }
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
      const revision = resolveCronOperatorExecutionRevision({ ...job, failureAlert: expected });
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

type LastRoute = Parameters<typeof updateSessionLastRoute>[0];
async function withLastChats(
  routes: Record<string, Omit<LastRoute, "storePath" | "sessionKey">>,
  run: Parameters<typeof withCronGatewayState>[0],
) {
  await withCronGatewayState(async (fixture) => {
    const { resolveCronTarget } = createGatewayCronTargetResolver(process.env, fixture.logger);
    fixture.state.deps.resolveOriginDeliveryContext = (route) =>
      resolveGatewayCronOriginDeliveryContext(route, resolveCronTarget);
    for (const [sessionKey, route] of Object.entries(routes)) {
      const agentId = expectDefined(sessionKey.split(":")[1], "session agent");
      fixture.cfg.agents = {
        ...fixture.cfg.agents,
        entries: { ...fixture.cfg.agents?.entries, [agentId]: {} },
      };
      const storePath = resolveSessionStorePathCore(fixture.cfg.session?.store, { agentId });
      await updateSessionLastRoute({ storePath, sessionKey, ...route });
    }
    await run(fixture);
  });
}

async function previewAndSave(fixture: CronGatewayFixture, job: CronJob, patch: CronJobPatch) {
  const preview = await assertValidCronUpdatePatch({
    cfg: fixture.cfg,
    defaultAgentId: "main",
    currentJob: job,
    patch: structuredClone(patch),
    lastChannel: await fixture.cron.resolveLastDeliveryChannel(job, patch),
  });
  await fixture.cron.update(job.id, patch);
  return [preview, await readJob(fixture, job.id)];
}

const slackReports = { channel: "slack", to: "C123", accountId: "slack-reports" };
const lastReport = { mode: "announce", channel: "last", accountId: "slack-reports" } as const;
const toTelegram = { delivery: { channel: "telegram", to: "42" } };

it.each([
  ["its own session", { sessionKey: "agent:main:report" }, { "agent:main:report": slackReports }],
  ["the agent main session", {}, { "agent:main:main": slackReports }],
  ["the default agent", { agentId: undefined }, { "agent:main:main": slackReports }],
  [
    "another agent's session",
    { agentId: undefined, sessionKey: "agent:ops:report" },
    { "agent:ops:report": slackReports, "agent:main:main": { channel: "telegram", to: "7" } },
  ],
  [
    "a session target",
    { sessionKey: "agent:main:execution", sessionTarget: "session:agent:main:report" },
    { "agent:main:execution": { channel: "telegram", to: "7" }, "agent:main:report": slackReports },
  ],
] as const)(
  "clears accounts when a report using %s leaves its last-used chat",
  async (_, job, routes) => {
    await withLastChats(routes, async (fixture) => {
      const added = await fixture.cron.add(
        makeCronJob({
          agentId: "main",
          ...job,
          delivery: lastReport,
          failureAlert: { after: 1, accountId: "slack-alerts" },
        }),
      );
      for (const entry of await previewAndSave(fixture, added, toTelegram)) {
        expect.soft(entry?.delivery).toEqual({ mode: "announce", channel: "telegram", to: "42" });
        expect.soft(entry?.failureAlert).toEqual({ after: 1 });
      }
    });
  },
);

it("keeps a configured default route ahead of the last-used chat", async () => {
  const chat = { channel: "telegram", to: "-1002222222222" };
  await withLastChats({ "agent:main:report": chat }, async (fixture) => {
    const cron = { delivery: { channel: "slack", to: "channel:C123" } };
    fixture.cfg.cron = { ...fixture.cfg.cron, ...cron };
    fixture.state.deps.cronConfig = { ...fixture.state.deps.cronConfig, ...cron };
    const job = await fixture.cron.add(
      makeCronJob({
        agentId: "main",
        sessionKey: "agent:main:report",
        delivery: { mode: "announce", channel: "last" },
        failureAlert: { after: 1, accountId: "slack-alerts" },
      }),
    );
    for (const entry of await previewAndSave(fixture, job, toTelegram)) {
      expect.soft(entry?.failureAlert).toEqual({ after: 1 });
    }
  });
});

it("keeps the alert topic when a report stays on its last-used chat", async () => {
  const chat = { channel: "telegram", to: "-1002222222222", threadId: 77 };
  await withLastChats({ "agent:main:report": chat }, async (fixture) => {
    const job = await fixture.cron.add(
      makeCronJob({
        agentId: "main",
        sessionKey: "agent:main:report",
        delivery: { mode: "announce", channel: "last" },
        failureAlert: { after: 1, threadId: 41 },
      }),
    );
    for (const entry of await previewAndSave(fixture, job, { delivery: { channel: "last" } })) {
      expect.soft(entry?.failureAlert).toEqual({ after: 1, threadId: 41 });
    }
  });
});

it("moves a last-used-chat report away from an agent that is no longer configured", async () => {
  await withLastChats({ "agent:old:main": slackReports }, async (fixture) => {
    fixture.cfg.agents = { ...fixture.cfg.agents, entries: { main: {}, old: {} } };
    const job = await fixture.cron.add(makeCronJob({ agentId: "old", delivery: lastReport }));
    fixture.cfg.agents = { ...fixture.cfg.agents, entries: { main: {} } };
    const [, stored] = await previewAndSave(fixture, job, { agentId: "main", ...toTelegram });
    expect(stored?.agentId).toBe("main");
  });
});

it("sends the alert to the report's topic after clearing the recipient", async () => {
  await withCronGatewayState(async (fixture) => {
    const sessionKey = "agent:main:report";
    await updateSessionLastRoute({
      storePath: resolveSessionStorePathCore(fixture.cfg.session?.store, { agentId: "main" }),
      sessionKey,
      channel: "telegram",
      to: "-1002222222222",
      threadId: 77,
    });
    const job = await fixture.cron.add(
      makeCronJob({
        agentId: "main",
        sessionKey,
        delivery: { mode: "announce", channel: "telegram", to: "-1001111111111", threadId: 33 },
        failureAlert: { after: 1, threadId: 41 },
      }),
    );
    await fixture.cron.update(job.id, { delivery: { to: null } });
    const stored = expectDefined(await readJob(fixture, job.id), "edited job");
    const route = expectDefined(resolveFailureAlert(fixture.state, stored), "failure alert");
    const selected = resolveCronFailureAlertSessionRoute(
      cronNotificationJob(stored),
      "main",
      route,
    );
    const [report, alert] = await Promise.all([
      resolveDeliveryTarget(fixture.cfg, "main", { ...stored.delivery, sessionKey }),
      resolveDeliveryTarget(
        fixture.cfg,
        "main",
        {
          ...route,
          sessionKey: selected.sessionKey,
          sourceConversation: selected.sourceConversation,
        },
        { boundConversationKey: selected.conversationKey },
      ),
    ]);
    const topic = { ok: true, to: "-1002222222222", threadId: 77 };
    expect(report).toMatchObject(topic);
    expect(alert).toMatchObject(topic);
  });
});

it("clears a retained alert account when a declaration moves the report", async () => {
  await withCronGatewayState(async (fixture) => {
    const policy = { after: 4, cooldownMs: 60_000, accountId: "slack-alerts" };
    for (const [failureAlert, expected] of [
      [policy, { after: 4, cooldownMs: 60_000 }],
      [
        { ...policy, channel: "slack", to: "C456" },
        { ...policy, channel: "slack", to: "C456" },
      ],
      [false, false],
    ] as const) {
      const input = makeCronJob({
        id: crypto.randomUUID(),
        declarationKey: crypto.randomUUID(),
        delivery: { mode: "announce", channel: "slack", to: "C123" },
        failureAlert,
      });
      const job = await fixture.cron.add(input);
      const next = {
        ...input,
        delivery: { mode: "announce" as const, channel: "telegram", to: "42" },
      };
      expect(await fixture.cron.add(next)).toMatchObject({ id: job.id, updated: true });
      expect((await readJob(fixture, job.id))?.failureAlert).toEqual(expected);
      expect(await fixture.cron.add(next)).toMatchObject({ id: job.id, updated: false });
    }
  });
});

it.each([
  ["the report topic back in its last-channel chat", "last", "telegram:", tg, c, tg, 77],
  ["the report topic back in its inferred-channel chat", undefined, "tg:", tg, c, tg, 77],
  ["its topic in the same chat on the last channel", tg, "", tg, b, "last", 41],
  ["its topic in the same topic address", tg, "", tg, `${b}:topic:41`, "last", 41],
  ["its topic when neither address names a channel", tg, "", "last", `${b}:topic:41`, "last", 41],
] as const)(
  "a re-declared alert uses %s",
  async (_name, channel, prefix, firstChannel, firstChat, alertChannel, threadId) => {
    await withCronGatewayState(async (fixture) => {
      const report = { mode: "announce" as const, channel, to: `${prefix}${b}`, threadId: 77 };
      const alertTo = (alert: { channel: string; to: string }) => ({
        ...report,
        failureDestination: { mode: "announce" as const, ...alert },
      });
      const input = makeCronJob({
        id: crypto.randomUUID(),
        declarationKey: crypto.randomUUID(),
        delivery: alertTo({ channel: firstChannel, to: firstChat }),
        failureAlert: { after: 1, threadId: 41 },
      });
      const job = await fixture.cron.add(input);
      const delivery = alertTo({ channel: alertChannel, to: b });
      const next = { ...input, delivery, failureAlert: undefined };
      expect(await fixture.cron.add(next)).toMatchObject({ id: job.id, updated: true });
      expect((await readJob(fixture, job.id))?.failureAlert).toEqual({ after: 1, threadId });
    });
  },
);

it.each([
  ["keeps its topic when a username changes case", tg, b, "@FixtureNews", "@fixturenews", 41],
  ["keeps its topic when a name may be the same chat", tg, b, "@FixtureNews", c, 41],
  [
    "keeps its topic on a channel with other names",
    "mattermost",
    "channel:r",
    "channel:ops",
    "#ops",
    41,
  ],
  ["keeps its topic when another channel reads a number", "whatsapp", "1", "1555", "-1555", 41],
  ["keeps its topic when no channel says how to read a number", "last", b, "1555", "-1555", 41],
  ["keeps its topic when an ID gains a zero", tg, b, c, "-01003333333333", 41],
  ["keeps its topic when an address loses it", "last", b, "fixturechat:41", "fixturechat", 41],
  [
    "keeps its topic when its chat may have two usernames",
    tg,
    b,
    "@FixtureNews",
    "@FixtureOps",
    41,
  ],
  ["uses the configured alert topic", tg, b, c, undefined, undefined],
  ["uses the configured topic of a repeated address", tg, b, c, b, undefined],
] as const)(
  "a re-declared alert %s",
  async (_name, channel, reportTo, firstTo, nextTo, threadId) => {
    await withCronGatewayState(async (fixture) => {
      fixture.state.deps.cronConfig = {
        failureAlert: { enabled: true, channel: tg, to: b, threadId: 88 },
      };
      const report = {
        mode: "announce" as const,
        channel: channel === "last" ? tg : channel,
        to: reportTo,
        threadId: 77,
      };
      const alertTo = (to: string) => ({
        ...report,
        failureDestination: { mode: "announce" as const, channel, to },
      });
      const input = makeCronJob({
        id: crypto.randomUUID(),
        declarationKey: crypto.randomUUID(),
        delivery: alertTo(firstTo),
        failureAlert: { after: 1, threadId: 41 },
      });
      const job = await fixture.cron.add(input);
      const delivery = nextTo ? alertTo(nextTo) : report;
      const next = { ...input, delivery, failureAlert: undefined };
      expect(await fixture.cron.add(next)).toMatchObject({ id: job.id, updated: true });
      expect((await readJob(fixture, job.id))?.failureAlert).toEqual({ after: 1, threadId });
    });
  },
);

it.each([
  ["the configured topic", b, undefined, 88],
  ["the topic in its address", "fixturechat", { to: "fixturechat:topic:88" }, undefined],
] as const)("an alert that leaves another channel uses %s", async (_name, to, next, threadId) => {
  await withCronGatewayState(async (fixture) => {
    fixture.state.deps.cronConfig = {
      failureAlert: { enabled: true, channel: tg, to: b, threadId: 88, accountId: "tg-alerts" },
    };
    const report = { mode: "announce" as const, channel: tg, to, threadId: 77 };
    const alertTo = (route: { channel: string; to?: string; threadId?: number }) => ({
      ...report,
      failureDestination: { mode: "announce" as const, ...route },
    });
    const input = makeCronJob({
      id: crypto.randomUUID(),
      declarationKey: crypto.randomUUID(),
      delivery: alertTo({ channel: "slack", to: "channel:C123" }),
      failureAlert: { after: 1, accountId: "slack-alerts", threadId: 41 },
    });
    const job = await fixture.cron.add(input);
    const delivery = next ? alertTo({ channel: tg, ...next }) : report;
    await fixture.cron.add({ ...input, delivery, failureAlert: undefined });
    const saved = expectDefined(await readJob(fixture, job.id), "saved job");
    expect(saved.failureAlert).toEqual({ after: 1 });
    expect(resolveFailureAlert(fixture.state, saved)?.threadId).toBe(threadId);
  });
});

it("keeps the topic when a muted report never named the old chat", async () => {
  await withCronGatewayState(async (fixture) => {
    fixture.state.deps.cronConfig = { delivery: { channel: tg, to: b, threadId: 77 } };
    const alertTo = (to?: string) => ({
      mode: "none" as const,
      failureDestination: { mode: "announce" as const, channel: tg, to },
    });
    const input = makeCronJob({
      id: crypto.randomUUID(),
      declarationKey: crypto.randomUUID(),
      delivery: alertTo(),
      failureAlert: { after: 1, threadId: 41 },
    });
    const job = await fixture.cron.add(input);
    await fixture.cron.add({ ...input, delivery: alertTo(c), failureAlert: undefined });
    expect((await readJob(fixture, job.id))?.failureAlert).toEqual({ after: 1, threadId: 41 });
  });
});

it.each([
  ["has another topic in its address", { mode: "announce", to: `${b}:topic:42`, threadId: 1 }],
  ["is muted", { mode: "none", to: b, threadId: 77 }],
] as const)(
  "a returning alert without an address uses the topic of a report that %s",
  async (_name, route) => {
    await withCronGatewayState(async (fixture) => {
      const alertTo = (channel: string, to?: string) => ({
        ...route,
        channel: tg,
        failureDestination: { mode: "announce" as const, channel, to },
      });
      const input = makeCronJob({
        id: crypto.randomUUID(),
        declarationKey: crypto.randomUUID(),
        delivery: alertTo("slack", "channel:C123"),
        failureAlert: { after: 1, threadId: 41 },
      });
      const job = await fixture.cron.add(input);
      await fixture.cron.add({ ...input, delivery: alertTo(tg), failureAlert: undefined });
      const { threadId } = route;
      expect((await readJob(fixture, job.id))?.failureAlert).toEqual({ after: 1, threadId });
    });
  },
);

it.each([
  ["does not use a configured address it has discarded", undefined, `${b}:topic:42`, tg, 77],
  [
    "uses the topic in a configured address with spaces",
    tg,
    ` ${b}:topic:88 `,
    undefined,
    undefined,
  ],
] as const)("a returning alert %s", async (_name, channel, to, nextChannel, threadId) => {
  await withCronGatewayState(async (fixture) => {
    fixture.state.deps.cronConfig = { failureAlert: { enabled: true, channel, to } };
    const reportTo = nextChannel ? `${b}:topic:42` : b;
    const report = { mode: "announce" as const, channel: tg, to: reportTo, threadId: 77 };
    const alertTo = (route: { channel: string; to?: string }) => ({
      ...report,
      failureDestination: { mode: "announce" as const, ...route },
    });
    const input = makeCronJob({
      id: crypto.randomUUID(),
      declarationKey: crypto.randomUUID(),
      delivery: alertTo({ channel: tg, to: c }),
      failureAlert: { after: 1, threadId: 41 },
    });
    const job = await fixture.cron.add(input);
    const delivery = nextChannel ? alertTo({ channel: nextChannel }) : report;
    await fixture.cron.add({ ...input, delivery, failureAlert: undefined });
    expect((await readJob(fixture, job.id))?.failureAlert).toEqual({ after: 1, threadId });
  });
});

it("uses the configured alert topic when the report has the same default", async () => {
  await withCronGatewayState(async (fixture) => {
    const route = { channel: tg, to: b, threadId: 88 };
    fixture.state.deps.cronConfig = { delivery: route, failureAlert: { enabled: true, ...route } };
    const report = { mode: "announce" as const };
    const input = makeCronJob({
      id: crypto.randomUUID(),
      declarationKey: crypto.randomUUID(),
      delivery: { ...report, failureDestination: { ...report, channel: tg, to: c } },
      failureAlert: { after: 1, threadId: 41 },
    });
    const job = await fixture.cron.add(input);
    await fixture.cron.add({ ...input, delivery: report, failureAlert: undefined });
    const saved = expectDefined(await readJob(fixture, job.id), "saved job");
    expect(resolveFailureAlert(fixture.state, saved)).toMatchObject(route);
  });
});

it("drops the topic of another channel when the new route has no address yet", async () => {
  await withCronGatewayState(async (fixture) => {
    const report = { mode: "announce" as const, channel: "slack", to: "channel:C123" };
    const input = makeCronJob({
      id: crypto.randomUUID(),
      declarationKey: crypto.randomUUID(),
      delivery: report,
      failureAlert: { after: 1, threadId: 41 },
    });
    const job = await fixture.cron.add(input);
    const route = { mode: "announce" as const, channel: tg, threadId: 88 };
    const delivery = { ...report, failureDestination: route };
    await fixture.cron.add({ ...input, delivery, failureAlert: undefined });
    const saved = expectDefined(await readJob(fixture, job.id), "saved job");
    expect(saved.failureAlert).toEqual({ after: 1 });
    expect(resolveFailureAlert(fixture.state, saved)?.threadId).toBe(88);
  });
});

it.each([
  ["channel", { channel: tg }, { threadId: 41 }],
  ["account", { accountId: "ops" }, { channel: tg, accountId: "news", threadId: 88 }],
] as const)(
  "keeps the topic when a carried %s hides the new one",
  async (_name, carried, route) => {
    await withCronGatewayState(async (fixture) => {
      const report = { mode: "announce" as const, channel: tg, to: b, threadId: 77 };
      const alertTo = (next: { channel?: string; to: string; threadId?: number }) => ({
        ...report,
        failureDestination: { mode: "announce" as const, ...next },
      });
      const failureAlert = { after: 1, threadId: 41, ...carried };
      const input = makeCronJob({
        id: crypto.randomUUID(),
        declarationKey: crypto.randomUUID(),
        delivery: alertTo({ channel: tg, to: c }),
        failureAlert,
      });
      const job = await fixture.cron.add(input);
      const delivery = alertTo({ to: b, ...route });
      await fixture.cron.add({ ...input, delivery, failureAlert: undefined });
      expect((await readJob(fixture, job.id))?.failureAlert).toEqual(failureAlert);
    });
  },
);

it.each([
  ["its topic", tg, "-1001", {}],
  ["its topic and another channel's account", "slack", "channel:C123", { accountId: "ops" }],
] as const)(
  "keeps a re-declared owned alert with only %s out of owner repair",
  async (_name, channel, to, account) => {
    await withCronGatewayState(async (fixture) => {
      fixture.state.deps.cronConfig = { failureAlert: { enabled: true, channel: tg, to: c } };
      const report = { mode: "announce" as const, channel: tg, to: b, threadId: 77 };
      const input = makeCronJob({
        id: crypto.randomUUID(),
        declarationKey: crypto.randomUUID(),
        owner: { sessionKey: "agent:main:owner" },
        delivery: { ...report, failureDestination: { mode: "announce", channel, to } },
        failureAlert: { after: 1, threadId: 41, ...account },
      });
      const job = await fixture.cron.add(input);
      await fixture.cron.add({ ...input, delivery: report, failureAlert: undefined });
      expect((await readJob(fixture, job.id))?.failureAlert).toEqual({ after: 1, threadId: 41 });
    });
  },
);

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
    delivery: {
      ...primaryDelivery,
      bestEffort: false,
      failureDestination: { channel: failureDestination.channel, to: failureDestination.to },
    },
  });
  apply({
    status: "ok",
    deliveryAttempted: true,
    delivered: false,
    deliveryError: "topic closed",
    delivery: {
      intended: {
        channel: primaryDelivery.channel,
        to: primaryDelivery.to,
        accountId: primaryDelivery.accountId,
        threadId: 42,
      },
      resolved: {
        ok: true,
        channel: primaryDelivery.channel,
        to: "19098680:topic:42",
        accountId: primaryDelivery.accountId,
        threadId: 42,
      },
    },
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
