import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import { readGatewayLockProcessStartTime } from "../infra/gateway-lock-process.js";
import { acquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import { pluginProcessRuntimeEntrypoints } from "../plugins/process-runtime.test-support.js";
import { stateNativeProcessEntrypoints } from "../state/native-process-runtime.test-support.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { VERSION } from "../version.js";
import { node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import { readTrial } from "./store.js";

export function registerPretrialPluginMaintenanceTests() {
  it.each([
    { version: "2026.11.6", state: undefined, agent: undefined, maintained: true },
    {
      version: "2026.11.6",
      state: OPENCLAW_STATE_SCHEMA_VERSION - 1,
      agent: OPENCLAW_AGENT_SCHEMA_VERSION - 1,
      maintained: true,
    },
    {
      version: "2026.11.6",
      state: OPENCLAW_STATE_SCHEMA_VERSION + 1,
      agent: OPENCLAW_AGENT_SCHEMA_VERSION,
      maintained: false,
    },
    {
      version: "2026.11.6",
      state: OPENCLAW_STATE_SCHEMA_VERSION,
      agent: OPENCLAW_AGENT_SCHEMA_VERSION + 1,
      maintained: false,
    },
    { version: VERSION, state: undefined, agent: undefined, maintained: false },
    {
      version: "2026.11.6",
      runningVersion: "2026.11.5",
      state: undefined,
      agent: undefined,
      maintained: false,
    },
  ])(
    "maintains downgrade plugins before a trial only without a newer schema ($version, state=$state, agent=$agent)",
    async ({ version, runningVersion = VERSION, state, agent, maintained }) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const marker = path.join(root, "plugin-maintained");
      const { checkout } = await repository(
        false,
        ">=1",
        true,
        state === undefined || agent === undefined ? undefined : { state, agent },
        `fs.writeFileSync(${JSON.stringify(marker)}, 'maintained');
       console.log(JSON.stringify({status:'ok',changed:false,warnings:[],sync:{warnings:[],errors:[]},npm:{outcomes:[]}}));`,
        version,
      );
      try {
        const run = await createUpdateRunAsync({
          trigger: "cli",
          before: { version: runningVersion },
        });
        const database = openOpenClawStateDatabase({ env: process.env });
        // An older candidate must be readable; keep its fixture's live schema at its version.
        if (state !== undefined && state < OPENCLAW_STATE_SCHEMA_VERSION) {
          database.db.exec(`
            PRAGMA user_version = ${state};
            UPDATE schema_meta SET schema_version = ${state} WHERE meta_key = 'primary';
          `);
        }
        expect(
          await prepareUpdate({
            runId: run.runId,
            runningRoot: checkout,
            runningVersion,
            channel: "dev",
            node,
          }),
        ).toMatchObject({ status: "pending" });
        expect(await fs.readFile(marker, "utf8").catch(() => null)).toBe(
          maintained ? "maintained" : null,
        );
        const record = await getUpdateRunAsync(run.runId);
        expect(record?.steps.filter(({ step }) => step === "plugins")).toMatchObject(
          maintained ? [{ status: "completed" }] : [],
        );
        expect(await readTrial()).toMatchObject({ phase: "pending", version });
      } finally {
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    },
  );

  it("defers semver-lower candidate plugin maintenance with a newer schema before the trial", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("GIT_COMMIT", "");
    const marker = path.join(root, "candidate-state-admission");
    const lifecycleUrl = resolveRuntimeWorkerUrl(pluginProcessRuntimeEntrypoints.lifecycleLease);
    const database = openOpenClawStateDatabase({ env: process.env });
    // Exercise the candidate's real plugin lease and schema admission, not plugin-result JSON.
    const admission = `
      import fs from "node:fs";
      import { withPluginLifecycleLease } from ${JSON.stringify(lifecycleUrl.href)};
      import { closeOpenClawStateDatabaseAsync } from ${JSON.stringify(
        resolveRuntimeWorkerUrl(stateNativeProcessEntrypoints.stateDatabase).href,
      )};
      fs.writeFileSync(${JSON.stringify(marker)}, "opening live state");
      try {
        await withPluginLifecycleLease({waitMs:0}, async (lease) => lease.assertOwned());
      } finally {
        await closeOpenClawStateDatabaseAsync();
      }
    `;
    const { checkout } = await repository(
      false,
      ">=1",
      true,
      { state: OPENCLAW_STATE_SCHEMA_VERSION + 1, agent: OPENCLAW_AGENT_SCHEMA_VERSION },
      `const child = spawnSync(process.execPath, ${JSON.stringify([
        ...resolveRuntimeWorkerArgv(lifecycleUrl).slice(0, -1),
        "--input-type=module",
        "--eval",
        admission,
      ])}, {stdio:'inherit'});
       process.exit(child.status ?? 1);`,
      "2026.11.6",
    );
    const owner = acquireGatewayStateOwner({
      databasePath: database.path,
      payload: {
        pid: process.pid,
        createdAt: new Date().toISOString(),
        configPath: path.join(root, "openclaw.json"),
        port: 18789,
        startTime:
          readGatewayLockProcessStartTime(process.pid, process.platform, 1000) ?? undefined,
        processNamespace: readGatewayLockProcessNamespace(),
        role: "gateway",
      },
    });
    const argv = process.argv;
    process.argv = [node, path.join(checkout, "openclaw.mjs"), "gateway"];
    try {
      await owner.run(async () => {
        const run = await createUpdateRunAsync({
          trigger: "cli",
          before: { version: VERSION },
        });
        // Keep the serving handles and ledger alive, but expose an older on-disk schema
        // to the separate candidate process, whose compiled schema contract is current.
        database.db.exec(`
          PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION - 1};
          UPDATE schema_meta SET schema_version = ${OPENCLAW_STATE_SCHEMA_VERSION - 1} WHERE meta_key = 'primary';
        `);
        const outcome = await prepareUpdate({
          runId: run.runId,
          runningRoot: checkout,
          runningVersion: VERSION,
          channel: "dev",
          node,
          acceptCapabilities: true,
        });
        expect(outcome).toMatchObject({ status: "pending" });
        expect(await fs.readFile(marker, "utf8").catch(() => null)).toBeNull();
        expect(database.db.prepare("PRAGMA user_version").get()).toEqual({
          user_version: OPENCLAW_STATE_SCHEMA_VERSION - 1,
        });
        const record = await getUpdateRunAsync(run.runId);
        expect(record?.steps.filter(({ step }) => step === "plugins")).toEqual([]);
        expect(await readTrial()).toMatchObject({ phase: "pending", acceptCapabilities: true });
        owner.assertCurrent();
      });
    } finally {
      process.argv = argv;
      database.db.exec(`
        PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};
        UPDATE schema_meta SET schema_version = ${OPENCLAW_STATE_SCHEMA_VERSION} WHERE meta_key = 'primary';
      `);
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
      owner.release();
    }
  });
}
