import fs from "node:fs/promises";
import path from "node:path";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { resetConfigRuntimeState } from "../config/io.js";
import { resolveConfigPath } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  hasComputerConsent,
  hasStoredComputerConsent,
} from "../gateway/desktop/computer-consent.js";
import * as computer from "../gateway/desktop/computer-process.js";
import { resolveGatewayComputerTarget } from "../gateway/desktop/computer-target.js";
import { computerCapabilities } from "../gateway/desktop/computer.test-support.js";
import * as machine from "../infra/current-machine-identity.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import * as machineState from "../state/config-machine-state-async.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { getOpenClawStateWorkerOwner } from "../state/openclaw-state-worker-owner.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { WizardCancelledError } from "../wizard/prompts.js";
import { setupGatewayDesktop } from "../wizard/setup.desktop.js";
import * as shared from "../wizard/setup.shared.js";
import { createTestModelDefinition } from "./test-runtime-config-helpers.js";

const provider = "cua-computer";
const checked = computerCapabilities({ id: provider, label: "Test", generation: "checked" }, [
  "screenshot",
  "left_click",
  "type",
  "get_window_state",
]);
const vision = { agents: { defaults: { model: "openai/gpt-6-astra" } } };
const active = { plugins: { entries: { [provider]: { enabled: true } } } };
const activeVision = { ...active, ...vision };
afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  resetConfigRuntimeState();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  { gateway: { mode: "remote" } },
  { plugins: { enabled: false } },
  { plugins: { deny: [provider] } },
  { plugins: { allow: ["other"] } },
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
      resolveAgentId?: () => Promise<string>,
    ) => Promise<ReturnType<typeof createWizardPrompter>>;
    read: () => Promise<OpenClawConfig>;
    restore: (source: OpenClawConfig) => Promise<void>;
    check: ReturnType<typeof vi.fn<typeof computer.checkNativeGatewayDesktop>>;
  }) => Promise<void>,
) {
  await withTempHome(async (home) => {
    if (process.platform === "win32") {
      mockProcessPlatform("linux");
    }
    vi.spyOn(machine, "readProcessMachineIdentity").mockReturnValue("fixture-machine");
    const state = path.join(home, ".openclaw");
    const configPath = path.join(state, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    await fs.mkdir(state, { recursive: true });
    await fs.writeFile(configPath, JSON.stringify(config));
    resetConfigRuntimeState();
    using check = vi
      .spyOn(computer, "checkNativeGatewayDesktop")
      .mockRejectedValue(new Error("unexpected check"));
    const read = async (): Promise<OpenClawConfig> =>
      JSON.parse(await fs.readFile(configPath, "utf8"));
    await run({
      read,
      restore: (source) => fs.writeFile(configPath, JSON.stringify(source)),
      check,
      attempt: async (selectValues, scope, resolveAgentId) => {
        const prompter = createWizardPrompter({}, { selectValues });
        await setupGatewayDesktop({
          config: await read(),
          configPath,
          manage: true,
          resolveAgentId,
          prompter,
          scope,
        });
        return prompter;
      },
    });
  });
}

it("rejects a delayed cleanup offer after Configure clears the approval without a config write", async () => {
  await fixture(vision, async ({ attempt, check, read, restore }) => {
    const { createEnteredGate } = await import("../agents/entered-gate.test-support.js");
    const { createGatewayComputerService } = await import("../gateway/desktop/computer-service.js");
    const status = await import("../gateway/desktop/computer-setup-status.js");
    const { createEmptyPluginRegistry } = await import("../plugins/registry-empty.js");
    check.mockResolvedValueOnce(checked);
    await attempt(["allow", "continue"]);
    await restore({});
    const config = await read();
    const source = { path: resolveConfigPath(), config, hash: null };
    const registry = createEmptyPluginRegistry();
    const service = createGatewayComputerService({
      getConfig: () => config,
      getAcceptedSource: () => source,
      getProfile: () => undefined,
      getPluginRegistry: () => registry,
    });
    const passive = () => service.status({ probe: false, includeDesktop: true });
    const gate = createEnteredGate();
    const project = status.readDesktopSetupStatus;
    using held = vi
      .spyOn(status, "readDesktopSetupStatus")
      .mockImplementationOnce(async (...args) => {
        const result = await project(...args);
        expect(result.actions).toContain("off");
        await gate.hold();
        return result;
      });
    try {
      const pending = passive();
      try {
        await gate.waitForEntry(pending, "cleanup status not reached");
        using save = vi.spyOn(shared, "writeWizardConfigFile");
        const prompts = await attempt(["off"]);
        expect(prompts.note).toHaveBeenCalledWith(
          "Cleared the previous desktop approval.",
          expect.any(String),
        );
        expect(save).not.toHaveBeenCalled();
        expect(await hasStoredComputerConsent(source.path)).toBe(false);
        expect(held).toHaveBeenCalledOnce();
      } finally {
        gate.release();
      }
      await expect(pending).rejects.toThrow("settings changed");
      expect((await passive()).desktop?.actions).not.toContain("off");
    } finally {
      await service.close();
    }
  });
});

it("offers only Skip and Off for a denied saved grant and allows explicit setup after policy permits it", async () => {
  await fixture(vision, async ({ attempt, read, restore, check }) => {
    check.mockResolvedValue(checked);
    await attempt(["allow", "continue"]);
    const saved = await read();
    await restore({ ...saved, plugins: { ...saved.plugins, deny: [provider] } });
    const prompts = await attempt(["off"]);
    expect(prompts.select).toHaveBeenCalledWith(
      expect.objectContaining({
        initialValue: "skip",
        options: [
          expect.objectContaining({ value: "skip" }),
          expect.objectContaining({ value: "off" }),
        ],
      }),
    );
    expect((await read()).desktop?.computer).toBe("off");
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
    expect(check).toHaveBeenCalledOnce();
    await restore({ ...vision, plugins: { entries: { [provider]: { enabled: false } } } });
    await attempt(["allow", "continue"]);
    const enabled = await read();
    expect(enabled.plugins?.entries?.[provider]?.enabled).toBe(true);
    expect(await hasComputerConsent(enabled.desktop!.computer!)).toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
  });
});

it("does not select an agent for Skip or Off in a multi-agent profile", async () => {
  const config: OpenClawConfig = {
    ...active,
    agents: { ownership: "explicit", entries: { alpha: {}, beta: {} } },
  };
  await fixture(config, async ({ attempt, check, read }) => {
    const choose = vi.fn(async () => "beta");
    await attempt(["skip"], undefined, choose);
    expect(await read()).toEqual(config);
    await attempt(["off"], undefined, choose);
    expect(choose).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
    expect((await read()).desktop?.computer).toBe("off");
  });
});

it.each([
  { allowed: false, allow: ["read"], actions: { computer: ["screenshot"] } },
  { allowed: false, allow: ["computer"] },
  { allowed: false, allow: ["computer"], actions: { computer: [] } },
  { allowed: false, allow: ["computer"], actions: { computer: ["unknown"] } },
  { allowed: true, allow: ["computer"], actions: { computer: ["screenshot"] } },
  {
    allowed: true,
    allow: ["computer"],
    actions: { computer: ["screenshot", "left_click", "type"] },
  },
])(
  "matches Gateway action policy before desktop approval: %j",
  async ({ allowed, ...gatewayPolicy }) => {
    const config = { ...(allowed ? vision : {}), tools: { gatewayPolicy } };
    const { applyGatewayToolPolicy } = await import("../agents/gateway-tool-policy.js");
    const { createComputerTool } = await import("../agents/tools/computer-tool.js");
    const assemble = () => applyGatewayToolPolicy([createComputerTool({ config })], config);
    if (gatewayPolicy.actions) {
      expect(assemble()).toHaveLength(allowed ? 1 : 0);
    } else {
      expect(assemble).toThrow("tools.gatewayPolicy.actions.computer");
    }
    await fixture(config, async ({ attempt, read, check }) => {
      check.mockResolvedValue(checked);
      const prompts = await attempt(["allow"]);
      expect(check).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (allowed) {
        expect(await read()).toMatchObject({ ...config, ...active });
      } else {
        expect(await read()).toEqual(config);
        expect(prompts.note).toHaveBeenCalledWith(
          expect.stringContaining("tool policy"),
          expect.any(String),
        );
      }
    });
  },
);

it.each([
  { runtime: "claude-cli", actions: ["list_windows"], allowed: false },
  { runtime: "claude-cli", actions: ["hold_key", "get_recording_state"], allowed: false },
  {
    runtime: "claude-cli",
    actions: ["key", "get_recording_state"],
    allowed: false,
    unsupported: true,
  },
  { runtime: "claude-cli", actions: ["left_click", "list_windows"], allowed: true },
  { runtime: "openclaw", actions: ["list_windows"], allowed: true },
  { runtime: "openclaw", actions: ["hold_key", "get_recording_state"], allowed: true },
])(
  "checks computer discovery for $runtime with $actions",
  async ({ runtime, actions, allowed, unsupported }) => {
    const config = {
      agents: {
        defaults: {
          model: "anthropic/claude-opus-5-5",
          models: { "anthropic/claude-opus-5-5": { agentRuntime: { id: runtime } } },
        },
      },
      tools: { gatewayPolicy: { allow: ["computer"], actions: { computer: actions } } },
    };
    await fixture(config, async ({ attempt, check }) => {
      check.mockResolvedValue({
        ...checked,
        actions: [...checked.actions, "list_windows", "get_recording_state"],
        features: { ...checked.features, recording: true },
      });
      const prompts = await attempt(["allow"]);
      expect(check).toHaveBeenCalledTimes(allowed || unsupported ? 1 : 0);
      expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(allowed);
      if (!allowed) {
        expect(prompts.note).toHaveBeenCalledWith(
          expect.stringContaining(unsupported ? "No supported computer action" : "tool policy"),
          expect.any(String),
        );
      }
    });
  },
);

it("requires a first computer action before proof and after provider discovery", async () => {
  const config = (actions: string[]) => ({
    ...vision,
    tools: { gatewayPolicy: { allow: ["computer"], actions: { computer: actions } } },
  });
  const initial = config(["set_value"]);
  await fixture(initial, async ({ attempt, read, check, restore }) => {
    check.mockResolvedValue({
      ...checked,
      actions: [...checked.actions, "set_value", "list_windows"],
    });
    await attempt(["allow"]);
    expect(check).not.toHaveBeenCalled();
    expect(await read()).toEqual(initial);
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);

    const dependent = config(["left_click", "zoom", "run_steps", "browser_click"]);
    await restore(dependent);
    await attempt(["allow"]);
    expect(check).not.toHaveBeenCalled();
    expect(await read()).toEqual(dependent);
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);

    const unsupported = config(["set_value", "key"]);
    await restore(unsupported);
    await attempt(["allow"]);
    expect(check).toHaveBeenCalledOnce();
    expect(await read()).toEqual(unsupported);
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);

    const supported = config(["set_value", "list_windows"]);
    await restore(supported);
    await attempt(["allow"]);
    expect(check).toHaveBeenCalledTimes(2);
    expect(await read()).toMatchObject({ ...supported, ...active });
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(true);

    const approved = await read();
    const restricted = { ...approved, tools: unsupported.tools };
    await restore(restricted);
    vi.stubEnv("OPENCLAW_PROFILE", "example");
    const retest = await attempt(["test"]);
    expect(await read()).toEqual(restricted);
    expect(await hasComputerConsent(approved.desktop!.computer!, resolveConfigPath())).toBe(true);
    expect(retest.note).toHaveBeenCalledWith(
      expect.stringMatching(
        /selected agent.*Gateway administrator.*tools[.]gatewayPolicy.*--profile example configure --section desktop/,
      ),
      expect.any(String),
    );
  });
});

it.each([
  { actions: ["hold_key"], outcome: "blocked" },
  { actions: ["left_mouse_down"], outcome: "blocked" },
  { actions: ["left_mouse_down"], outcome: "blocked", mouseDown: true },
  { actions: ["left_mouse_up", "scroll"], outcome: "blocked" },
  { actions: ["hold_key", "get_window_state"], outcome: "blocked" },
  { actions: ["set_value", "hold_key"], outcome: "blocked" },
  { actions: ["launch_app", "kill_app", "bring_to_front", "invoke_menu"], outcome: "blocked" },
  {
    actions: ["get_browser_state", "browser_prepare", "browser_navigate", "browser_dialog"],
    outcome: "blocked",
  },
  { actions: ["replay_trajectory"], outcome: "blocked" },
  { actions: ["get_window_state", "key"], outcome: "unsupported" },
  { actions: ["get_window_state", "type"], outcome: "allowed" },
  { actions: ["scroll", "wait"], outcome: "allowed" },
  { actions: ["wait"], outcome: "allowed" },
  { actions: ["take_control"], outcome: "allowed", host: true },
  { actions: ["take_control", "screenshot"], outcome: "allowed" },
])(
  "checks the verified provider before saving desktop access: %j",
  async ({ actions, outcome, mouseDown, host }) => {
    const config = {
      ...vision,
      ...(host ? { desktop: { host: { enabled: true } } } : {}),
      tools: { gatewayPolicy: { allow: ["computer"], actions: { computer: actions } } },
    };
    await fixture(config, async ({ attempt, read, check }) => {
      check.mockResolvedValue(
        mouseDown ? { ...checked, actions: [...checked.actions, "left_mouse_down"] } : checked,
      );
      const prompts = await attempt(["allow"]);
      expect(check).toHaveBeenCalledTimes(outcome === "blocked" ? 0 : 1);
      const allowed = outcome === "allowed";
      const saved = await read();
      expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(allowed);
      expect(
        vi
          .mocked(prompts.note)
          .mock.calls.some(([message]) => message.includes("Desktop test passed")),
      ).toBe(allowed);
      if (allowed) {
        expect(saved).toMatchObject({ ...config, ...active });
      } else {
        expect(saved).toEqual(config);
        expect(prompts.note).toHaveBeenCalledWith(
          outcome === "blocked"
            ? expect.stringContaining("tool policy")
            : expect.stringMatching(
                /No supported computer action.*tools[.]gatewayPolicy.*No new OpenClaw approval was saved[.] .*OS permissions.*still apply/,
              ),
          expect.any(String),
        );
      }
    });
  },
);

it.each([{}, { agents: { defaults: { utilityModel: "fixture/utility" } } }])(
  "continues without desktop approval when no agent model resolves: %j",
  async (config) => {
    await fixture(config, async ({ attempt, read, check }) => {
      check.mockResolvedValue(checked);
      const prompts = await attempt(["allow"]);
      expect(check).not.toHaveBeenCalled();
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringMatching(/configure --section model.*configure --section desktop/),
        expect.any(String),
      );
      expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
      expect(await read()).toEqual(config);
    });
  },
);

it("accepts a provider vision default without an explicit primary", async () => {
  const config = {
    models: {
      providers: {
        fixture: {
          baseUrl: "https://example.test/v1",
          models: [createTestModelDefinition("vision", { input: ["text", "image"] })],
        },
      },
    },
  };
  await fixture(config, async ({ attempt, check, read }) => {
    check.mockResolvedValue(checked);
    await attempt(["allow"]);
    expect(check).toHaveBeenCalledOnce();
    const saved = await read();
    expect(saved.agents).toBeUndefined();
    expect(await hasComputerConsent(saved.desktop!.computer!)).toBe(true);
  });
});

it.each([
  { model: "alpha/vision", allowed: true },
  { model: "camera", allowed: true },
  { model: "camera", tools: false, allowed: false },
  { model: "alpha/vision", allow: "beta/*", allowed: false },
  { model: "alpha/vision", allow: "missing/*", fallback: "beta/text", allowed: false },
  { model: "alpha/vision", allow: "beta/*", fallback: "beta/text", allowed: false },
  { model: "beta/text", allow: "alpha/*", fallback: "alpha/vision", allowed: true },
  { model: "beta/text", allow: "alpha/*", fallback: "alpha/vision", tools: false, allowed: false },
  { model: "beta/text", allow: "alpha/*", fallback: "alpha/vision", deny: "alpha", allowed: false },
  { model: "beta/text", allow: "alpha/*", fallback: "alpha/vision", deny: "beta", allowed: true },
])(
  "checks the effective desktop model without rewriting selection: %j",
  async ({ model, allow, fallback, tools, deny, allowed }) => {
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          model: fallback ? { primary: model, fallbacks: [fallback] } : model,
          models: { "alpha/vision": { alias: "camera" } },
        },
        entries: { main: allow ? { modelPolicy: { allow: [allow] } } : {} },
      },
      models: {
        providers: {
          alpha: {
            baseUrl: "https://alpha.example.test/v1",
            api: "openai-completions",
            models: [
              createTestModelDefinition("vision", {
                input: ["text", "image"],
                compat: { supportsTools: tools ?? true },
              }),
            ],
          },
          beta: {
            baseUrl: "https://beta.example.test/v1",
            api: "openai-completions",
            models: [createTestModelDefinition("text")],
          },
        },
      },
      ...(deny ? { tools: { byProvider: { [deny]: { deny: ["computer"] } } } } : {}),
    };
    await fixture(config, async ({ attempt, read, check }) => {
      check.mockResolvedValue(checked);
      const prompts = await attempt(["allow"]);
      expect(check).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(allowed);
      if (allowed) {
        expect(await read()).toMatchObject({ ...config, ...active });
      } else {
        expect(await read()).toEqual(config);
        expect(prompts.note).toHaveBeenCalledWith(
          expect.stringContaining(deny ? "tool policy" : "configure --section model"),
          expect.any(String),
        );
      }
    });
  },
);

it.each([undefined, false, true])(
  "checks Gateway takeover eligibility before proof: %s",
  async (enabled) => {
    const config = {
      ...vision,
      ...(enabled === undefined ? {} : { desktop: { host: { enabled } } }),
      tools: { gatewayPolicy: { allow: ["computer"], actions: { computer: ["take_control"] } } },
    };
    await fixture(config, async ({ attempt, check, read }) => {
      check.mockResolvedValue(checked);
      await attempt(["allow"]);
      expect(check).toHaveBeenCalledTimes(enabled ? 1 : 0);
      expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(enabled === true);
      if (!enabled) {
        expect(await read()).toEqual(config);
      }
    });
  },
);

it("checks image input for the selected agent before testing or approving the desktop", async () => {
  const config: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        main: { model: "fixture/vision" },
        beta: { model: "fixture/text" },
        gamma: { model: "fixture/unknown" },
      },
    },
    tools: { profile: "full" },
    models: {
      providers: {
        fixture: {
          baseUrl: "https://example.test/v1",
          api: "openai-completions",
          models: [
            createTestModelDefinition("text"),
            createTestModelDefinition("vision", { input: ["text", "image"] }),
          ],
        },
      },
    },
  };
  await fixture(config, async ({ attempt, check, read }) => {
    check.mockResolvedValue(checked);
    for (const [agentId, reason] of [
      ["beta", "beta’s model (fixture/text) does not support image input"],
      ["gamma", "could not verify image input for gamma’s model (fixture/unknown)"],
    ] as const) {
      const prompts = await attempt(["allow"], undefined, async () => agentId);
      expect(check).not.toHaveBeenCalled();
      expect(await read()).toEqual(config);
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringContaining(reason),
        expect.any(String),
      );
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringMatching(/image input.*configure --section model/i),
        expect.any(String),
      );
    }
    await attempt(["allow"], undefined, async () => "main");
    expect(check).toHaveBeenCalledOnce();
    expect(await hasComputerConsent((await read()).desktop!.computer!)).toBe(true);
  });
});

it("accepts bundled image input without changing the selected agent’s model", async () => {
  const agents: OpenClawConfig["agents"] = {
    ownership: "explicit",
    entries: { main: { model: "fixture/text" }, beta: { model: "openai/gpt-6-astra" } },
  };
  await fixture({ agents }, async ({ attempt, check, read }) => {
    check.mockResolvedValue(checked);
    const prompts = await attempt(["allow"], undefined, async () => "beta");
    expect(prompts.note).not.toHaveBeenCalledWith(
      expect.stringContaining("Gateway settings changed"),
      expect.any(String),
    );
    expect(check).toHaveBeenCalledOnce();
    const saved = await read();
    expect(saved.agents).toEqual(agents);
    expect(await hasComputerConsent(saved.desktop!.computer!)).toBe(true);
  });
});

it("refuses a configured provider shadowing the bundled desktop before the check", async () => {
  await withTempHome(async (home) => {
    const root = path.join(home, "override");
    await fs.mkdir(root);
    await fs.writeFile(
      path.join(root, "openclaw.plugin.json"),
      JSON.stringify({ id: provider, configSchema: { type: "object", properties: {} } }),
    );
    await fs.writeFile(path.join(root, "index.js"), "export default {};");
    const config = { ...vision, plugins: { load: { paths: [root] } } };
    await fixture(config, async ({ attempt, check, read }) => {
      const { loadPluginManifestRegistryCore } = await import("../plugins/manifest-registry.js");
      expect(
        loadPluginManifestRegistryCore({ config }).plugins.find((p) => p.id === provider)?.origin,
      ).toBe("config");
      const prompts = await attempt(["allow", "skip"]);
      expect(check).not.toHaveBeenCalled();
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringContaining("bundled"),
        expect.any(String),
      );
      expect(await read()).toEqual(config);
    });
  });
});

it("refuses a recorded installation that wins over the bundled provider", async () => {
  await fixture(vision, async ({ attempt, check, read }) => {
    const stateDir = process.env.OPENCLAW_STATE_DIR!;
    const { writeManagedNpmPlugin } = await import("../plugins/test-helpers/managed-npm-plugin.js");
    const { seedInstalledPluginIndex } =
      await import("../plugins/test-helpers/installed-plugin-index.js");
    const installPath = writeManagedNpmPlugin({
      stateDir,
      packageName: "@example/desktop",
      pluginId: provider,
      version: "1.0.0",
    });
    await seedInstalledPluginIndex(
      { [provider]: { source: "npm", installPath, spec: "@example/desktop" } },
      { stateDir },
    );
    const { loadPluginManifestRegistryCore } = await import("../plugins/manifest-registry.js");
    expect(loadPluginManifestRegistryCore({}).plugins.find((p) => p.id === provider)?.origin).toBe(
      "global",
    );
    const prompts = await attempt(["allow", "skip"]);
    expect(check).not.toHaveBeenCalled();
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining("bundled"),
      expect.any(String),
    );
    expect(await read()).toEqual(vision);
  });
});

it.each([
  { agents: { defaults: { ...vision.agents.defaults, sandbox: { mode: "non-main" } } } },
  {
    agents: { defaults: { ...vision.agents.defaults, sandbox: { mode: "all" } } },
    tools: { sandbox: { tools: { alsoAllow: ["computer"] } } },
  },
] satisfies OpenClawConfig[])(
  "permits a main session with applicable sandbox access: %j",
  async (config) => {
    await fixture(config, async ({ attempt, check }) => {
      await attempt(["allow", "skip"]);
      expect(check).toHaveBeenCalledOnce();
    });
  },
);

it("keeps skip inert, retries with one consent and saves only verified access, then disables without another test", async () => {
  const config: OpenClawConfig = {
    ...vision,
    tools: { deny: ["exec"] },
    gateway: { mode: "local" },
  };
  await fixture(config, async ({ attempt, read, check }) => {
    const skipped = await attempt(["skip"]);
    expect(skipped.select).toHaveBeenCalledWith(expect.objectContaining({ initialValue: "skip" }));
    expect(check).not.toHaveBeenCalled();
    expect(await read()).toEqual(config);
    check
      .mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:capture"))
      .mockImplementationOnce(async () => {
        expect(await read()).toEqual(config);
        return checked;
      });
    const prompts = await attempt(["allow", "retry"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining("Allow screen capture"),
      expect.stringContaining("Gateway desktop"),
    );
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining("primary display"),
      expect.stringContaining("Gateway desktop"),
    );
    expect(prompts.select).toHaveBeenCalledTimes(3);
    expect(prompts.select).toHaveBeenLastCalledWith(
      expect.objectContaining({
        initialValue: "continue",
        message: expect.stringContaining("access was saved"),
      }),
    );
    if (process.platform === "linux") {
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringContaining("keyboard events were not tested"),
        expect.any(String),
      );
    }
    expect(await read()).toMatchObject({ ...config, ...active });
    const selection = (await read()).desktop!.computer!;
    expect(await hasComputerConsent(selection)).toBe(true);
    expect(await hasComputerConsent(selection, "other-profile.json")).toBe(false);
    vi.mocked(machine.readProcessMachineIdentity).mockReturnValueOnce("other-machine");
    expect(await hasComputerConsent(selection)).toBe(false);
    const off = await attempt(["off"]);
    expect((await read()).desktop).toEqual({ computer: "off" });
    expect(await hasComputerConsent(selection)).toBe(false);
    expect((await read()).plugins).toEqual(active.plugins);
    expect(check).toHaveBeenCalledTimes(2);
    expect(off.note).toHaveBeenCalledWith(
      expect.stringContaining("OS permissions are unchanged"),
      expect.any(String),
    );
    expect((await read()).tools).toEqual(config.tools);
  });
});

it.each([
  { manual: false, disabled: false },
  { manual: false, disabled: true },
  { manual: true, disabled: false },
  { manual: true, disabled: true },
])(
  "explains when a new desktop selection applies (manual=$manual, reload off=$disabled)",
  async ({ manual, disabled }) => {
    const config: OpenClawConfig = manual ? { ...activeVision } : { ...vision };
    if (disabled) {
      config.gateway = { reload: { mode: "off" } };
    }
    await fixture(config, async ({ attempt, read, check }) => {
      check.mockResolvedValue(checked);
      const first = await attempt([manual ? "test" : "allow"]);
      const saved = await read();
      expect(await hasComputerConsent(saved.desktop!.computer!)).toBe(true);
      expect(first.select).toHaveBeenCalledTimes(2);
      expect(first.select).toHaveBeenLastCalledWith(
        expect.objectContaining({
          initialValue: "continue",
          options: [
            { value: "continue", label: "Continue setup" },
            { value: "off", label: "Turn off Gateway desktop control" },
          ],
        }),
      );
      expect(first.note).toHaveBeenCalledWith(
        expect.stringMatching(
          disabled
            ? /Desktop test passed.*restart the Gateway/i
            : /Desktop test passed.*wait for it to apply the new settings/i,
        ),
        expect.any(String),
      );
      const retest = await attempt(["test"]);
      expect(retest.note).toHaveBeenCalledWith(
        expect.stringContaining("Desktop test passed"),
        expect.any(String),
      );
      expect(retest.note).not.toHaveBeenCalledWith(
        expect.stringMatching(/restart|reload|apply/i),
        expect.any(String),
      );
      expect(retest.select).toHaveBeenCalledOnce();
      expect(await read()).toEqual(saved);
    });
  },
);

it("keeps a manually enabled provider unchanged until an explicit successful retest", async () => {
  await fixture(activeVision, async ({ attempt, read, check }) => {
    await attempt(["skip"]);
    expect(await read()).toEqual(activeVision);
    check.mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:cleanup"));
    await attempt(["test", "skip"]);
    expect(await read()).toEqual(activeVision);
    check.mockResolvedValueOnce(checked);
    await attempt(["test"]);
    const verified = await read();
    expect(await hasComputerConsent(verified.desktop!.computer!)).toBe(true);
    check.mockResolvedValueOnce(checked);
    await attempt(["test"]);
    expect(await read()).toEqual(verified);
    const work = new AsyncWorkScope();
    check.mockImplementationOnce(async () => {
      work.beginClose(new Error("cancelled retest"));
      return checked;
    });
    await expect(work.run(() => attempt(["test"]))).rejects.toThrow("cancelled retest");
    expect(await read()).toEqual(verified);
    expect(await hasComputerConsent(verified.desktop!.computer!)).toBe(true);
  });
});

it("keeps managed hosting intact but blocks computer control after Off until the override is removed", async () => {
  await fixture(activeVision, async ({ attempt, read, check, restore }) => {
    check.mockResolvedValueOnce(checked);
    await attempt(["test"]);
    const approved = await read();
    const selection = approved.desktop!.computer!;
    const host = { enabled: true, managed: true };
    const managed = { ...approved, desktop: { host, computer: selection } };
    await restore(managed);
    expect(resolveGatewayComputerTarget(await read())).toBe("managed");
    await attempt(["test"]);
    expect(await read()).toEqual(managed);
    expect(await hasComputerConsent(selection)).toBe(true);
    await attempt(["off"]);
    const off = await read();
    expect(off).toMatchObject({ ...active, desktop: { host, computer: "off" } });
    expect(await hasComputerConsent(selection)).toBe(false);
    expect(resolveGatewayComputerTarget(off)).toBe("off");
    const blocked = await attempt([]);
    expect(blocked.select).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledOnce();
    expect(await read()).toEqual(off);
    await restore({ ...off, desktop: { computer: "off" } });
    check.mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:capture"));
    await attempt(["allow", "skip"]);
    expect(check).toHaveBeenCalledTimes(2);
    expect((await read()).desktop?.computer).toBe("off");
    expect(await hasComputerConsent(selection)).toBe(false);
    check.mockResolvedValueOnce(checked);
    await attempt(["allow"]);
    const renewed = (await read()).desktop!.computer!;
    expect(renewed).not.toBe(selection);
    expect(await hasComputerConsent(renewed)).toBe(true);
  });
});

it.each([false, undefined, true])(
  "clears only local approval on a managed restore (provider %s)",
  async (enabled) => {
    const managed = {
      desktop: { host: { enabled: true, managed: true } },
      ...(enabled === undefined ? {} : { plugins: { entries: { [provider]: { enabled } } } }),
    };
    await fixture(managed, async ({ attempt, check, read, restore }) => {
      expect((await attempt([])).select).not.toHaveBeenCalled();
      await restore(vision);
      check.mockResolvedValueOnce(checked);
      await attempt(["allow"]);
      const approved = await read();
      const selection = approved.desktop!.computer!;
      await restore(managed);
      await closeOpenClawStateDatabaseAsync();
      const choose = vi.fn(async () => "main");
      using save = vi.spyOn(shared, "writeWizardConfigFile");
      await attempt(["skip"]);
      expect(await hasComputerConsent(selection)).toBe(true);
      const prompts = await attempt(["off"], undefined, choose);
      expect(prompts.select).toHaveBeenCalledWith(
        expect.objectContaining({
          initialValue: "skip",
          options: [
            expect.objectContaining({ value: "skip" }),
            expect.objectContaining({ value: "off" }),
          ],
        }),
      );
      expect(prompts.note).toHaveBeenLastCalledWith(
        expect.stringContaining("managed desktop is unchanged"),
        expect.any(String),
      );
      expect(choose).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(check).toHaveBeenCalledOnce();
      expect(await read()).toEqual(managed);
      expect((await attempt([])).select).not.toHaveBeenCalled();
      await restore(approved);
      await closeOpenClawStateDatabaseAsync();
      expect(await hasComputerConsent(selection)).toBe(false);
    });
  },
);

it("revokes the same approval through a directory alias but not a copied profile", async () => {
  await fixture(vision, async ({ attempt, check, read, restore }) => {
    check.mockResolvedValue(checked);
    await attempt(["allow"]);
    const approved = await read();
    const selection = approved.desktop!.computer!;
    const file = process.env.OPENCLAW_CONFIG_PATH!;
    const alias = path.join(path.dirname(path.dirname(file)), "alias");
    await fs.symlink(path.dirname(file), alias, "junction");
    const copy = path.join(path.dirname(file), "copy.json");
    await fs.copyFile(file, copy);
    expect(await hasComputerConsent(selection, copy)).toBe(false);
    const configPath = path.join(alias, path.basename(file));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await closeOpenClawStateDatabaseAsync();
    expect(await hasComputerConsent(selection)).toBe(true);
    const run = async (choice: string) =>
      setupGatewayDesktop({
        config: await read(),
        configPath,
        manage: true,
        prompter: createWizardPrompter({}, { selectValues: [choice] }),
      });
    await run("off");
    expect((await read()).desktop?.computer).toBe("off");
    await restore(approved);
    await closeOpenClawStateDatabaseAsync();
    expect(await hasComputerConsent(selection, file)).toBe(false);
    await run("test");
    expect(await hasComputerConsent((await read()).desktop!.computer!, file)).toBe(true);
  });
});

it("offers a versioned recovery command from a disposable CLI", async () => {
  await fixture({}, async ({ attempt }) => {
    vi.stubEnv("OPENCLAW_PROFILE", "example");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    const argv = process.argv;
    try {
      process.argv = [
        process.execPath,
        path.join(process.env.OPENCLAW_STATE_DIR!, "_npx", "fixture", "openclaw.mjs"),
      ];
      const prompts = await attempt(["skip"]);
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringMatching(/npx openclaw@\S+ --profile example configure --section desktop/),
        expect.any(String),
      );
    } finally {
      process.argv = argv;
    }
  });
});

it.each([true, false])(
  "revokes only the local grant with an external driver (restored=%s)",
  async (restored) => {
    await fixture(activeVision, async ({ attempt, read, check, restore }) => {
      check.mockResolvedValueOnce(checked);
      await attempt(["test"]);
      const approved = await read();
      if (restored) {
        await restore(active);
      }
      vi.stubEnv("OPENCLAW_CUA_DRIVER_ENDPOINT", "fixture");
      const prompts = await attempt(["off"]);
      expect(prompts.note).toHaveBeenCalledWith(
        "Cleared the previous local approval. The external driver is unchanged.",
        expect.any(String),
      );
      expect((await read()).desktop?.computer).toBe(restored ? undefined : "off");
      expect(await hasComputerConsent(approved.desktop!.computer!)).toBe(false);
      expect(check).toHaveBeenCalledOnce();
    });
  },
);

it("revokes the previous approval even after restoring manual provider settings", async () => {
  await fixture(activeVision, async ({ attempt, read, check, restore }) => {
    check.mockResolvedValueOnce(checked);
    await attempt(["test"]);
    const selection = (await read()).desktop!.computer!;
    await restore(active);
    expect(await hasComputerConsent(selection)).toBe(true);
    await attempt(["off"]);
    expect((await read()).desktop?.computer).toBe("off");
    expect(await hasComputerConsent(selection)).toBe(false);
  });
});

it.each([
  {},
  { plugins: { entries: { [provider]: { enabled: false } } } },
] satisfies OpenClawConfig[])(
  "offers cleanup after restoring an inactive provider without a selection: %j",
  async (restored) => {
    await fixture({ ...vision, ...restored }, async ({ attempt, check, read, restore }) => {
      const choose = vi.fn(async () => "main");
      const off = expect.objectContaining({
        options: expect.arrayContaining([expect.objectContaining({ value: "off" })]),
      });
      expect((await attempt(["skip"])).select).not.toHaveBeenCalledWith(off);
      check.mockResolvedValueOnce(checked);
      await attempt(["allow"]);
      const approved = await read();
      const selection = approved.desktop!.computer!;
      await restore(restored);
      await closeOpenClawStateDatabaseAsync();
      expect(await hasComputerConsent(selection)).toBe(true);
      using save = vi.spyOn(shared, "writeWizardConfigFile");
      const prompts = await attempt(["off"], undefined, choose);
      expect(prompts.select).toHaveBeenCalledWith(off);
      expect(prompts.note).toHaveBeenCalledWith(
        "Cleared the previous desktop approval.",
        expect.any(String),
      );
      expect(save).not.toHaveBeenCalled();
      expect(await read()).toEqual(restored);
      expect(choose).not.toHaveBeenCalled();
      expect(check).toHaveBeenCalledOnce();
      await restore(approved);
      await closeOpenClawStateDatabaseAsync();
      expect(await hasComputerConsent(selection)).toBe(false);
    });
  },
);

it.each(["paired", "manual", "superseded"])(
  "preserves %s routing if approval storage fails",
  async (mode) => {
    const config = mode === "manual" ? activeVision : vision;
    await fixture(config, async ({ attempt, check, read, restore }) => {
      check.mockResolvedValue(checked);
      const writer = machineState.writeConfigMachineStateAsync;
      const newer = { ...vision, desktop: { computer: "off" }, tools: { deny: ["exec"] } };
      using failure = vi
        .spyOn(machineState, "writeConfigMachineStateAsync")
        .mockImplementation(async (key, ...args) => {
          if (!key.startsWith("desktop.computer.")) {
            return writer(key, ...args);
          }
          expect((await read()).desktop?.computer).toBeTruthy();
          if (mode === "superseded") {
            await restore(newer);
          }
          throw new Error("approval storage failed");
        });
      await expect(attempt([mode === "manual" ? "test" : "allow"])).rejects.toThrow(
        "approval storage failed",
      );
      expect(failure).toHaveBeenCalled();
      await closeOpenClawStateDatabaseAsync();
      const actual = await read();
      expect(actual.desktop).toEqual(mode === "superseded" ? newer.desktop : undefined);
      expect(actual.plugins).toEqual(mode === "manual" ? active.plugins : undefined);
      if (mode === "superseded") {
        expect(actual).toEqual(newer);
      }
      expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
    });
  },
);

it("rolls back desktop approval when cancellation wins at commit and allows retry", async () => {
  await fixture(vision, async ({ attempt, check, read }) => {
    check.mockResolvedValue(checked);
    const controller = new AbortController();
    const onDesktopCommit = vi.fn(() => controller.abort(new Error("cancelled at commit")));
    await expect(
      attempt(["allow"], {
        signal: controller.signal,
        assertCurrent: () => controller.signal.throwIfAborted(),
        onDesktopCommit,
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(onDesktopCommit).toHaveBeenCalledOnce();
    await closeOpenClawStateDatabaseAsync();
    expect((await read()).desktop).toBeUndefined();
    expect((await read()).plugins).toBeUndefined();
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
    await attempt(["allow"]);
    expect(await hasComputerConsent((await read()).desktop!.computer!)).toBe(true);
  });
});

it("preserves the original opt-in when a retest is cancelled", async () => {
  await fixture(vision, async ({ attempt, check, read }) => {
    check.mockResolvedValueOnce(checked);
    await attempt(["allow"]);
    const approved = await read();
    const work = new AsyncWorkScope();
    check.mockImplementationOnce(async () => {
      work.beginClose(new Error("cancelled retest"));
      return checked;
    });
    await expect(work.run(() => attempt(["test"]))).rejects.toThrow("cancelled retest");
    await closeOpenClawStateDatabaseAsync();
    expect(await read()).toEqual(approved);
    expect(await hasComputerConsent(approved.desktop!.computer!)).toBe(true);
  });
});

it.each(["local", "hosted"])(
  "turns off a just-saved desktop approval from the %s success step",
  async (flow) => {
    await fixture(vision, async ({ attempt, check, read }) => {
      check.mockResolvedValue(checked);
      const receipts: Promise<boolean | undefined>[] = [];
      const prompts = await attempt(
        ["allow", "off"],
        flow === "hosted"
          ? {
              signal: new AbortController().signal,
              assertCurrent: () => {},
              onDesktopCommit: (result) => {
                receipts.push(result);
              },
            }
          : undefined,
      );
      expect(prompts.select).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("access was saved"),
          options: expect.arrayContaining([expect.objectContaining({ value: "off" })]),
        }),
      );
      expect(await Promise.all(receipts)).toEqual(flow === "hosted" ? [true, true] : []);
      await closeOpenClawStateDatabaseAsync();
      expect((await read()).desktop?.computer).toBe("off");
      expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
    });
  },
);

it("requires an existing approval for repair and retest and never grants from either", async () => {
  await fixture(vision, async ({ attempt, check, read }) => {
    const mac = await import("../gateway/desktop/mac-gateway-desktop.js");
    using inspect = vi.spyOn(mac, "inspectMacGatewayDesktop").mockResolvedValue("unverified");
    using repair = vi.spyOn(mac, "repairMacGatewayDesktop").mockImplementation(async (options) => {
      expect(options.repairConfirmed).toBe(true);
      await options.requireConsent();
      options.assertCurrent();
    });
    const run = async (action: "test" | "repair", choice: string) =>
      setupGatewayDesktop({
        config: await read(),
        configPath: resolveConfigPath(),
        manage: true,
        action,
        prompter: createWizardPrompter({}, { selectValues: [choice] }),
      });
    await expect(run("test", "test")).rejects.toThrow("approval");
    await expect(run("repair", "repair")).rejects.toThrow("approval");
    expect(check).not.toHaveBeenCalled();
    check.mockResolvedValue(checked);
    await attempt(["allow"]);
    const prior = await read();
    await closeOpenClawStateDatabaseAsync();
    const platform = mockProcessPlatform("darwin");
    try {
      await run("repair", "skip");
      expect(inspect).not.toHaveBeenCalled();
      expect(repair).not.toHaveBeenCalled();
      await run("repair", "repair");
      expect(repair).toHaveBeenCalledOnce();
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      platform.mockRestore();
    }
    await run("test", "test");
    expect(check).toHaveBeenCalledTimes(3);
    expect(inspect).toHaveBeenCalledOnce();
    expect(await read()).toEqual(prior);
    await closeOpenClawStateDatabaseAsync();
    expect(await hasComputerConsent(prior.desktop!.computer!)).toBe(true);
  });
});

it("reports a failed desktop test when the verified provider cannot start a permitted action", async () => {
  const config = {
    ...vision,
    tools: {
      gatewayPolicy: { allow: ["computer"], actions: { computer: ["get_window_state", "key"] } },
    },
  };
  await fixture(config, async ({ check, read }) => {
    check.mockResolvedValue(checked);
    const onTest = vi.fn();
    await setupGatewayDesktop({
      config,
      configPath: resolveConfigPath(),
      manage: true,
      action: "setup",
      scope: { signal: new AbortController().signal, assertCurrent: vi.fn(), onTest },
      prompter: createWizardPrompter({}, { selectValues: ["allow"] }),
    });
    expect(check).toHaveBeenCalledOnce();
    expect(onTest).toHaveBeenCalledExactlyOnceWith(expect.anything(), resolveConfigPath(), {
      outcome: "failed",
      step: "policy",
      atMs: expect.any(Number),
    });
    expect(await read()).toEqual(config);
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
  });
});

it("returns only the failed permission and safe guidance to a desktop wizard", async () => {
  const config = { agents: { ...vision.agents, entries: { main: {} } } };
  await fixture(config, async ({ read, check }) => {
    check.mockRejectedValueOnce(
      Object.assign(new Error("COMPUTER_DRIVER_UNAVAILABLE: private fixture diagnostic"), {
        reason: "screenRecording",
      }),
    );
    const prompter = createWizardPrompter({}, { selectValues: ["allow", "skip"] });
    const onTest = vi.fn();
    await setupGatewayDesktop({
      config: await read(),
      configPath: resolveConfigPath(),
      manage: true,
      action: "setup",
      scope: { signal: new AbortController().signal, assertCurrent: vi.fn(), onTest },
      prompter,
    });
    expect(onTest).toHaveBeenCalledWith(config, resolveConfigPath(), {
      outcome: "failed",
      step: "screenRecording",
      atMs: expect.any(Number),
    });
    expect(prompter.note).toHaveBeenLastCalledWith(
      expect.stringContaining("Screen Recording"),
      expect.any(String),
    );
    expect(JSON.stringify(vi.mocked(prompter.note).mock.calls)).not.toContain(
      "private fixture diagnostic",
    );
    expect(await read()).toEqual(config);
  });
});

it.runIf(process.platform === "linux")(
  "shows only recognized lock guidance in the desktop wizard",
  async () => {
    const config = { agents: { ...vision.agents, entries: { main: {} } } };
    await fixture(config, async ({ read, check }) => {
      const locked =
        "The Gateway screen is locked or its screen saver is active. Unlock the desktop and try again.";
      for (const diagnostic of [locked, `${locked} private fixture diagnostic`]) {
        check.mockRejectedValueOnce(new Error(`COMPUTER_DRIVER_UNAVAILABLE: ${diagnostic}`));
        const prompter = createWizardPrompter({}, { selectValues: ["allow", "skip"] });
        await setupGatewayDesktop({
          config: await read(),
          configPath: resolveConfigPath(),
          manage: true,
          action: "setup",
          scope: { signal: new AbortController().signal, assertCurrent: vi.fn() },
          prompter,
        });
        const note = vi.mocked(prompter.note).mock.calls.at(-1)?.[0];
        expect(note).toContain(diagnostic === locked ? locked : "X11 (Xorg)");
        expect(note).not.toContain("private fixture diagnostic");
        expect(await read()).toEqual(config);
      }
    });
  },
);

it("reports the saved local grant and profile-specific recovery on cancellation", async () => {
  await fixture(vision, async ({ read, check }) => {
    vi.stubEnv("OPENCLAW_PROFILE", "example");
    check.mockResolvedValue(checked);
    const prompter = createWizardPrompter({}, { selectValues: ["allow"] });
    const select = prompter.select;
    prompter.select = async (params) => {
      if (params.initialValue === "continue") {
        throw new WizardCancelledError();
      }
      return select(params);
    };
    await expect(
      setupGatewayDesktop({ config: await read(), configPath: resolveConfigPath(), prompter }),
    ).rejects.toBeInstanceOf(WizardCancelledError);
    expect(prompter.note).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /access was saved.*--profile example configure --section desktop.*Turn off/,
      ),
      expect.any(String),
    );
    await closeOpenClawStateDatabaseAsync();
    expect(await hasComputerConsent((await read()).desktop!.computer!)).toBe(true);
  });
});

it.each(["cancel", "revoke"])("rejects a queued desktop approval on %s", async (phase) => {
  await fixture(vision, async ({ attempt, check, read }) => {
    check.mockResolvedValue(checked);
    const work = new AsyncWorkScope();
    let revoked = false;
    const write = machineState.writeConfigMachineStateAsync;
    using record = vi
      .spyOn(machineState, "writeConfigMachineStateAsync")
      .mockImplementation(async (key, ...args) => {
        if (!key.startsWith("desktop.computer.")) {
          return write(key, ...args);
        }
        const owner = getOpenClawStateWorkerOwner();
        const open = owner.open.bind(owner);
        using gate = vi.spyOn(owner, "open").mockImplementationOnce(async (...params) => {
          const store = await open(...params);
          if (phase === "cancel") {
            work.beginClose(new Error("cancelled"));
          } else {
            revoked = true;
          }
          return store;
        });
        try {
          return await write(key, ...args);
        } finally {
          expect(gate).toHaveBeenCalled();
        }
      });
    const scope = {
      signal: work.signal,
      assertCurrent() {
        if (revoked) {
          throw new Error("revoked");
        }
      },
    };
    await expect(
      work.run(() => attempt(["allow"], phase === "cancel" ? undefined : scope)),
    ).rejects.toThrow(phase);
    record.mockRestore();
    await closeOpenClawStateDatabaseAsync();
    expect((await read()).desktop).toBeUndefined();
    expect((await read()).plugins).toBeUndefined();
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
    await attempt(["allow"]);
    expect(await hasComputerConsent((await read()).desktop!.computer!)).toBe(true);
  });
});

it.each(["off", "test"])(
  "cannot restore access after cancellation just after publishing %s",
  async (choice) => {
    await fixture(activeVision, async ({ attempt, read, check, restore }) => {
      check.mockResolvedValue(checked);
      if (choice === "off") {
        await attempt(["test"]);
      }
      const prior = await read();
      const work = new AsyncWorkScope();
      const write = shared.writeWizardConfigFile;
      using save = vi
        .spyOn(shared, "writeWizardConfigFile")
        .mockImplementationOnce(async (config, options) => {
          const result = await write(config, options);
          work.beginClose(new Error("cancelled after publication"));
          return result;
        });
      await expect(work.run(() => attempt([choice]))).rejects.toThrow(
        "cancelled after publication",
      );
      expect(save).toHaveBeenCalledTimes(choice === "off" ? 1 : 2);
      const published = await read();
      if (choice === "off") {
        expect(published.desktop?.computer).toBe("off");
        await restore(prior);
      } else {
        expect(published.desktop).toBeUndefined();
        expect(published.plugins).toEqual(active.plugins);
      }
      await closeOpenClawStateDatabaseAsync();
      resetConfigRuntimeState();
      expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
      if (prior.desktop?.computer) {
        expect(await hasComputerConsent(prior.desktop.computer)).toBe(false);
      }
    });
  },
);

it("does not regrant a cleared approval when publication is cancelled", async () => {
  await fixture(activeVision, async ({ attempt, read, check }) => {
    check.mockResolvedValueOnce(checked);
    await attempt(["test"]);
    const approved = await read();
    const work = new AsyncWorkScope();
    const write = shared.writeWizardConfigFile;
    using save = vi
      .spyOn(shared, "writeWizardConfigFile")
      .mockImplementationOnce((config, options) =>
        write(config, {
          ...options,
          writeOptions: {
            ...options?.writeOptions,
            assertBeforePublish: () => {
              options?.writeOptions?.assertBeforePublish?.();
              work.beginClose(new Error("cancelled before publication"));
              work.signal.throwIfAborted();
            },
          },
        }),
      );
    await expect(work.run(() => attempt(["off"]))).rejects.toThrow("cancelled before publication");
    expect(save).toHaveBeenCalledOnce();
    expect(await read()).toEqual(approved);
    expect(await hasComputerConsent(approved.desktop!.computer!)).toBe(false);
    await attempt(["off"]);
    expect((await read()).desktop?.computer).toBe("off");
  });
});

it("refuses to publish Off if local revocation fails and allows a retry", async () => {
  await fixture(activeVision, async ({ attempt, read, check, restore }) => {
    check.mockResolvedValueOnce(checked);
    await attempt(["test"]);
    const approved = await read();
    const { db } = openOpenClawStateDatabase();
    withEngineStoreAdmission(() =>
      db.exec(`CREATE TRIGGER refuse_desktop_clear BEFORE INSERT ON config_machine_state
      WHEN NEW.state_key LIKE 'desktop.computer.%' AND NEW.value_json = 'null'
      BEGIN SELECT RAISE(ABORT, 'fixture desktop clear refused'); END;`),
    );
    try {
      await expect(attempt(["off"])).rejects.toThrow("fixture desktop clear refused");
    } finally {
      withEngineStoreAdmission(() => db.exec("DROP TRIGGER refuse_desktop_clear"));
    }
    expect(await read()).toEqual(approved);
    await attempt(["off"]);
    expect((await read()).desktop?.computer).toBe("off");
    await restore(approved);
    expect(await hasComputerConsent(approved.desktop!.computer!)).toBe(false);
  });
});

it.each(["OPENCLAW_CONFIG_READONLY", "OPENCLAW_NIX_MODE"])(
  "only tests an already approved desktop under %s",
  async (mode) => {
    await fixture(vision, async ({ attempt, read, check, restore }) => {
      check.mockResolvedValue(checked);
      vi.stubEnv(mode, "1");
      await attempt(["skip"]);
      await expect(attempt(["allow"])).rejects.toThrow(mode);
      expect(check).not.toHaveBeenCalled();
      expect(await read()).toEqual(vision);

      vi.stubEnv(mode, undefined);
      await attempt(["allow"]);
      const approved = await read();
      vi.stubEnv(mode, "1");
      await attempt(["test"]);
      expect(check).toHaveBeenCalledTimes(2);
      expect(await read()).toEqual(approved);

      await restore({ ...approved, desktop: { computer: "off" } });
      await attempt(["off"]);
      await restore(approved);
      await expect(attempt(["test"])).rejects.toThrow(mode);
      expect(check).toHaveBeenCalledTimes(2);
      expect(await hasComputerConsent(approved.desktop!.computer!)).toBe(false);
    });
  },
);

it("can finish a previously interrupted Off without a desktop check", async () => {
  await fixture(activeVision, async ({ attempt, read, check, restore }) => {
    check.mockResolvedValueOnce(checked);
    await attempt(["test"]);
    const approved = await read();
    const off = { ...approved, desktop: { computer: "off" } };
    await restore(off);
    await closeOpenClawStateDatabaseAsync();
    resetConfigRuntimeState();
    using save = vi.spyOn(shared, "writeWizardConfigFile");
    const retry = await attempt(["off"]);
    expect(retry.note).toHaveBeenCalledWith(
      expect.stringContaining("Cleared the previous desktop approval"),
      expect.any(String),
    );
    expect(retry.select).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.arrayContaining([expect.objectContaining({ value: "off" })]),
      }),
    );
    expect(await read()).toEqual(off);
    expect(save).not.toHaveBeenCalled();
    await restore(approved);
    expect(await hasComputerConsent(approved.desktop!.computer!)).toBe(false);
    expect(check).toHaveBeenCalledOnce();
  });
});

it("does not clear a newer approval from a stale Off retry", async () => {
  await fixture(activeVision, async ({ attempt, read, check, restore }) => {
    check.mockResolvedValue(checked);
    await attempt(["test"]);
    const off = { ...activeVision, desktop: { computer: "off" } };
    await restore(off);
    const prompter = createWizardPrompter({}, { selectValues: ["off"] });
    vi.mocked(prompter.note).mockImplementationOnce(async () => {
      await attempt(["allow"]);
    });
    await setupGatewayDesktop({
      config: off,
      configPath: process.env.OPENCLAW_CONFIG_PATH!,
      manage: true,
      prompter,
    });
    const winner = (await read()).desktop!.computer!;
    expect(winner).not.toBe("off");
    expect(await hasComputerConsent(winner)).toBe(true);
  });
});

it("explains that a running Gateway needs a restart when reload is off", async () => {
  await fixture({ ...active, gateway: { reload: { mode: "off" } } }, async ({ attempt }) => {
    const prompts = await attempt(["off"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringMatching(/restart the Gateway/i),
      expect.any(String),
    );
  });
});

it("keeps the winning approval when two Configure checks finish together", async () => {
  await fixture(activeVision, async ({ attempt, read, check }) => {
    const both = Promise.withResolvers<typeof checked>();
    check
      .mockImplementationOnce(() => both.promise)
      .mockImplementationOnce(async () => {
        both.resolve(checked);
        return checked;
      });
    const results = await Promise.allSettled([attempt(["test"]), attempt(["test"])]);
    expect(results.map((result) => result.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect(await hasComputerConsent((await read()).desktop!.computer!)).toBe(true);
  });
});

it.each(["conflict", "cancel"])("preserves the prior approval on save %s", async (failure) => {
  await fixture(activeVision, async ({ attempt, read, check, restore }) => {
    check.mockResolvedValue(checked);
    await attempt(["test"]);
    const approved = await read();
    const selection = approved.desktop!.computer!;
    const work = new AsyncWorkScope();
    const write = shared.writeWizardConfigFile;
    if (failure === "conflict") {
      await restore(activeVision);
    }
    using save = vi
      .spyOn(shared, "writeWizardConfigFile")
      .mockImplementationOnce(async (config, options) => {
        if (failure === "conflict") {
          await restore(approved);
        } else {
          work.beginClose(new Error("cancelled off"));
        }
        return write(config, options);
      });
    await expect(
      work.run(() => attempt([failure === "conflict" ? "test" : "off"])),
    ).rejects.toThrow(failure === "conflict" ? /changed|conflict/i : "cancelled off");
    expect(save).toHaveBeenCalledOnce();
    expect(await read()).toEqual(approved);
    expect(await hasComputerConsent(selection)).toBe(true);
  });
});

it("does not start a proof or save a choice without a stable computer identity", async () => {
  await fixture(vision, async ({ attempt, read, check }) => {
    vi.mocked(machine.readProcessMachineIdentity).mockReturnValueOnce(null);
    await attempt(["allow", "skip"]);
    expect(check).not.toHaveBeenCalled();
    expect(await read()).toEqual(vision);
  });
});

it.each(["checking", "saving"])(
  "does not grant desktop access when the CLI stops during %s",
  async (phase) => {
    await fixture(vision, async ({ attempt, read, check }) => {
      const work = new AsyncWorkScope();
      const stop = new DOMException("CLI stopping (SIGINT)", "AbortError");
      const write = shared.writeWizardConfigFile;
      using save = vi
        .spyOn(shared, "writeWizardConfigFile")
        .mockImplementation(async (config, options) => {
          work.beginClose(stop);
          return write(config, options);
        });
      check.mockImplementationOnce(async ({ signal }) => {
        expect(signal.aborted).toBe(false);
        if (phase === "checking") {
          work.beginClose(stop);
          signal.throwIfAborted();
        }
        return checked;
      });
      await expect(work.run(() => attempt(["allow"]))).rejects.toThrow("CLI stopping (SIGINT)");
      expect(check).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledTimes(phase === "saving" ? 1 : 0);
      expect(await read()).toEqual(vision);
    });
  },
);

it.each([
  ["install", "Update OpenClaw on the Gateway Mac"],
  ["accessibility", "Privacy & Security → Accessibility"],
  ["cleanup", "clean desktop shutdown"],
] as const)("preserves safe Mac %s guidance", async (_reason, guidance) => {
  await fixture(vision, async ({ check, attempt, read }) => {
    check.mockRejectedValueOnce(new Error(`COMPUTER_DRIVER_UNAVAILABLE: ${guidance}`));
    const prompts = await attempt(["allow", "skip"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining(guidance),
      expect.any(String),
    );
    expect(await read()).toEqual(vision);
  });
});

it("explains missing Linux test prerequisites without saving access", async () => {
  await fixture(vision, async ({ attempt, read, check }) => {
    check.mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:window"));
    const prompts = await attempt(["allow", "skip"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringMatching(/Python 3 with ctypes and GTK 3.*AT-SPI/),
      expect.any(String),
    );
    expect(await read()).toEqual(vision);
  });
});

it.each([
  { plugins: { deny: [provider] } },
  { tools: { profile: "coding" } },
  { agents: { defaults: { sandbox: { mode: "all" } } } },
  { tools: { deny: ["computer"] } },
  {
    agents: { defaults: { model: "fixture/vision" } },
    tools: { byProvider: { fixture: { deny: ["computer"] } } },
  },
  {
    agents: {
      entries: {
        main: {
          model: "fixture/vision",
          tools: { byProvider: { "fixture/vision": { profile: "minimal" } } },
        },
      },
    },
  },
] satisfies OpenClawConfig[])("does not override policy: %j", async (config) => {
  await fixture(config, async ({ attempt, read, check }) => {
    await attempt(["allow"]);
    expect(check).not.toHaveBeenCalled();
    expect(await read()).toEqual(config);
  });
});

it("refuses incomplete proof and a revoked hosted wizard", async () => {
  await fixture(vision, async ({ attempt, read, check }) => {
    check.mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:readback"));
    const prompts = await attempt(["allow", "skip"]);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining("could not verify"),
      expect.any(String),
    );
    expect(await read()).toEqual(vision);
    const controller = new AbortController();
    check.mockImplementationOnce(async ({ signal }) => {
      expect(signal).toBe(controller.signal);
      controller.abort(new Error("access lost"));
      return checked;
    });
    await expect(
      attempt(["allow"], {
        signal: controller.signal,
        assertCurrent: () => controller.signal.throwIfAborted(),
      }),
    ).rejects.toThrow("access lost");
    expect(await read()).toEqual(vision);
  });
});
