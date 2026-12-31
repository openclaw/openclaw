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

it.each(["darwin", "win32"] as const)(
  "does not offer desktop setup on %s even with DISPLAY",
  async (platform) => {
    const host = mockProcessPlatform(platform);
    vi.stubEnv("DISPLAY", ":7");
    try {
      const prompter = createWizardPrompter();
      for (const manage of [true, false]) {
        expect(
          await setupGatewayDesktop({ config: vision, configPath: "unused", prompter, manage }),
        ).toBe(vision);
      }
      expect(prompter.select).not.toHaveBeenCalled();
      expect(prompter.note).not.toHaveBeenCalled();
    } finally {
      host.mockRestore();
    }
  },
);

function expectOnlyOff(prompts: ReturnType<typeof createWizardPrompter>) {
  expect(prompts.select).toHaveBeenCalledWith(
    expect.objectContaining({
      initialValue: "skip",
      options: [
        expect.objectContaining({ value: "skip" }),
        expect.objectContaining({ value: "off" }),
      ],
    }),
  );
}

function expectNote(prompts: ReturnType<typeof createWizardPrompter>, match: string | RegExp) {
  expect(prompts.note).toHaveBeenCalledWith(
    typeof match === "string" ? expect.stringContaining(match) : expect.stringMatching(match),
    expect.any(String),
  );
}

async function verifyPolicy(
  config: OpenClawConfig,
  allowed: boolean,
  capabilities = checked,
  reason: string | RegExp = "tool policy",
  postProof = false,
) {
  await fixture(config, async ({ attempt, read, check }) => {
    check.mockResolvedValue(capabilities);
    const onTest = vi.fn();
    const prompts = postProof
      ? await attempt(
          ["allow"],
          { signal: new AbortController().signal, assertCurrent: vi.fn(), onTest },
          undefined,
          "setup",
        )
      : await attempt(["allow"]);
    if (postProof) {
      expect(onTest).toHaveBeenCalledExactlyOnceWith(expect.anything(), resolveConfigPath(), {
        outcome: "failed",
        step: "policy",
        atMs: expect.any(Number),
      });
    }
    expect(check).toHaveBeenCalledTimes(allowed || postProof ? 1 : 0);
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(allowed);
    if (allowed) {
      expect(await read()).toMatchObject({ ...config, ...active });
    } else {
      expect(await read()).toEqual(config);
      expectNote(prompts, reason);
    }
  });
}

async function fixture(
  config: OpenClawConfig,
  run: (args: {
    attempt: (
      choices: string[],
      scope?: Parameters<typeof setupGatewayDesktop>[0]["scope"],
      resolveAgentId?: () => Promise<string>,
      action?: "setup" | "test",
    ) => Promise<ReturnType<typeof createWizardPrompter>>;
    read: () => Promise<OpenClawConfig>;
    approve: (choice: "allow" | "test") => Promise<OpenClawConfig>;
    restore: (source: OpenClawConfig) => Promise<void>;
    check: ReturnType<typeof vi.fn<typeof computer.checkNativeGatewayDesktop>>;
  }) => Promise<void>,
) {
  await withTempHome(async (home) => {
    mockProcessPlatform("linux");
    using _ = vi
      .spyOn(await import("../gateway/desktop/computer-target.js"), "desktopSetupSupported")
      .mockResolvedValue(true);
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
    const attempt: Parameters<typeof run>[0]["attempt"] = async (
      selectValues,
      scope,
      resolveAgentId,
      action,
    ) => {
      const prompter = createWizardPrompter({}, { selectValues });
      await setupGatewayDesktop({
        config: await read(),
        configPath,
        manage: true,
        action,
        resolveAgentId,
        prompter,
        scope,
      });
      return prompter;
    };
    await run({
      read,
      check,
      attempt,
      restore: (source) => fs.writeFile(configPath, JSON.stringify(source)),
      async approve(choice) {
        check.mockResolvedValueOnce(checked);
        await attempt([choice]);
        return read();
      },
    });
  });
}

it("offers only revocation after X11 disappears and keeps manual routing untouched", async () => {
  await fixture(vision, async ({ attempt, read, check, approve }) => {
    const cfg = await approve("allow");
    const target = await import("../gateway/desktop/computer-target.js");
    vi.mocked(target.desktopSetupSupported).mockResolvedValue(false);
    const native = await import("../gateway/desktop/native-computer-launch.js");
    using _ = vi.spyOn(native, "supportsGatewayDesktop").mockResolvedValue(false);
    expect(await target.desktopAccessMode(cfg)).toBe("off");
    const skip = await attempt(["skip"]);
    expectOnlyOff(skip);
    expect(await hasComputerConsent(cfg.desktop!.computer!)).toBe(true);
    await attempt(["off"]);
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
    expect(await target.desktopAccessMode(await read())).toBeUndefined();
    expect(check).toHaveBeenCalledOnce();
  });
});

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
  await fixture(vision, async ({ attempt, read, restore, check, approve }) => {
    const saved = await approve("allow");
    await restore({ ...saved, plugins: { ...saved.plugins, deny: [provider] } });
    const prompts = await attempt(["off"]);
    expectOnlyOff(prompts);
    expect((await read()).desktop?.computer).toBe("off");
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
    expect(check).toHaveBeenCalledOnce();
    await restore({ ...vision, plugins: { entries: { [provider]: { enabled: false } } } });
    const enabled = await approve("allow");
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
  { allow: ["read"], actions: { computer: ["screenshot"] } },
  { allow: ["computer"] },
  { allow: ["computer"], actions: { computer: [] } },
])("denies desktop approval before checking a restricted Gateway: %j", async (gatewayPolicy) => {
  await verifyPolicy({ ...vision, tools: { gatewayPolicy } }, false);
});

it.each([
  { runtime: "claude-cli", actions: ["list_windows"], allowed: false },
  {
    runtime: "claude-cli",
    actions: ["key", "get_recording_state"],
    allowed: false,
    unsupported: true,
  },
  { runtime: "claude-cli", actions: ["left_click", "list_windows"], allowed: true },
  { runtime: "openclaw", actions: ["list_windows"], allowed: true },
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
    await verifyPolicy(
      config,
      allowed,
      {
        ...checked,
        actions: [...checked.actions, "list_windows", "get_recording_state"],
        features: { ...checked.features, recording: true },
      },
      unsupported ? "No permitted action" : "tool policy",
      Boolean(unsupported),
    );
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
      actions: [...checked.actions, "set_value", "list_windows", "left_mouse_down"],
    });
    const unsupported = config(["set_value", "key"]);
    for (const [candidate, calls] of [
      [initial, 0],
      [
        config([
          "left_click",
          "hold_key",
          "left_mouse_down",
          "get_window_state",
          "browser_click",
          "launch_app",
          "replay_trajectory",
        ]),
        0,
      ],
      [unsupported, 1],
    ] as const) {
      if (candidate !== initial) {
        await restore(candidate);
      }
      const prompts = await attempt(["allow"]);
      if (candidate === unsupported) {
        expectNote(
          prompts,
          /No supported computer action.*tools[.]gatewayPolicy.*No new OpenClaw approval was saved[.] .*OS permissions.*still apply/,
        );
      }
      expect(check).toHaveBeenCalledTimes(calls);
      expect(await read()).toEqual(candidate);
      expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
    }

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
    expectNote(
      retest,
      /selected agent.*Gateway administrator.*tools[.]gatewayPolicy.*--profile example configure --section desktop/,
    );
  });
});

it.each([
  { actions: ["get_window_state", "type"] },
  { actions: ["wait"] },
  { actions: ["take_control", "screenshot"] },
])("admits a usable provider action: $actions", async ({ actions }) => {
  await verifyPolicy(
    {
      ...vision,
      tools: { gatewayPolicy: { allow: ["computer"], actions: { computer: actions } } },
    },
    true,
  );
});

it.each([{}, { agents: { defaults: { utilityModel: "fixture/utility" } } }])(
  "continues without desktop approval when no agent model resolves: %j",
  async (config) => {
    await verifyPolicy(
      config,
      false,
      checked,
      /configure --section model.*configure --section desktop/,
    );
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
  await fixture(config, async ({ approve, check }) => {
    const saved = await approve("allow");
    expect(check).toHaveBeenCalledOnce();
    expect(saved.agents).toBeUndefined();
    expect(await hasComputerConsent(saved.desktop!.computer!)).toBe(true);
  });
});

it.each([
  { model: "camera", allowed: true },
  { model: "camera", tools: false, allowed: false },
  { model: "alpha/vision", allow: "beta/*", allowed: false },
  { model: "alpha/vision", allow: "missing/*", fallback: "beta/text", allowed: false },
  { model: "alpha/vision", allow: "beta/*", fallback: "beta/text", allowed: false },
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
    await verifyPolicy(
      config,
      allowed,
      checked,
      deny ? "tool policy" : "configure --section model",
    );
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
    await verifyPolicy(config, enabled === true);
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
      expectNote(prompts, reason);
      expectNote(prompts, /image input.*configure --section model/i);
    }
    await attempt(["allow"], undefined, async () => "main");
    expect(check).toHaveBeenCalledOnce();
    expect(await hasComputerConsent((await read()).desktop!.computer!)).toBe(true);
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
      expectNote(prompts, "bundled");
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
    expectNote(prompts, "bundled");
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
    expectNote(prompts, /Desktop test passed.*wait for it to apply the new settings/i);
    expect(prompts.select).toHaveBeenCalledTimes(3);
    expect(prompts.select).toHaveBeenLastCalledWith(
      expect.objectContaining({
        initialValue: "continue",
        message: expect.stringContaining("access was saved"),
      }),
    );
    expectNote(prompts, "keyboard events were not tested");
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
    expectNote(off, "OS permissions are unchanged");
    expect((await read()).tools).toEqual(config.tools);
  });
});

it("retests a manual provider without rewriting the approved selection or requesting another restart", async () => {
  await fixture(
    { ...activeVision, gateway: { reload: { mode: "off" } } },
    async ({ attempt, check, read }) => {
      check.mockResolvedValue(checked);
      const first = await attempt(["test"]);
      const saved = await read();
      expect(await hasComputerConsent(saved.desktop!.computer!)).toBe(true);
      expectNote(first, /Desktop test passed.*restart the Gateway/i);
      using save = vi.spyOn(shared, "writeWizardConfigFile");
      const retest = await attempt(["test"]);
      expectNote(retest, "Desktop test passed");
      expect(retest.note).not.toHaveBeenCalledWith(
        expect.stringMatching(/restart|reload|apply/i),
        expect.any(String),
      );
      expect(retest.select).toHaveBeenCalledOnce();
      expect(save).not.toHaveBeenCalled();
      expect(await read()).toEqual(saved);
    },
  );
});
it("keeps a manual provider intact through Skip, failed proof and cancelled retest", async () => {
  await fixture(activeVision, async ({ attempt, read, check, approve }) => {
    await attempt(["skip"]);
    expect(await read()).toEqual(activeVision);
    check.mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:cleanup"));
    await attempt(["test", "skip"]);
    expect(await read()).toEqual(activeVision);
    const approved = await approve("test");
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
it("keeps managed hosting intact but blocks computer control after Off until the override is removed", async () => {
  await fixture(activeVision, async ({ attempt, read, check, restore, approve }) => {
    const approved = await approve("test");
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

const managedHost = { host: { enabled: true, managed: true } };
it.each([
  { desktop: managedHost, plugins: { entries: { [provider]: { enabled: false } } } },
  { desktop: managedHost },
  { desktop: managedHost, ...active },
  {},
  { plugins: { entries: { [provider]: { enabled: false } } } },
  { desktop: { computer: "off" } },
] satisfies OpenClawConfig[])(
  "clears only orphan approval without changing restored routing: %j",
  async (restored: OpenClawConfig) => {
    const managed = Boolean(restored.desktop?.host);
    const interrupted = restored.desktop?.computer === "off";
    const off = expect.objectContaining({
      options: expect.arrayContaining([expect.objectContaining({ value: "off" })]),
    });
    await fixture(
      managed ? restored : interrupted ? activeVision : { ...vision, ...restored },
      async ({ attempt, check, read, restore, approve }) => {
        if (managed) {
          expect((await attempt([])).select).not.toHaveBeenCalled();
          await restore(vision);
        } else if (!interrupted) {
          expect((await attempt(["skip"])).select).not.toHaveBeenCalledWith(off);
        }
        const approved = await approve(interrupted ? "test" : "allow");
        const selection = approved.desktop!.computer!;
        await restore(restored);
        await closeOpenClawStateDatabaseAsync();
        resetConfigRuntimeState();
        const choose = vi.fn(async () => "main");
        using save = vi.spyOn(shared, "writeWizardConfigFile");
        if (managed) {
          await attempt(["skip"]);
        }
        expect(await hasComputerConsent(selection)).toBe(true);
        const prompts = await attempt(["off"], undefined, choose);
        if (managed) {
          expectOnlyOff(prompts);
          expect((await attempt([])).select).not.toHaveBeenCalled();
        } else {
          expect(prompts.select).toHaveBeenCalledWith(off);
        }
        expectNote(
          prompts,
          managed ? "managed desktop is unchanged" : "Cleared the previous desktop approval",
        );
        expect(save).not.toHaveBeenCalled();
        expect(choose).not.toHaveBeenCalled();
        expect(check).toHaveBeenCalledOnce();
        expect(await read()).toEqual(restored);
        await restore(approved);
        await closeOpenClawStateDatabaseAsync();
        expect(await hasComputerConsent(selection)).toBe(false);
      },
    );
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
      expectNote(prompts, /npx openclaw@\S+ --profile example configure --section desktop/);
    } finally {
      process.argv = argv;
    }
  });
});

it.each(["external", "external restored", "manual restored"])(
  "revokes the original local grant: %s",
  async (route) => {
    await fixture(activeVision, async ({ attempt, read, check, restore, approve }) => {
      const approved = await approve("test");
      if (route !== "external") {
        await restore(active);
      }
      const external = route.startsWith("external");
      if (external) {
        vi.stubEnv("OPENCLAW_CUA_DRIVER_ENDPOINT", "fixture");
      }
      const selection = approved.desktop!.computer!;
      expect(await hasComputerConsent(selection)).toBe(true);
      const prompts = await attempt(["off"]);
      if (external) {
        expectNote(prompts, "external driver is unchanged");
      }
      expect((await read()).desktop?.computer).toBe(
        route === "external restored" ? undefined : "off",
      );
      expect(await hasComputerConsent(selection)).toBe(false);
      expect(check).toHaveBeenCalledOnce();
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

it("turns off a just-saved approval directly from CLI success", async () => {
  await fixture(vision, async ({ attempt, check, read }) => {
    check.mockResolvedValue(checked);
    await attempt(["allow", "off"]);
    await closeOpenClawStateDatabaseAsync();
    expect((await read()).desktop?.computer).toBe("off");
    expect(await hasStoredComputerConsent(resolveConfigPath())).toBe(false);
  });
});
it("requires an existing approval for retest and never grants from it", async () => {
  await fixture(vision, async ({ attempt, check, read }) => {
    const run = () => attempt(["test"], undefined, undefined, "test");
    await expect(run()).rejects.toThrow("approval");
    expect(check).not.toHaveBeenCalled();
    check.mockResolvedValue(checked);
    await attempt(["allow"]);
    const prior = await read();
    await closeOpenClawStateDatabaseAsync();
    await run();
    expect(check).toHaveBeenCalledTimes(2);
    expect(await read()).toEqual(prior);
    await closeOpenClawStateDatabaseAsync();
    expect(await hasComputerConsent(prior.desktop!.computer!)).toBe(true);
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
  await fixture(activeVision, async ({ attempt, read, approve }) => {
    const approved = await approve("test");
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
  await fixture(activeVision, async ({ attempt, read, restore, approve }) => {
    const approved = await approve("test");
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

it("explains missing Linux test prerequisites without saving access", async () => {
  await fixture(vision, async ({ attempt, read, check }) => {
    check.mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:window"));
    const prompts = await attempt(["allow", "skip"]);
    expectNote(prompts, /Python 3 with ctypes and GTK 3.*AT-SPI/);
    expect(await read()).toEqual(vision);
  });
});

it.each([
  { plugins: { deny: [provider] } },
  { tools: { profile: "coding" } },
  { agents: { defaults: { sandbox: { mode: "all" } } } },
  { tools: { deny: ["computer"] } },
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

it("does not grant when authority is lost while proof succeeds", async () => {
  await fixture(vision, async ({ attempt, check, read }) => {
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
