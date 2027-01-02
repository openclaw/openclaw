import fsSync from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { readConfigFileSnapshot } from "../config/config.js";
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
import { updateNpmInstalledPlugins } from "./update-installed.js";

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

async function commitSource(source: string, init = false) {
  for (const args of [
    ...(init ? [["init", "--initial-branch=main"]] : []),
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
  return `git:${pathToFileURL(source).href}#main`;
}

it("reuses consent for a Git marketplace bundle until it adds an MCP server", async () => {
  await withOpenClawTestState(
    { label: "marketplace-consent", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const source = state.statePath("source");
      const marketplace = "https://example.invalid/plugins.git";
      vi.stubEnv("GIT_CONFIG_COUNT", "1");
      vi.stubEnv("GIT_CONFIG_KEY_0", `url.${pathToFileURL(source).href}.insteadOf`);
      vi.stubEnv("GIT_CONFIG_VALUE_0", marketplace);
      await state.writeJson("source/.claude-plugin/marketplace.json", {
        name: "test-marketplace",
        plugins: [{ name: id, source: "./plugins/example" }],
      });
      const writeBundle = async (version: string, extra = false) => {
        const server = { command: "example" };
        await state.writeJson("source/plugins/example/.claude-plugin/plugin.json", {
          name: id,
          version,
          mcpServers: { notes: server, ...(extra ? { extra: server } : {}) },
        });
      };
      await writeBundle("1.0.0");
      await commitSource(source, true);
      await installManagedPlugin({
        request: { source: "marketplace", marketplace, plugin: id, mode: "install" },
        env: state.env,
        onCapabilityConsent: async (review) => ({ reviewToken: review.reviewToken }),
        runtime: { log() {} },
      });
      const records = await readPersistedInstalledPluginIndexInstallRecordsAsync({
        env: state.env,
      });
      const { config } = await readConfigFileSnapshot();
      const onCapabilityConsent = vi.fn(async () => undefined);
      const update = (current: typeof config) =>
        updateNpmInstalledPlugins({ config: current, pluginIds: [id], onCapabilityConsent });
      const same = await update({
        ...config,
        plugins: { ...config.plugins, installs: records ?? {} },
      });
      expect(onCapabilityConsent).not.toHaveBeenCalled();
      expect(same.outcomes[0]?.status).toBe("unchanged");
      expect(records?.[id]?.acceptedSurfaceIntegrity).toMatch(/^[a-f0-9]{40}$/);
      const legacy = { ...records?.[id] };
      delete legacy.gitCommit;
      delete legacy.acceptedSurfaceIntegrity;
      const unverified = await update({
        ...config,
        plugins: { ...config.plugins, installs: { [id]: { ...legacy, source: "marketplace" } } },
      });
      expect(unverified.outcomes[0]?.status).toBe("error");
      expect(onCapabilityConsent).toHaveBeenCalledOnce();
      onCapabilityConsent.mockClear();
      await expect(
        installManagedPlugin({
          request: { source: "marketplace", marketplace: source, plugin: id, mode: "update" },
          env: state.env,
          onCapabilityConsent,
          runtime: { log() {} },
        }),
      ).rejects.toMatchObject({ capabilityConsent: { pluginId: id } });
      expect(onCapabilityConsent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ source: expect.objectContaining({ spec: `${id}@${source}` }) }),
      );
      onCapabilityConsent.mockClear();
      await writeBundle("1.1.0");
      await commitSource(source);
      const next = await update(same.config);
      expect(next.outcomes[0]?.status).toBe("updated");
      expect(onCapabilityConsent).not.toHaveBeenCalled();
      const installed = next.config.plugins?.installs?.[id];
      expect(installed?.gitCommit).not.toBe(records?.[id]?.gitCommit);
      expect(installed?.acceptedSurfaceIntegrity).toBe(installed?.gitCommit);
      await state.writeJson("source/plugins/example/metadata.json", { revision: 2 });
      await commitSource(source);
      const revised = await update(next.config);
      expect(revised.outcomes[0]?.status).toBe("updated");
      expect(onCapabilityConsent).not.toHaveBeenCalled();
      const current = revised.config.plugins?.installs?.[id];
      expect(current?.gitCommit).not.toBe(installed?.gitCommit);
      expect(current?.acceptedSurfaceIntegrity).toBe(current?.gitCommit);
      await writeBundle("1.2.0", true);
      await commitSource(source);
      const declined = await update(revised.config);
      expect(onCapabilityConsent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ widened: { mcpServers: ["extra"] } }),
      );
      expect(declined.outcomes[0]?.status).toBe("error");
      expect(declined.config.plugins?.installs?.[id]).toEqual(current);
    },
  );
});

it("prepares no dependencies for a declined Git install and leaves no files", async () => {
  await withOpenClawTestState(
    { label: "git-declined", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const spec = await commitSource(await writePlugin(state), true);
      await installDeclined(state, { source: "git", spec, mode: "install" });
      await expect(leftovers(resolveDefaultPluginGitDir(state.env))).resolves.toEqual([]);
    },
  );
});

it("prepares no dependencies for a declined Git update that widens capabilities", async () => {
  await withOpenClawTestState(
    { label: "git-update-declined", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const source = await writePlugin(state);
      const spec = await commitSource(source, true);
      await installManagedPlugin({
        request: { source: "git", spec, mode: "install" },
        env: state.env,
        onCapabilityConsent: async (review) => ({ reviewToken: review.reviewToken }),
        runtime: { log() {} },
      });
      const records = await readPersistedInstalledPluginIndexInstallRecordsAsync({
        env: state.env,
      });
      const installed = records?.[id];
      expect(installed?.acceptedSurface).toBeDefined();
      await state.writeJson("source/openclaw.plugin.json", {
        id,
        configSchema: { type: "object", properties: {} },
        contracts: { tools: [id, "added-in-update"] },
      });
      await commitSource(source);
      const { config } = await readConfigFileSnapshot();
      const info: string[] = [];
      const onCapabilityConsent = vi.fn(async () => undefined);
      const summary = await updateNpmInstalledPlugins({
        config: { ...config, plugins: { ...config.plugins, installs: records ?? {} } },
        pluginIds: [id],
        onCapabilityConsent,
        logger: { info: (message) => info.push(message) },
      });
      expect(onCapabilityConsent).toHaveBeenCalledOnce();
      expect(summary.outcomes).toEqual([
        expect.objectContaining({ pluginId: id, status: "error" }),
      ]);
      expect(info.filter((message) => message.includes("Installing plugin dependencies"))).toEqual(
        [],
      );
      expect(
        (await readPersistedInstalledPluginIndexInstallRecordsAsync({ env: state.env }))?.[id],
      ).toEqual(installed);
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
