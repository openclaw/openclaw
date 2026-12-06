import fsSync from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import { hasErrnoCode } from "../infra/errno.js";
import { runCommandWithTimeout } from "../process/exec.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { resolveDefaultPluginExtensionsDir, resolveDefaultPluginGitDir } from "./install-paths.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "./installed-plugin-index-records.js";
import { installManagedPlugin } from "./management-mutations.js";
import { packToArchive } from "./test-helpers/archive-fixtures.js";

afterEach(() => vi.unstubAllEnvs());

const id = "dependency-consent-fixture";

async function writePlugin(state: OpenClawTestState) {
  await state.writeConfig({ plugins: { slots: { memory: "none" } } });
  for (const [key, value] of Object.entries({
    globalconfig: await state.writeText("global-npmrc", ""),
    userconfig: await state.writeText("user-npmrc", ""),
    offline: "true",
    cache: state.statePath("npm-cache"),
  })) {
    vi.stubEnv(`npm_config_${key}`, value);
    vi.stubEnv(`NPM_CONFIG_${key.toUpperCase()}`, value);
  }
  await state.writeJson("source/package.json", {
    name: id,
    version: "1.0.0",
    openclaw: { extensions: ["index.cjs"] },
    dependencies: { "fixture-dependency": "file:./dependency" },
  });
  await state.writeJson("source/dependency/package.json", {
    name: "fixture-dependency",
    version: "1.0.0",
  });
  await state.writeJson("source/openclaw.plugin.json", {
    id,
    configSchema: { type: "object", properties: {} },
    contracts: { tools: [id] },
  });
  await state.writeText(
    "source/index.cjs",
    `module.exports = { id: ${JSON.stringify(id)}, register() {} };\n`,
  );
  return state.statePath("source");
}

// Files only: an empty install root is not an installed plugin.
async function leftovers(dir: string) {
  const entries = await listDirectoryTreeStrict(dir).catch((error: unknown) => {
    if (hasErrnoCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  });
  return entries.filter((entry) => !entry.dirent.isDirectory()).map((entry) => entry.relativePath);
}

async function installDeclined(
  state: OpenClawTestState,
  request: Parameters<typeof installManagedPlugin>[0]["request"],
) {
  const info: string[] = [];
  const onCapabilityConsent = vi.fn(async () => undefined);
  await expect(
    installManagedPlugin({
      request,
      env: state.env,
      logger: { info: (message) => info.push(message) },
      onCapabilityConsent,
      runtime: { log() {} },
    }),
  ).rejects.toMatchObject({ capabilityConsent: { pluginId: id } });
  expect(onCapabilityConsent).toHaveBeenCalledOnce();
  expect(info.filter((message) => message.includes("Installing plugin dependencies"))).toEqual([]);
  expect(await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env })).toEqual(
    expect.not.objectContaining({ [id]: expect.anything() }),
  );
}

it("prepares no dependencies for a declined archive install and leaves no files", async () => {
  await withOpenClawTestState(
    { label: "archive-declined", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const source = await writePlugin(state);
      const archive = await packToArchive({
        pkgDir: source,
        outDir: state.statePath(),
        outName: "plugin.tgz",
      });
      await installDeclined(state, { source: "local", path: archive, mode: "install" });
      await expect(leftovers(resolveDefaultPluginExtensionsDir(state.env))).resolves.toEqual([]);
    },
  );
});

it("prepares no dependencies for a declined Git install and leaves no files", async () => {
  await withOpenClawTestState(
    { label: "git-declined", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const source = await writePlugin(state);
      for (const args of [
        ["init", "--initial-branch=main"],
        ["add", "."],
        ["-c", "user.name=OpenClaw Test", "-c", "user.email=test@openclaw.invalid"].concat([
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          "Synthetic plugin",
        ]),
      ]) {
        const result = await runCommandWithTimeout(["git", ...args], {
          cwd: source,
          timeoutMs: 10_000,
        });
        expect(result.code, result.stderr).toBe(0);
      }
      const spec = `git:${pathToFileURL(source).href}#main`;
      await installDeclined(state, { source: "git", spec, mode: "install" });
      await expect(leftovers(resolveDefaultPluginGitDir(state.env))).resolves.toEqual([]);
    },
  );
});

it("refuses an accepted archive whose staged capabilities change after acceptance", async () => {
  await withOpenClawTestState(
    { label: "archive-drift", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const source = await writePlugin(state);
      const archive = await packToArchive({
        pkgDir: source,
        outDir: state.statePath(),
        outName: "plugin.tgz",
      });
      const extensionsDir = resolveDefaultPluginExtensionsDir(state.env);
      let widened = 0;
      // Widen the staged manifest after acceptance, right before dependencies are prepared.
      const widenStage = () => {
        for (const entry of fsSync.readdirSync(extensionsDir)) {
          if (entry.startsWith(".openclaw-install-stage-")) {
            const manifest = path.join(extensionsDir, entry, "openclaw.plugin.json");
            const parsed = JSON.parse(fsSync.readFileSync(manifest, "utf8"));
            parsed.contracts.tools.push("added-after-acceptance");
            fsSync.writeFileSync(manifest, JSON.stringify(parsed));
            widened++;
          }
        }
      };
      const onCapabilityConsent = vi.fn(async (review: { reviewToken: string }) => ({
        reviewToken: review.reviewToken,
      }));
      await expect(
        installManagedPlugin({
          request: { source: "local", path: archive, mode: "install" },
          env: state.env,
          logger: {
            info: (message) => {
              if (message.includes("Installing plugin dependencies")) {
                widenStage();
              }
            },
          },
          onCapabilityConsent,
          runtime: { log() {} },
        }),
      ).rejects.toMatchObject({ capabilityConsent: { pluginId: id } });
      expect(widened).toBe(1);
      expect(onCapabilityConsent).toHaveBeenCalledOnce();
      await expect(leftovers(extensionsDir)).resolves.toEqual([]);
    },
  );
});
