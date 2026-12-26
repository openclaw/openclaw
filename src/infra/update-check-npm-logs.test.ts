import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { resolveNodeNpm } from "./node-npm.js";
import { createNpmMetadataCommandRunner } from "./update-check-package-target.js";

it("keeps existing npm debug logs", async () => {
  await withTestDir({ prefix: "openclaw-npm-logs-" }, async (dir) => {
    const seeded = [1, 2, 3].map((day) => `2026-12-0${day}T00_00_00_000Z-debug-0.log`);
    await Promise.all(seeded.map((name) => fs.writeFile(path.join(dir, name), "kept")));
    await withEnvAsync(
      {
        npm_config_cache: path.join(dir, "cache"),
        npm_config_fetch_retries: "0",
        npm_config_logs_dir: dir,
        npm_config_logs_max: "10",
        npm_config_registry: "http://127.0.0.1:9",
        npm_config_userconfig: path.join(dir, "npmrc"),
      },
      async () => {
        const run = createNpmMetadataCommandRunner(resolveNodeNpm(process.execPath, process.env));
        const result = await run?.(["npm", "view", "openclaw@latest"], { timeoutMs: 60_000 });
        expect(result?.stderr).toContain("ECONNREFUSED");
      },
    );
    expect(await fs.readdir(dir)).toEqual(expect.arrayContaining(seeded));
  });
});
