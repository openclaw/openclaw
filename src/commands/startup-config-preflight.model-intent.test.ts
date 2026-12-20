import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import { resolveConfiguredPrimaryModelForAgent } from "../agents/utility-model.js";
import { runConfigSet } from "../cli/config-cli.js";
import { createConfigIO } from "../config/io.factory.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listManualSetupInferenceDetection } from "../setup-inference/setup-inference-detect.js";
import { applySystemAgentModelSelection } from "../setup-inference/setup-model-selection.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runStartupConfigPreflight } from "./startup-config-preflight.js";
import { createTestModelDefinition, createTestRuntime } from "./test-runtime-config-helpers.js";

const freshConfig: OpenClawConfig = {
  gateway: { mode: "local" },
  plugins: { allow: ["openai"] },
  models: {
    providers: {
      "local-fixture": {
        baseUrl: "http://127.0.0.1:9/v1",
        api: "openai-completions",
        models: [createTestModelDefinition("local", { name: "Local fixture", maxTokens: 1024 })],
      },
    },
  },
};

it("keeps first-run model setup pending through the Workshop migration, an unrelated write, and two starts", async () => {
  await withOpenClawTestState({ label: "fresh-model-intent" }, async (state) => {
    await state.writeConfig(freshConfig);
    const io = createConfigIO({ configPath: state.configPath, env: state.env, observe: false });
    const read = async (): Promise<OpenClawConfig> =>
      JSON.parse(await fs.readFile(state.configPath, "utf8"));
    const first = await runStartupConfigPreflight({ gateway: true, observe: false });
    expect(first.snapshot.valid).toBe(true);
    const afterFirst = await read();
    expect(afterFirst.plugins?.allow).toEqual(["openai", "skill-workshop"]);
    expect(afterFirst.agents?.defaults?.model).toBeUndefined();
    expect(afterFirst.meta?.lastTouchedVersion).toBeUndefined();
    expect(
      resolveConfiguredPrimaryModelForAgent({ cfg: afterFirst, agentId: "main" }),
    ).toBeUndefined();
    await io.writeConfigFile({ ...afterFirst, gateway: { ...afterFirst.gateway, port: 19097 } });
    const second = await runStartupConfigPreflight({ gateway: true, observe: false });
    expect(second.snapshot.valid).toBe(true);
    const afterSecond = await read();
    expect(afterSecond.agents?.defaults?.model).toBeUndefined();
    expect(afterSecond.meta?.lastTouchedVersion).toBeUndefined();
    expect(afterSecond.meta?.migrations?.utilityModelSeparation).toBeUndefined();
    expect(
      resolveConfiguredPrimaryModelForAgent({ cfg: afterSecond, agentId: "main" }),
    ).toBeUndefined();

    const chosen = await applySystemAgentModelSelection({
      config: afterSecond,
      model: "local-fixture/local",
    });
    await io.writeConfigFile(chosen);
    expect(resolveAgentModelPrimaryValue((await read()).agents?.defaults?.model)).toBe(
      "local-fixture/local",
    );
    expect((await read()).meta?.lastTouchedVersion).not.toBeUndefined();
  });
});

it("keeps a generic utility-only config write usable for chat and setup without recording separation", async () => {
  await withOpenClawTestState({ label: "generic-utility-model" }, async (state) => {
    await state.writeConfig({ ...freshConfig, plugins: { enabled: false } });
    await runConfigSet({
      path: "agents.defaults.utilityModel",
      value: "local-fixture/local",
      cliOptions: {},
      runtime: createTestRuntime(),
    });
    const saved: OpenClawConfig = JSON.parse(await fs.readFile(state.configPath, "utf8"));
    expect(saved.agents?.defaults?.utilityModel).toBe("local-fixture/local");
    expect(saved.agents?.defaults?.model).toBeUndefined();
    expect(saved.meta?.migrations?.utilityModelSeparation).toBeUndefined();
    expect(resolveDefaultModelForAgent({ cfg: saved, agentId: "main" })).toEqual({
      provider: "local-fixture",
      model: "local",
    });
    expect((await listManualSetupInferenceDetection("main")).setupComplete).toBe(true);
  });
});

it("keeps setup pending after a generic utility-only write without provider rows when chat has no model", async () => {
  await withOpenClawTestState({ label: "generic-utility-without-provider" }, async (state) => {
    await state.writeConfig({ gateway: { mode: "local" }, plugins: { enabled: false } });
    await runConfigSet({
      path: "agents.defaults.utilityModel",
      value: "openai/gpt-6-astra",
      cliOptions: {},
      runtime: createTestRuntime(),
    });
    const saved: OpenClawConfig = JSON.parse(await fs.readFile(state.configPath, "utf8"));
    expect(saved.agents?.defaults?.model).toBeUndefined();
    expect(saved.meta?.migrations?.utilityModelSeparation).toBeUndefined();
    expect(resolveDefaultModelForAgent({ cfg: saved, agentId: "main" })).toBeUndefined();
    expect((await listManualSetupInferenceDetection("main")).setupComplete).toBe(false);
  });
});
