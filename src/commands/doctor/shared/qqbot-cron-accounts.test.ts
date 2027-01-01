import path from "node:path";
import { expect, it } from "vitest";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { makeCronJob } from "../../../cron/delivery.test-helpers.js";
import { loadCronJobsStore, saveCronJobsStore } from "../../../cron/store.js";
import type { CronJob } from "../../../cron/types.js";
import { acquireGatewayStateOwner } from "../../../infra/gateway-state-owner.js";
import { createOpenClawDatabaseMaintenanceScope } from "../../../state/openclaw-state-db-async-lifecycle.js";
import { openOpenClawStateDatabase } from "../../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../../utils/delivery-context.shared.js";
import { resolveNamedQQBotDefaultAccount } from "./legacy-config-migrations.qqbot-account.js";
import { repairQQBotCronAccounts } from "./qqbot-cron-accounts.js";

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
      delivery: { mode: "none", failureDestination: { channel: "qqbot", to, accountId: "work" } },
      failureAlert: { channel: "qqbot", to: other, accountId: "work" },
    },
  ],
  ["named", { delivery: { ...announce, accountId: "default" } }],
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
      agents: { entries: { main: {}, chatting: {}, bound: {} } },
      bindings: [{ agentId: "bound", match: { channel: "qqbot", accountId: "default" } }],
    };
    await state.writeConfig(cfg);
    await replaceSessionEntry(
      {
        storePath: path.join(state.sessionsDir("chatting"), "sessions.json"),
        sessionKey: "agent:chatting:main",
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
    const store = state.statePath("cron", "jobs.json");
    await saveCronJobsStore(store, {
      version: 1,
      jobs: jobs.map(([id, fields]) => makeCronJob({ id, agentId: "main", ...fields })),
    });
    const before = (await loadCronJobsStore(store)).jobs;
    const owner = acquireGatewayStateOwner({ databasePath: openOpenClawStateDatabase().path });
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: owner.assertCurrent,
      assertDatabaseAccess: owner.assertDatabaseAccess,
    });
    try {
      await maintenance.run(async () => {
        const repair = () => repairQQBotCronAccounts({ cfg, accountId: "work", env: state.env });
        const first = await repair();
        expect(first.warnings).toEqual([]);
        expect(first.changes).toEqual([expect.stringContaining("on 4 automation(s)")]);
        const after = (await loadCronJobsStore(store)).jobs;
        expect(after).toEqual(
          before.map((job) => ({ ...job, ...jobs.find(([id]) => id === job.id)?.[2] })),
        );
        expect(await repair()).toEqual({ changes: [], warnings: [] });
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
