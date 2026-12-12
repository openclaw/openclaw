// Failure destinations accept explicit threads without changing legacy routes.
import assert from "node:assert/strict";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import type { CronConfig } from "../config/types.cron.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { resolveFailureDestination } from "./delivery-plan.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { normalizeCronJobPatch } from "./normalize.js";
import { toPublicCronJob } from "./public-job.js";
import { cronTestDeps } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import {
  createCronStoreHarness,
  createNoopLogger,
  writeCronStoreSnapshot,
} from "./service.test-harness.js";
import { mergeCronDelivery, mergeCronFailureAlert } from "./service/delivery-merge.js";
import { finalizeCronFailureNotifications, resolveFailureAlert } from "./service/failure-alerts.js";
import type { DeferredCronNotifications } from "./service/state.js";
import { loadCronJobsStore } from "./store.js";
import { deliveryToJson } from "./store/delivery-codec.js";
import type { CronDelivery, CronJob, CronJobPatch } from "./types.js";

const target = { channel: "telegram", to: "-100123456789" };
const route = { ...target, threadId: 41 };
const primary: CronDelivery = { mode: "announce", ...target, threadId: 7 };
const alert = (
  cronConfig: CronConfig = {},
  overrides: Partial<CronJob> & { createdActor?: SessionCreatedActor } = {},
) =>
  resolveFailureAlert(
    { deps: { cronConfig, defaultAgentId: "main" } },
    makeCronJob({ agentId: "ops", delivery: primary, ...overrides }),
  );

describe("failure destination threads", () => {
  const { makeStorePath } = createCronStoreHarness();

  async function update(
    job: CronJob,
    patch: CronJobPatch,
    cronConfig: CronConfig = {},
    configuredChannels?: string[],
  ) {
    const { storePath } = await makeStorePath();
    await writeCronStoreSnapshot({ storePath, jobs: [job] });
    const cron = new CronService(
      cronTestDeps({
        storePath,
        cronEnabled: false,
        defaultAgentId: "main",
        cronConfig,
        listConfiguredChannels: configuredChannels ? () => configuredChannels : undefined,
        resolveOriginDeliveryContext: ({ sessionKey }) =>
          sessionKey === `agent:main:telegram:group:${target.to}` ? target : undefined,
      }),
    );
    await cron.update(job.id, patch);
    cron.stop();
    await closeOpenClawAgentDatabasesAsync(path.dirname(path.dirname(storePath)));
    const [saved] = (await loadCronJobsStore(storePath)).jobs;
    assert(saved);
    return saved;
  }

  it("keeps a separate failure topic when the sole configured channel supplies Telegram", async () => {
    const job = makeCronJob({
      delivery: { mode: "announce", channel: "last", to: target.to },
      failureAlert: { threadId: 41 },
    });
    const to = `telegram:${target.to}`;
    const named = await update(job, { delivery: { to, threadId: 77 } }, {}, ["telegram"]);
    expect(alert({}, named)).toMatchObject({ to, threadId: 41 });
    const bare = await update(named, { delivery: { to: target.to } }, {}, ["telegram"]);
    expect(alert({}, bare)).toMatchObject({ to: target.to, threadId: 41 });
  });

  it.each([
    ["telegram", undefined, target.to, 41],
    ["telegram", undefined, "-1002222222222", 77],
    ["last", target.to, target.to, 41],
    ["telegram", "-1002222222222", null, undefined],
  ] as const)(
    "routes failures from %s recipient %s to %s",
    async (channel, before, chat, threadId) => {
      const job = makeCronJob({
        sessionKey: `agent:main:telegram:group:${target.to}`,
        delivery: { mode: "announce", channel, to: before },
        failureAlert: { threadId: 41 },
      });
      const to = chat ? `telegram:${chat}` : null;
      const updated = await update(job, { delivery: { to, threadId: chat ? 77 : null } });
      expect(alert({}, updated)).toMatchObject({ to: to ?? undefined, threadId });
    },
  );

  it.each([
    ["global", { failureAlert: route }, {}],
    [
      "agent",
      { failureAlert: { ...route, threadId: 1 }, agents: { ops: { failureAlert: route } } },
      {},
    ],
    [
      "creator",
      {
        agents: { ops: { failureAlert: { ...route, threadId: 2 } } },
        creators: { alice: { failureAlert: route } },
      },
      { createdActor: { type: "human", source: "profile", id: "alice" } },
    ],
    ["job", { failureAlert: { ...route, threadId: 3 } }, { failureAlert: route }],
    ["delivery", {}, { delivery: { ...primary, failureDestination: route } }],
  ] as const)("uses the %s thread instead of the primary thread", (_name, config, job) => {
    expect(alert(config, job)).toMatchObject({ ...route, alternateRoute: true });
  });

  it("does not inherit a thread from a different scoped destination", () => {
    expect(
      alert({
        failureAlert: route,
        agents: { ops: { failureAlert: { channel: "slack", to: "C1" } } },
      }),
    ).toMatchObject({ channel: "slack", to: "C1", threadId: undefined });
  });

  it.each([
    [{ to: "other" }, undefined],
    [{ accountId: "another-bot" }, undefined],
    [{ channel: "slack", to: "C1" }, undefined],
    [{ mode: "webhook", to: "https://example.com/notify" }, undefined],
    [{ to: "other", threadId: 42 }, 42],
    [{ threadId: undefined }, undefined],
  ] as const)("does not carry a thread across a route change: %j", (override, expected) => {
    const job = makeCronJob({ delivery: { ...primary, failureDestination: override } });
    expect(resolveFailureDestination(job, route)?.threadId).toBe(expected);
  });

  it("deduplicates the same explicit thread but not another topic", () => {
    expect(alert({ failureAlert: { ...target, threadId: "7" } })?.alternateRoute).toBe(false);
    expect(alert({ failureAlert: route })?.alternateRoute).toBe(true);
  });

  it("keeps the creating conversation route when no new defaults are configured", () => {
    expect(alert()).toMatchObject({ ...target, threadId: 7, alternateRoute: false });
    expect(alert({}, { failureAlert: false })).toBeNull();
    expect(alert({}, { delivery: { mode: "none" } })).toBeNull();
  });

  it("keeps legacy encoded Telegram topics untouched", () => {
    const encoded = { channel: "telegram", to: "-100123456789:topic:41" };
    expect(alert({ failureAlert: encoded })).toMatchObject({ ...encoded, threadId: undefined });
  });

  it.each([
    ["telegram:-1002222222222", {}, 77],
    ["telegram:-1002222222222", { failureAlert: { threadId: 42 } }, 42],
    [`telegram:${target.to}`, {}, 41],
  ] as const)(
    "routes inherited failure alerts after moving to %s with %j",
    async (to, patch, threadId) => {
      const job = makeCronJob({ delivery: primary, failureAlert: { threadId: 41 } });
      const updated = await update(job, { delivery: { to, threadId: 77 }, ...patch });
      expect(alert({}, updated)).toMatchObject({ to, threadId });
    },
  );

  it.each([
    [{ failureAlert: { threadId: 99 } }, {}],
    [{}, { accountId: "other-bot" }],
  ] as const)("keeps the new topic over other routing fields %j %j", async (cronConfig, fields) => {
    const job = makeCronJob({ delivery: primary, failureAlert: { threadId: 41, ...fields } });
    const to = "telegram:-1002222222222";
    const updated = await update(job, { delivery: { to, threadId: 77 } }, cronConfig);
    expect(alert(cronConfig, updated)).toMatchObject({ to, threadId: 77, ...fields });
  });

  it("does not copy an announcement topic to a separately selected failure chat", async () => {
    const job = makeCronJob({ delivery: primary, failureAlert: { threadId: 41 } });
    const failureDestination = { channel: "telegram", to: "-1003333333333" };
    const updated = await update(job, {
      delivery: { to: "-1002222222222", threadId: 77, failureDestination },
    });
    expect(alert({}, updated)).toMatchObject({ ...failureDestination, threadId: undefined });
  });

  it("uses the new topic when announcements resume after a move", async () => {
    const job = makeCronJob({
      delivery: { ...primary, mode: "none" },
      failureAlert: { threadId: 41 },
    });
    const to = "-1002222222222";
    const updated = await update(job, { delivery: { to, threadId: 77 } });
    const resumed = await update(updated, { delivery: { mode: "announce" } });
    expect(alert({}, resumed)).toMatchObject({ to, threadId: 77 });
  });

  it("follows the configured announcement destination after the explicit route is cleared", async () => {
    const delivery = { channel: "telegram", to: "-1002222222222", threadId: 77 };
    const cronConfig = { delivery };
    const job = makeCronJob({ delivery: primary, failureAlert: { threadId: 41 } });
    const updated = await update(
      job,
      { delivery: { channel: null, to: null, threadId: null } },
      cronConfig,
    );
    expect(alert(cronConfig, updated)).toMatchObject(delivery);
  });

  it.each([
    ["telegram:-1002222222222:topic:77", undefined, {}],
    ["telegram:-1002222222222", 99, { channel: "telegram" }],
  ] as const)("follows the next topic after moving to %s", async (to, threadId, fields) => {
    const cronConfig = { failureAlert: { channel: "telegram", threadId: 99 } };
    const job = makeCronJob({ delivery: primary, failureAlert: { ...fields, threadId: 41 } });
    const updated = await update(
      job,
      { delivery: threadId == null ? { to } : { to, threadId } },
      cronConfig,
    );
    expect(alert(cronConfig, updated)).toMatchObject({ to, threadId });
    const delivery = { to: "telegram:-1003333333333", threadId: 88 };
    const moved = await update(updated, { delivery }, cronConfig);
    expect(alert(cronConfig, moved)).toMatchObject(delivery);
  });

  it.each([
    ["telegram:-1002222222222", 77, "both"],
    ["telegram:-1002222222222", 77, "clear"],
    ["telegram:-1002222222222:topic:77", undefined, "alert"],
    ["telegram:-1002222222222", undefined, "destination"],
  ] as const)(
    "keeps a direct alert after moving to %s with topic %s",
    async (to, threadId, layer) => {
      const job = makeCronJob({
        owner: { sessionKey: "agent:main:main" },
        delivery:
          layer === "alert" ? primary : { ...primary, failureDestination: { threadId: 40 } },
        failureAlert: layer === "destination" ? undefined : { threadId: 41 },
        state: { consecutiveErrors: 1 },
      });
      const updated = await update(job, {
        delivery: {
          to,
          ...(threadId == null ? {} : { threadId }),
          ...(layer === "clear" ? { failureDestination: { threadId: null } } : {}),
        },
      });
      expect(alert({}, updated)).toMatchObject({ to, threadId });
      expect(toPublicCronJob(updated)).not.toHaveProperty("directFailureAlert");
      const moved = await update(updated, { delivery: { channel: "slack", to: "C123" } });
      const deferredNotifications: DeferredCronNotifications = [];
      finalizeCronFailureNotifications(
        { deps: { nowMs: Date.now, log: createNoopLogger() } },
        {
          job: moved,
          alertConfig: alert({}, moved),
          result: { status: "error", startedAt: Date.now() },
          completionStatus: "failed",
          deferredNotifications,
        },
      );
      expect(deferredNotifications).toMatchObject([
        { kind: "failure-alert", route: { channel: "slack", to: "C123", threadId: undefined } },
      ]);
      const cleared = await update(moved, { failureAlert: null });
      expect(cleared.directFailureAlert).toBeUndefined();
    },
  );

  it("normalizes, merges and persists explicit threads and clears", () => {
    const patch = normalizeCronJobPatch({ delivery: { failureDestination: { threadId: " 41 " } } });
    assert(patch);
    expect(patch.delivery?.failureDestination?.threadId).toBe("41");
    const delivery = mergeCronDelivery(primary, { failureDestination: route }, "announce");
    assert(delivery);
    expect(deliveryToJson(delivery).failureDestination).toMatchObject(route);
    const cleared = mergeCronDelivery(
      delivery,
      { failureDestination: { threadId: null } },
      "announce",
    );
    assert(cleared);
    expect(cleared.failureDestination).toMatchObject({ ...target, threadId: undefined });
    expect(deliveryToJson(cleared).failureDestination).toMatchObject({ threadId: null });
    expect(mergeCronFailureAlert(route, { threadId: null })).toEqual(target);
    expect(mergeCronFailureAlert(undefined, { threadId: 42 })).toMatchObject({ threadId: 42 });
    const other = { ...target, to: "other" };
    expect(mergeCronFailureAlert(route, { to: other.to })).toEqual(other);
    expect(mergeCronFailureAlert(route, { to: route.to })).toEqual(route);
    expect(mergeCronFailureAlert(route, { to: other.to, threadId: 42 })).toMatchObject({
      ...other,
      threadId: 42,
    });
  });
});
