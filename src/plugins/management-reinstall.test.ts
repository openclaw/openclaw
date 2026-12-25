import fs from "node:fs";
import { assert, expect, it } from "vitest";
import { copyBundledPluginMetadata } from "../../scripts/copy-bundled-plugin-metadata.mts";
import { readConfigFileSnapshot } from "../config/config.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { resolvePluginInstallSourcePlan } from "./install-source-plan.js";
import { installManagedPlugin, mutateManagedPluginEnabled } from "./management-mutations.js";
import { uninstallManagedPlugin } from "./management-uninstall.js";

const entry = "module.exports = { register() {} };\n";

async function writePackage(state: OpenClawTestState, dir: string, id: string) {
  await state.writeJson(`${dir}/package.json`, {
    name: id,
    version: "1.0.0",
    openclaw: { extensions: ["index.cjs"] },
  });
  await state.writeJson(`${dir}/openclaw.plugin.json`, {
    id,
    configSchema: { type: "object" },
  });
  await state.writeText(`${dir}/index.cjs`, entry);
}

it.each([
  { name: "installs", forced: false },
  { name: "force-installs", forced: true },
])("enables a plugin when the operator $name it again after uninstalling", async ({ forced }) => {
  await withOpenClawTestState(
    { label: "explicit-reinstall", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const id = "reinstall-fixture";
      await state.writeConfig({ plugins: { slots: { memory: "none" } } });
      await writePackage(state, "source", id);
      const install = () =>
        installManagedPlugin({
          request: { source: "local", path: state.statePath("source"), link: true },
          env: state.env,
          onCapabilityConsent: async (review) => ({ reviewToken: review.reviewToken }),
          runtime: { log() {} },
        });
      expect((await install()).plugin).toMatchObject({ id, installed: true, enabled: true });
      await uninstallManagedPlugin({ pluginId: id, env: state.env });
      expect((await readConfigFileSnapshot()).config.plugins?.entries?.[id]).toEqual({
        enabled: false,
      });
      const reinstall = forced
        ? await installManagedPlugin({
            request: { source: "local", path: state.statePath("source"), mode: "update" },
            env: state.env,
            onCapabilityConsent: async (review) => ({ reviewToken: review.reviewToken }),
            runtime: { log() {} },
          })
        : await install();
      expect(reinstall.plugin).toMatchObject({ id, installed: true, enabled: true });
      expect((await readConfigFileSnapshot()).config.plugins?.entries?.[id]?.enabled).toBe(true);
    },
  );
});

it("installs a plugin omitted from the bundle without extending the allowlist", async () => {
  await withOpenClawTestState({ label: "plugin-build-selection" }, async (state) => {
    const included = "included-fixture";
    const omitted = "omitted-fixture";
    for (const id of [included, omitted]) {
      await writePackage(state, `build/extensions/${id}`, id);
      await state.writeText(`build/dist/extensions/${id}/index.js`, entry);
    }
    copyBundledPluginMetadata({
      repoRoot: state.statePath("build"),
      env: { OPENCLAW_BUNDLED_PLUGIN_BUILD_IDS: included },
    });
    expect(fs.existsSync(state.statePath("build", "dist", "extensions", omitted))).toBe(false);
    Object.assign(state.envVars, {
      OPENCLAW_BUNDLED_PLUGINS_DIR: state.statePath("build", "dist", "extensions"),
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
    });
    state.applyEnv();
    await state.writeConfig({ plugins: { allow: [included], slots: { memory: "none" } } });
    expect(resolvePluginInstallSourcePlan({ raw: included, mode: "install" })).toMatchObject({
      request: { source: "bundled", pluginId: included },
    });
    const enable = () =>
      mutateManagedPluginEnabled({ caller: "cli", pluginId: omitted, enabled: true });
    expect(await enable()).toMatchObject({ status: "missing" });

    const plan = resolvePluginInstallSourcePlan({
      raw: state.statePath("build", "extensions", omitted),
      mode: "install",
    });
    assert(plan.ok && plan.request.source === "local");
    const { plugin } = await installManagedPlugin({
      request: { ...plan.request, enable: false },
      onCapabilityConsent: async (review) => ({ reviewToken: review.reviewToken }),
      runtime: { log() {} },
    });
    expect(plugin).toMatchObject({ id: omitted, installed: true, enabled: false });
    expect(await enable()).toMatchObject({ status: "blocked", reason: "blocked by allowlist" });
    const { sourceConfig } = await readConfigFileSnapshot();
    expect(sourceConfig.plugins?.allow).toEqual([included]);
    expect(sourceConfig.plugins?.entries?.[omitted]).toBeUndefined();
  });
});
