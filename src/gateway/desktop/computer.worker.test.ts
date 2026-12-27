import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { runExec } from "../../process/exec.js";
import { withTempDir } from "../../test-utils/temp-dir.js";

it.each([{ type: "check" }, { type: "start", pluginIds: ["cua-computer"] }])(
  "reports only safe database guidance on $type",
  async (message) => {
    await withTempDir("computer-bootstrap-", async (home) => {
      const config = path.join(home, "openclaw.json");
      const connection = { source: "env", provider: "default", id: "FIXTURE_MISSING_DATABASE" };
      await fs.writeFile(
        config,
        JSON.stringify({ database: { engine: "postgres", postgres: { connection } } }),
      );
      const worker = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.computerHost);
      const { stdout } = await runExec(process.execPath, resolveRuntimeWorkerArgv(worker), {
        baseEnv: { HOME: home, OPENCLAW_STATE_DIR: home, OPENCLAW_CONFIG_PATH: config },
        cwd: home,
        input: JSON.stringify(message) + "\n",
        logOutput: false,
      });
      expect(JSON.parse(stdout)).toEqual({
        type: "error",
        message:
          "COMPUTER_DRIVER_UNAVAILABLE: The desktop helper could not load the configured database. Check that this Gateway profile can resolve its database settings outside the Gateway process, then retry.",
      });
    });
  },
);
