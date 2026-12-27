import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { loadPublishedGatewayReplyDispatchRuntime } from "../agents/prepared-model-runtime.js";
import { writeConfigFile } from "../config/config.js";
import { getRuntimeConfig } from "../config/io.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
} from "../config/runtime-write-application.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { getFreePort } from "../test-utils/ports.js";
import { startGatewayServerCore } from "./server-start.js";
import { captureGatewayKernel } from "./server.capture-kernel.test-support.js";
import { createPluginEnabledGatewayTestEnv } from "./test-helpers.env.js";

it("preserves computed defaults from cold startup through a live config reload", async () => {
  const token = "provider-defaults-startup-token";
  const state = await createOpenClawTestState({
    label: "provider-defaults-reload",
    env: createPluginEnabledGatewayTestEnv(),
  });
  const sourceConfig: OpenClawConfig = {
    agents: {
      entries: { main: {} },
      defaults: { model: { primary: "anthropic/claude-sonnet-4-6" } },
    },
    models: {
      providers: {
        anthropic: {
          baseUrl: "https://api.anthropic.com",
          models: [],
          apiKey: "synthetic-api-key",
        },
      },
    },
    plugins: { allow: ["anthropic", "litellm"] },
    gateway: { auth: { mode: "token", token } },
  };
  let server: Awaited<ReturnType<typeof startGatewayServerCore>> | undefined;
  try {
    await state.writeConfig(sourceConfig);
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        "anthropic:fixture": {
          type: "api_key",
          provider: "anthropic",
          key: "synthetic-api-key",
        },
      },
    });
    const kernel = await captureGatewayKernel(async () => {
      server = await startGatewayServerCore(await getFreePort(), {
        bind: "loopback",
        auth: { mode: "token", token },
        controlUiEnabled: false,
        hotReloadRecovery: () => ({ status: "emitted" }),
      });
    });
    await server!.startupSettled;
    const initialConfig = getRuntimeConfig();
    expect(initialConfig).not.toBe(kernel.cfgAtStart);
    expect(kernel.gatewayRequestContext.getCommittedRuntimeConfig?.()).toBe(initialConfig);
    expect(
      getActivePluginRegistry()?.plugins.find((plugin) => plugin.id === "anthropic"),
    ).toMatchObject({ enabled: true, status: "loaded" });
    expect(initialConfig.models?.providers?.anthropic?.models).toEqual([]);
    expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toEqual(sourceConfig);

    const nextSourceConfig: OpenClawConfig = { ...sourceConfig, logging: { level: "warn" } };
    await state.writeConfig(nextSourceConfig);
    await expect.poll(() => getRuntimeConfig().logging?.level, { timeout: 30_000 }).toBe("warn");
    await expect
      .poll(() => kernel.gatewayRequestContext.isConfigReloadSettled(), { timeout: 30_000 })
      .toBe(true);
    const reloadedConfig = getRuntimeConfig();
    expect.soft(kernel.gatewayRequestContext.getCommittedRuntimeConfig?.()).toBe(reloadedConfig);
    expect
      .soft((await loadPublishedGatewayReplyDispatchRuntime({ agentId: "main" }))?.config)
      .toBe(reloadedConfig);
    expect(reloadedConfig).not.toBe(initialConfig);
    expect(
      getActivePluginRegistry()?.plugins.find((plugin) => plugin.id === "anthropic"),
    ).toMatchObject({ enabled: true, status: "loaded" });
    expect(reloadedConfig.models?.providers?.anthropic?.models).toEqual([]);
    const litellm = () =>
      getActivePluginRegistry()?.plugins.find((plugin) => plugin.id === "litellm")?.status;
    expect(litellm()).not.toBe("loaded");
    const requireImmediateApplication = true;
    const application = createRuntimeConfigWriteApplication(undefined, {
      requireImmediateApplication,
    });
    await writeConfigFile(
      {
        ...nextSourceConfig,
        agents: {
          ...nextSourceConfig.agents,
          defaults: { model: { primary: "litellm/claude-opus-4-6" } },
        },
      },
      attachRuntimeConfigWriteApplication(
        { runtimeRefresh: { requireImmediateApplication } },
        application,
      ),
    );
    await expect(application.result).resolves.toBe("applied");
    expect(litellm()).toBe("loaded");
    const selectedSourceConfig = JSON.parse(await fs.readFile(state.configPath, "utf8"));
    const selectedModel = getRuntimeConfig().agents?.defaults?.model;

    const accessConfig = {
      ...selectedSourceConfig,
      plugins: {
        allow: ["anthropic", "muse", "litellm"],
        entries: { muse: { enabled: true } },
      },
    };
    await expect(
      writeConfigFile(accessConfig, {
        runtimeRefresh: { requireImmediateApplication: true },
      }),
    ).rejects.toThrow("Update or enable the selected provider plugin");
    expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toEqual(selectedSourceConfig);
    await writeConfigFile(accessConfig);
    expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toMatchObject(accessConfig);
    expect(getRuntimeConfig().agents?.defaults?.model).toEqual(selectedModel);
  } finally {
    await server?.close({ reason: "runtime defaults reload test complete" });
    await state.cleanup();
  }
}, 90_000);
