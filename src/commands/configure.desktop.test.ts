import fs from "node:fs/promises";
import path from "node:path";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { resetConfigRuntimeState } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as surfaces from "../plugins/public-surface-loader.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { setupGatewayDesktop, type DesktopSetupRuntime } from "../wizard/setup.desktop.js";

const provider = "cua-computer";
const active = { plugins: { entries: { [provider]: { enabled: true } } } };
const proof = {
  verified: true,
  sawWindow: true,
  clickedField: true,
  typed: true,
  readBack: true,
} as const;

afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  resetConfigRuntimeState();
  vi.unstubAllEnvs();
});

it.each([
  { gateway: { mode: "remote" } },
  active,
  { plugins: { entries: { [provider]: { enabled: false } } } },
  { desktop: { host: { enabled: true, managed: true } } },
] satisfies OpenClawConfig[])("leaves existing and remote targets alone: %j", async (config) => {
  const prompter = createWizardPrompter();
  expect(await setupGatewayDesktop({ config, configPath: "unused", prompter })).toBe(config);
  expect(prompter.select).not.toHaveBeenCalled();
});

async function fixture(
  config: OpenClawConfig,
  run: (args: {
    attempt: (
      choices: string[],
      scope?: Parameters<typeof setupGatewayDesktop>[0]["scope"],
    ) => Promise<ReturnType<typeof createWizardPrompter>>;
    read: () => Promise<OpenClawConfig>;
    runtime: ReturnType<typeof createDesktopRuntime>;
  }) => Promise<void>,
) {
  await withTempHome(async (home) => {
    const state = path.join(home, ".openclaw");
    const configPath = path.join(state, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    await fs.mkdir(state, { recursive: true });
    await fs.writeFile(configPath, JSON.stringify(config));
    resetConfigRuntimeState();
    const runtime = createDesktopRuntime();
    const load = surfaces.loadBundledPluginPublicArtifactModuleSync;
    using loader = vi.spyOn(surfaces, "loadBundledPluginPublicArtifactModuleSync");
    loader.mockImplementation((params) =>
      params.dirName === provider && params.artifactBasename === "runtime-api.js"
        ? runtime
        : load(params),
    );
    const read = async (): Promise<OpenClawConfig> =>
      JSON.parse(await fs.readFile(configPath, "utf8"));
    await run({
      read,
      runtime,
      attempt: async (selectValues, scope) => {
        const prompter = createWizardPrompter({}, { selectValues });
        await setupGatewayDesktop({
          config: await read(),
          configPath,
          manage: true,
          prompter,
          scope,
        });
        return prompter;
      },
    });
  });
}

function createDesktopRuntime() {
  return {
    testGatewayDesktop: vi.fn<DesktopSetupRuntime["testGatewayDesktop"]>(),
    stopGatewayDesktop: vi.fn<DesktopSetupRuntime["stopGatewayDesktop"]>(),
  };
}

it("keeps skip inert, retries with one consent and saves only verified access, then disables before cleanup", async () => {
  const config: OpenClawConfig = { tools: { deny: ["exec"] }, gateway: { mode: "local" } };
  await fixture(config, async ({ attempt, read, runtime }) => {
    const skipped = await attempt(["skip"]);
    expect(skipped.select).toHaveBeenCalledWith(expect.objectContaining({ initialValue: "skip" }));
    expect(runtime.testGatewayDesktop).not.toHaveBeenCalled();
    expect(await read()).toEqual(config);
    runtime.testGatewayDesktop
      .mockResolvedValueOnce({ verified: false, nextStep: "Approve screen capture" })
      .mockImplementationOnce(async () => {
        expect(await read()).toEqual(config);
        return proof;
      });
    const prompts = await attempt(["allow", "retry"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining("Approve screen capture"),
      expect.stringContaining("Gateway desktop"),
    );
    expect(prompts.select).toHaveBeenCalledTimes(2);
    expect(await read()).toMatchObject({ ...config, ...active });
    runtime.stopGatewayDesktop.mockImplementation(async () => {
      expect((await read()).plugins?.entries?.[provider]?.enabled).toBe(false);
    });
    const off = await attempt(["off"]);
    expect(runtime.stopGatewayDesktop).toHaveBeenCalledOnce();
    expect(off.note).toHaveBeenCalledWith(
      expect.stringContaining("OS permissions are unchanged"),
      expect.any(String),
    );
    expect((await read()).tools).toEqual(config.tools);
  });
});

it.each([
  { plugins: { deny: [provider] } },
  { tools: { profile: "coding" } },
  { tools: { deny: ["computer"] } },
] satisfies OpenClawConfig[])("does not override policy: %j", async (config) => {
  await fixture(config, async ({ attempt, read, runtime }) => {
    await attempt(["allow"]);
    expect(runtime.testGatewayDesktop).not.toHaveBeenCalled();
    expect(await read()).toEqual(config);
  });
});

it("refuses incomplete proof and a revoked hosted wizard", async () => {
  await fixture({}, async ({ attempt, read, runtime }) => {
    runtime.testGatewayDesktop.mockResolvedValueOnce({
      ...proof,
      readBack: false,
    });
    const prompts = await attempt(["allow", "skip"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining("could not verify"),
      expect.any(String),
    );
    expect(await read()).toEqual({});
    const controller = new AbortController();
    runtime.testGatewayDesktop.mockImplementationOnce(async ({ signal }) => {
      expect(signal).toBe(controller.signal);
      controller.abort(new Error("access lost"));
      return proof;
    });
    await expect(
      attempt(["allow"], {
        signal: controller.signal,
        assertCurrent: () => controller.signal.throwIfAborted(),
      }),
    ).rejects.toThrow("access lost");
    expect(await read()).toEqual({});
  });
});
