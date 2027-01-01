import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveCronDeliveryPlan } from "../../../cron/delivery-plan.js";
import { cronChatTarget } from "../../../cron/delivery-target-validation.js";
import { makeCronJob } from "../../../cron/delivery.test-helpers.js";
import { resolveDeliveryTarget } from "../../../cron/isolated-agent/delivery-target.js";
import { loadCronJobsStore, saveCronJobsStore } from "../../../cron/store.js";
import type { CronJob } from "../../../cron/types.js";
import { acquireGatewayStateOwner } from "../../../infra/gateway-state-owner.js";
import { createTargetsTestRegistry } from "../../../infra/outbound/targets.test-helpers.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../../plugins/runtime.js";
import { resolveOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { createOpenClawDatabaseMaintenanceScope } from "../../../state/openclaw-state-db-async-lifecycle.js";
import { openOpenClawStateDatabase } from "../../../state/openclaw-state-db.js";
import { createOutboundTestPlugin } from "../../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../../utils/delivery-context.shared.js";
import { resolveNamedQQBotDefaultAccount } from "./legacy-config-migrations.qqbot-account.js";
import { repairQQBotCronAccounts } from "./qqbot-cron-accounts.js";

const registry = captureActivePluginRegistrySnapshot();
afterEach(() => restoreActivePluginRegistrySnapshot(registry));

const to = "qqbot:c2c:W1";
const other = "qqbot:c2c:M9";
const announce = { mode: "announce", channel: "qqbot", to } as const;

const jobs: Array<[id: string, before: Partial<CronJob>, after?: Partial<CronJob>]> = [
  ["unnamed", { delivery: announce }, { delivery: { ...announce, accountId: "work" } }],
  [
    "off",
    { enabled: false, delivery: announce },
    { enabled: false, delivery: { ...announce, accountId: "work" } },
  ],
  [
    "prefix-only",
    { delivery: { mode: "announce", to } },
    { delivery: { mode: "announce", to, accountId: "work" } },
  ],
  [
    "failure-notices",
    {
      delivery: { mode: "none", failureDestination: { channel: "qqbot", to } },
      failureAlert: { channel: "qqbot", to: other },
    },
    {
      delivery: { mode: "none", failureDestination: { channel: "qqbot", to } },
      failureAlert: { channel: "qqbot", to: other, accountId: "work" },
    },
  ],
  [
    "alert-inherits-named",
    {
      delivery: {
        ...announce,
        to: other,
        accountId: "default",
        failureDestination: { channel: "qqbot", to },
      },
      failureAlert: { channel: "qqbot", to: other },
    },
  ],
  [
    "failure-destination",
    { delivery: { mode: "none", failureDestination: { channel: "qqbot", to } } },
    {
      delivery: { mode: "none", failureDestination: { channel: "qqbot", to, accountId: "work" } },
    },
  ],
  [
    "own-alert",
    {
      delivery: { mode: "none", failureDestination: { channel: "telegram", to: "123" } },
      failureAlert: { channel: "qqbot", to: other },
    },
    {
      delivery: { mode: "none", failureDestination: { channel: "telegram", to: "123" } },
      failureAlert: { channel: "qqbot", to: other, accountId: "work" },
    },
  ],
  [
    "configured-alert",
    {
      agentId: "alerting",
      delivery: { mode: "none" },
      failureAlert: { channel: "qqbot", to: other },
    },
  ],
  [
    "own-chat",
    {
      agentId: "talking",
      sessionTarget: "session:agent:talking:chat",
      sessionKey: "agent:talking:main",
      delivery: announce,
    },
  ],
  ["unreadable", { name: "Unreadable", agentId: "damaged", delivery: announce }],
  ["named", { delivery: { ...announce, accountId: "default" } }],
  [
    "prefix-only-named",
    {
      delivery: { mode: "announce", to, accountId: "default" },
      failureAlert: { channel: "qqbot", to },
    },
  ],
  [
    "inherits-named",
    { delivery: { ...announce, accountId: "default" }, failureAlert: { channel: "qqbot", to } },
  ],
  ["last-chat", { agentId: "chatting", delivery: announce }],
  ["bound", { agentId: "bound", delivery: announce }],
  ["other-channel", { delivery: { mode: "announce", channel: "telegram", to: "123" } }],
  ["no-recipient", { delivery: { mode: "announce", channel: "last" } }],
  ["webhook", { delivery: { mode: "webhook", to: "https://example.com/hook" } }],
];

it("keeps the previous default bot only for automations that relied on it", async () => {
  await withOpenClawTestState({ label: "qqbot-cron-accounts" }, async (state) => {
    const cfg: OpenClawConfig = {
      agents: {
        entries: { main: {}, chatting: {}, talking: {}, alerting: {}, bound: {}, damaged: {} },
      },
      cron: {
        agents: { alerting: { failureAlert: { channel: "qqbot", accountId: "default" } } },
      },
      bindings: [{ agentId: "bound", match: { channel: "qqbot", accountId: "default" } }],
    };
    await state.writeConfig(cfg);
    for (const [agentId, chat] of [
      ["chatting", "main"],
      ["talking", "chat"],
    ] as const) {
      await replaceSessionEntry(
        {
          storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
          sessionKey: `agent:${agentId}:${chat}`,
          env: state.env,
        },
        {
          sessionId: "chat",
          updatedAt: 1,
          delivery: normalizeSessionDeliveryState({
            context: { channel: "qqbot", to: other, accountId: "default" },
          }),
        },
      );
    }
    const damaged = resolveOpenClawAgentSqlitePath({ agentId: "damaged", env: state.env });
    fs.mkdirSync(path.dirname(damaged), { recursive: true });
    fs.writeFileSync(damaged, "not a SQLite database");
    const store = state.statePath("cron", "jobs.json");
    const inactive = state.statePath("cron", "inactive.json");
    await saveCronJobsStore(inactive, {
      version: 1,
      jobs: [makeCronJob({ agentId: "main", delivery: announce })],
    });
    const inactiveBefore = await loadCronJobsStore(inactive);
    await saveCronJobsStore(store, {
      version: 1,
      jobs: jobs.map(([id, fields]) => makeCronJob({ id, agentId: "main", ...fields })),
    });
    const before = (await loadCronJobsStore(store)).jobs;
    const chosenBots = async (defaultAccount: string) => {
      const plugin = createOutboundTestPlugin({
        id: "qqbot",
        outbound: {
          deliveryMode: "direct",
          sendText: async () => ({ channel: "qqbot", messageId: "fixture" }),
          resolveTarget: ({ to: target }) => ({ ok: true, to: target ?? other }),
        },
        messaging: { targetPrefixes: ["qqbot"] },
      });
      plugin.config.defaultAccountId = () => defaultAccount;
      setActivePluginRegistry(createTargetsTestRegistry([plugin]));
      const bots: string[] = [];
      for (const job of (await loadCronJobsStore(store)).jobs) {
        const plan = resolveCronDeliveryPlan(job);
        if (job.id !== "unreadable" && plan.mode === "announce" && plan.channel === "qqbot") {
          const agentId = job.agentId ?? "main";
          const route = cronChatTarget(job, plan);
          const target = await resolveDeliveryTarget(cfg, agentId, route, { dryRun: true });
          expect(target, job.id).toMatchObject({ ok: true, to: plan.to?.replace("qqbot:", "") });
          bots.push(`${job.id}: ${target.accountId ?? "default"}`);
        }
      }
      return bots;
    };
    const botsBefore = await chosenBots("work");
    expect(botsBefore).toEqual(expect.arrayContaining(["unnamed: work", "prefix-only: work"]));
    expect(await chosenBots("default")).not.toEqual(botsBefore);
    setActivePluginRegistry(createTargetsTestRegistry([]));
    const owner = acquireGatewayStateOwner({ databasePath: openOpenClawStateDatabase().path });
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: owner.assertCurrent,
      assertDatabaseAccess: owner.assertDatabaseAccess,
    });
    try {
      await maintenance.run(async () => {
        const repair = () => repairQQBotCronAccounts({ cfg, accountId: "work" });
        const first = await repair();
        expect(first.warnings).toEqual([expect.stringContaining('in: automation "Unreadable" (')]);
        expect(first.changes).toEqual([expect.stringContaining("on 6 automation(s)")]);
        const after = (await loadCronJobsStore(store)).jobs;
        expect(after).toEqual(
          before.map((job) => Object.assign({}, job, jobs.find(([id]) => id === job.id)?.[2])),
        );
        expect(await chosenBots("default")).toEqual(botsBefore);
        expect(await loadCronJobsStore(inactive)).toEqual(inactiveBefore);
        expect(await repair()).toEqual({ changes: [], warnings: first.warnings });
      });
    } finally {
      await maintenance.close();
      owner.release();
    }
  });
});

it.each([
  ["work", { work: { appId: "3" } }, "work"],
  [" WORK ", { work: { appId: "3" } }, "work"],
  ["work", { work: {} }, undefined],
  ["gone", { work: { appId: "3" } }, undefined],
  ["default", { default: { appId: "2" } }, undefined],
  [undefined, { work: { appId: "3" } }, undefined],
])(
  "reads the previous default bot from defaultAccount=%s",
  (defaultAccount, accounts, expected) => {
    expect(
      resolveNamedQQBotDefaultAccount({ channels: { qqbot: { defaultAccount, accounts } } }),
    ).toBe(expected);
  },
);

it("names what it could not repair", async () => {
  await withOpenClawTestState({ label: "qqbot-cron-unresolved" }, async (state) => {
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
    };
    const store = state.statePath("cron", "jobs.json");
    await saveCronJobsStore(store, {
      version: 1,
      jobs: [makeCronJob({ agentId: "main", delivery: announce })],
    });
    const before = await loadCronJobsStore(store);
    for (const operation of ["INSERT", "UPDATE"]) {
      openOpenClawStateDatabase().db.exec(
        `CREATE TRIGGER block_${operation} BEFORE ${operation} ON cron_jobs BEGIN SELECT RAISE(ABORT, 'blocked'); END`,
      );
    }
    const result = await repairQQBotCronAccounts({ cfg, accountId: "work" });
    expect(result.changes).toEqual([]);
    expect(result.warnings).toEqual([expect.stringMatching(/"work".*in: saved automations \(/u)]);
    expect(await loadCronJobsStore(store)).toEqual(before);
  });
});
