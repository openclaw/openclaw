import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { resolveNodeNpm } from "./node-npm.js";
import { resolvePreferredOpenClawTmpDir } from "./tmp-openclaw-dir.js";
import { createNpmMetadataCommandRunner } from "./update-check-package-target.js";
import { checkUpdateStatus } from "./update-check.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "./update-npm-prefix.js";

vi.mock("./tmp-openclaw-dir.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tmp-openclaw-dir.js")>();
  return {
    ...actual,
    resolvePreferredOpenClawTmpDir: vi.fn(actual.resolvePreferredOpenClawTmpDir),
  };
});

it.each(["default", "configured"])(
  "keeps the failed update lookup in the %s npm log folder",
  async (mode) => {
    await withTestDir({ prefix: "openclaw-npm-logs-" }, async (dir) => {
      const cache = path.join(dir, "cache");
      const logDir = mode === "default" ? path.join(cache, "_logs") : dir;
      await fs.mkdir(logDir, { recursive: true });
      const seeded = [1, 2, 3].map((day) => `2026-12-0${day}T00_00_00_000Z-debug-0.log`);
      await Promise.all(seeded.map((name) => fs.writeFile(path.join(logDir, name), "kept")));
      await withEnvAsync(
        {
          npm_config_cache: cache,
          npm_config_fetch_retries: "0",
          npm_config_logs_dir: mode === "default" ? undefined : dir,
          NPM_CONFIG_LOGS_DIR: undefined,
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
      const files = await fs.readdir(logDir);
      expect(files).toEqual(expect.arrayContaining(seeded));
      const logs = files.filter((name) => name.endsWith(".log") && !seeded.includes(name));
      const contents = await Promise.all(
        logs.map((name) => fs.readFile(path.join(logDir, name), "utf8")),
      );
      expect(contents.join("\n")).toContain("openclaw@latest");
    });
  },
);

it("keeps status checks out of a full custom npm log folder", async () => {
  await withTestDir({ prefix: "openclaw-npm-status-logs-" }, async (dir) => {
    const logs = path.join(dir, "logs");
    const seeded = [1, 2, 3].map((day) => `2026-12-0${day}T00_00_00_000Z-debug-0.log`);
    const root = path.join(resolveNpmGlobalPrefixLayoutFromPrefix(dir).globalRoot, "openclaw");
    await fs.mkdir(logs);
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.12.20" }),
    );
    await Promise.all(seeded.map((name) => fs.writeFile(path.join(logs, name), "kept")));
    await withEnvAsync(
      {
        npm_config_logs_dir: logs,
        npm_config_logs_max: "3",
        npm_config_prefix: dir,
        npm_config_registry: "http://127.0.0.1:9",
        npm_config_userconfig: path.join(dir, "npmrc"),
      },
      async () => {
        const status = await checkUpdateStatus({ root, includeRegistry: true, timeoutMs: 60_000 });
        expect(status).toMatchObject({
          installKind: "package",
          packageManager: "npm",
          registry: { error: expect.stringContaining("ECONNREFUSED") },
        });
        vi.mocked(resolvePreferredOpenClawTmpDir).mockImplementation(() => {
          throw new Error("temp folder refused");
        });
        try {
          expect(
            await checkUpdateStatus({ root, includeRegistry: false, timeoutMs: 60_000 }),
          ).toMatchObject({ installKind: "package", packageManager: "npm" });
        } finally {
          vi.mocked(resolvePreferredOpenClawTmpDir).mockRestore();
        }
      },
    );
    expect((await fs.readdir(logs)).toSorted()).toEqual(seeded);
  });
});
