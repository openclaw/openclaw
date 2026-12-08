import type {
  PluginDoctorCronJob,
  PluginDoctorStateMigration,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { expect, it, vi } from "vitest";
import { dreamingCronMigration } from "./doctor-dreaming-cron.js";

it("retires only generated Dreaming jobs across partitions and leaves authored payloads intact", async () => {
  const token = "__openclaw_memory_core_short_term_promotion_dream__";
  const job = (id: string, definition: Record<string, unknown>): PluginDoctorCronJob => ({
    id,
    storeKey: id === "legacy" ? "/retained/cron/jobs.json" : "/current/cron/jobs.json",
    sortOrder: 1,
    definition,
    definitionJson: JSON.stringify(definition),
  });
  const owned = {
    declarationKey: "memory-core:memory-dreaming-promotion",
    payload: { kind: "agentTurn", message: token },
  };
  const jobs = [
    job("declared", owned),
    job("legacy", {
      name: "Memory Light Dreaming",
      payload: { kind: "systemEvent", text: "__openclaw_memory_core_light_sleep__" },
    }),
    job("authored", {
      ...owned,
      payload: { kind: "agentTurn", message: "Write my weekly summary" },
    }),
    job("lookalike", {
      name: "Memory Dreaming Promotion",
      payload: { kind: "agentTurn", message: "My notes" },
    }),
    job("other-plugin", { ...owned, declarationKey: "other-plugin:job" }),
  ];
  const inventory = { jobs };
  const repairCronJobs = vi.fn(async () => ({ changed: 2, backupPath: "/backup.sqlite" }));
  const input: Parameters<PluginDoctorStateMigration["migrateLegacyState"]>[0] = {
    config: {},
    env: {},
    stateDir: "/state",
    oauthDir: "/state/credentials",
    context: {
      inspectCronJobs: async () => inventory,
      repairCronJobs,
      openPluginStateKeyedStore() {
        throw new Error("Not used by cron retirement");
      },
    },
  };
  await dreamingCronMigration.detectLegacyState(input);
  expect(repairCronJobs).not.toHaveBeenCalled();
  await dreamingCronMigration.migrateLegacyState(input);
  expect(repairCronJobs).toHaveBeenCalledWith(inventory, [
    { job: jobs[0], definition: null },
    { job: jobs[1], definition: null },
  ]);
  jobs.splice(0, 2);
  repairCronJobs.mockClear();
  await dreamingCronMigration.migrateLegacyState(input);
  expect(repairCronJobs).not.toHaveBeenCalled();
});
