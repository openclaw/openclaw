import { assert, expect, it } from "vitest";
import { copyBundledPluginMetadata } from "../../scripts/copy-bundled-plugin-metadata.mts";
import { readConfigFileSnapshot } from "../config/config.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolvePluginInstallSourcePlan } from "./install-source-plan.js";
import { installManagedPlugin, mutateManagedPluginEnabled } from "./management-mutations.js";

it("installs a plugin omitted from the bundle without extending the allowlist", async () => {
  await withOpenClawTestState({ label: "plugin-build-selection" }, async (state) => {
    const included = "included-fixture";
    const omitted = "omitted-fixture";
    for (const id of [included, omitted]) {
      const source = `build/extensions/${id}`;
      await state.writeJson(`${source}/package.json`, {
        name: id,
        version: "1.0.0",
        openclaw: { extensions: ["./index.js"] },
      });
      await state.writeJson(`${source}/openclaw.plugin.json`, {
        id,
        configSchema: { type: "object" },
      });
      const entry = "module.exports = { register() {} };\n";
      await state.writeText(`${source}/index.js`, entry);
      await state.writeText(`build/dist/extensions/${id}/index.js`, entry);
    }
    copyBundledPluginMetadata({
      repoRoot: state.statePath("build"),
      env: { OPENCLAW_BUNDLED_PLUGIN_BUILD_IDS: included },
    });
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
