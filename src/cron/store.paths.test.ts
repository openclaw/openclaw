import { StatementSync } from "node:sqlite";
import { expect, it } from "vitest";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { writeConfigMachineStateAsync } from "../state/config-machine-state-async.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createDefaultProactiveJob } from "./default-proactive-job.js";
import { saveProactiveJobsForTest } from "./proactive-job.test-support.js";
import {
  resolveCronJobsStorePathFromConfigAsync,
  resolveCronStoreKeyAsync,
  resolveCronStoreSelectionAsync,
  resolveDefaultCronStorePath,
} from "./store/paths.js";

it("prepares the current cron partition through the worker after each committed change", async () => {
  await withOpenClawTestState({ label: "cron-path-worker" }, async (state) => {
    const first = state.statePath("first", "jobs.json");
    const second = state.statePath("second", "jobs.json");
    await writeConfigMachineStateAsync("cron.store", first, { env: state.env });
    const observation = observeSqliteReadSql(StatementSync.prototype);
    try {
      expect(await resolveCronJobsStorePathFromConfigAsync({}, state.env)).toBe(first);
      await writeConfigMachineStateAsync("cron.store", second, { env: state.env });
      expect(await resolveCronJobsStorePathFromConfigAsync({}, state.env)).toBe(second);
      expect(
        await resolveCronJobsStorePathFromConfigAsync({ cron: { store: first } }, state.env),
      ).toBe(first);
      expect(observation.queries.filter((sql) => sql.includes('"config_machine_state"'))).toEqual(
        [],
      );
    } finally {
      observation.restore();
    }

    const retained = state.statePath("retained", "jobs.json");
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" } },
        entries: { main: {} },
      },
    };
    await saveProactiveJobsForTest(retained, [createDefaultProactiveJob(cfg, "main", 1)]);
    openOpenClawStateDatabase({ env: state.env })
      .db.prepare(
        "DELETE FROM config_machine_state WHERE state_key IN ('cron.store', 'cron.defaultStoreKey')",
      )
      .run();
    await closeStateDatabaseForTest();
    const workEnv = { ...state.env, OPENCLAW_PROFILE: "work" };
    expect(await resolveCronStoreSelectionAsync(undefined, workEnv)).toMatchObject({
      status: "unresolved",
      message: expect.stringContaining("openclaw --profile work doctor --fix"),
    });
    await expect(resolveCronStoreKeyAsync(undefined, workEnv)).rejects.toThrow(
      "openclaw --profile work doctor --fix",
    );
    const defaultPath = resolveDefaultCronStorePath(workEnv);
    const [work, other] = await Promise.all([
      resolveCronStoreSelectionAsync(defaultPath, workEnv),
      resolveCronStoreSelectionAsync(defaultPath, { ...state.env, OPENCLAW_PROFILE: "other" }),
    ]);
    expect(work).toMatchObject({
      message: expect.stringContaining("openclaw --profile work doctor --fix"),
    });
    expect(other).toMatchObject({
      message: expect.stringContaining("openclaw --profile other doctor --fix"),
    });
  });
});
