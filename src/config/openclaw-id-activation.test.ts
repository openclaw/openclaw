import fs from "node:fs/promises";
import { expect } from "vitest";
import { stateTest } from "../plugin-state/plugin-state-fixtures.test-support.js";
import { writeWizardConfigFile } from "../wizard/setup.shared.js";
import { createConfigIO } from "./io.js";
import { replaceConfigFile } from "./mutate.js";
import type { OpenClawConfig } from "./types.js";

const it = stateTest("openclaw-id-activation");
for (const writer of ["replace", "wizard", "io"] as const) {
  it(`${writer} installs member role presets in the activation write without changing plugin policy`, async ({
    state,
  }) => {
    state.applyEnv();
    const plugins = { allow: ["browser"] };
    await state.writeConfig({ plugins });
    const next: OpenClawConfig = { plugins, gateway: { openclawId: { enabled: true } } };
    if (writer === "replace") {
      await replaceConfigFile({ sourceConfig: next });
    } else if (writer === "wizard") {
      await writeWizardConfigFile(next);
    } else {
      await createConfigIO().writeConfigFile(next);
    }
    const saved: OpenClawConfig = JSON.parse(await fs.readFile(state.configPath, "utf8"));
    expect(saved.plugins).toEqual(plugins);
    expect(Object.keys(saved.gateway?.roles?.definitions ?? {}).toSorted()).toEqual([
      "admin",
      "guest",
      "operator",
      "viewer",
    ]);
    await replaceConfigFile({
      sourceConfig: { ...saved, gateway: { ...saved.gateway, openclawId: { enabled: false } } },
    });
    expect(JSON.parse(await fs.readFile(state.configPath, "utf8")).plugins).toEqual(saved.plugins);
  });
}
