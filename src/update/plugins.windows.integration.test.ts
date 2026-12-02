import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { waitForPidFile } from "../../test/helpers/process-wait.js";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runPluginMaintenance } from "./run.js";

it.runIf(process.platform === "win32")(
  "releases the maintenance lease through both Windows CLI respawns before shutdown returns",
  async ({ signal }) => {
    await withOpenClawTestState({ label: "windows-maintenance" }, async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      const fixture = fileURLToPath(
        new URL("./plugins.windows.child.test-support.ts", import.meta.url),
      );
      const launcher = new URL("../../node-runtime-recovery.mjs", import.meta.url).href;
      const args = ["--import", import.meta.resolve("tsx/esm"), fixture];
      await fs.writeFile(
        state.path("openclaw.mjs"),
        `import { runRespawnedChild } from ${JSON.stringify(launcher)};
await runRespawnedChild({ command: process.execPath, args: [...${JSON.stringify(args)}, ...process.argv.slice(2)], env: process.env });`,
      );
      const stop = new AbortController();
      const maintenance = withCommandProcessScope(
        () =>
          runPluginMaintenance({
            root: state.root,
            node: process.execPath,
            maintenanceParent: "gateway",
            env: {
              ...state.env,
              TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
            },
            channel: "stable",
            timeoutMs: 90_000,
          }),
        stop.signal,
      );
      try {
        const worker = await awaitGateBeforeSettlement(
          waitForPidFile(state.path("worker.pid"), AbortSignal.any([stop.signal, signal])),
          maintenance.then(({ step }) => {
            throw new Error(step.detail ?? "maintenance exited before its worker");
          }),
          "maintenance did not start its worker",
        );
        const installer = Number(await fs.readFile(state.path("installer.pid"), "utf8"));
        expect(isPidAlive(installer)).toBe(true);
        expect(isPidAlive(worker)).toBe(true);
        stop.abort();
        await maintenance;
        expect(isPidAlive(installer)).toBe(false);
        expect(isPidAlive(worker)).toBe(false);
        await expect(fs.readFile(state.path("unwound"), "utf8")).resolves.toBe("stopped");
        await withPluginLifecycleLease({ env: state.env, waitMs: 0 }, async () => {});
      } finally {
        stop.abort();
        await maintenance;
      }
    });
  },
  120_000,
);
