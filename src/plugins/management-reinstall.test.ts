import { expect, it } from "vitest";
import { readConfigFileSnapshot } from "../config/config.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { installManagedPlugin } from "./management-mutations.js";
import { uninstallManagedPlugin } from "./management-uninstall.js";

it.each([
  { name: "installs", forced: false },
  { name: "force-installs", forced: true },
])("enables a plugin when the operator $name it again after uninstalling", async ({ forced }) => {
  await withOpenClawTestState(
    { label: "explicit-reinstall", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
    async (state) => {
      const id = "reinstall-fixture";
      await state.writeConfig({ plugins: { slots: { memory: "none" } } });
      await state.writeJson("source/package.json", {
        name: id,
        version: "1.0.0",
        openclaw: { extensions: ["index.cjs"] },
      });
      await state.writeJson("source/openclaw.plugin.json", {
        id,
        configSchema: { type: "object" },
      });
      await state.writeText("source/index.cjs", "module.exports = { register() {} };\n");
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
