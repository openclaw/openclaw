import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatCliCommand } from "../cli/command-format.js";
import { ConfigMutationConflictError } from "../config/mutate.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isContainerEnvironment } from "../infra/container-environment.js";
import { t } from "../wizard/i18n/index.js";
import { committedConfigFiles } from "./committed-config.test-support.js";
import {
  EMPTY_CONFIG_SNAPSHOT,
  queueWizardTestPrompts as queueWizardPrompts,
  runConfigureWizard,
  setupWizardTestDefaults,
  setupBaseWizardTestState as setupBaseWizardState,
  wizardTestMocks as mocks,
} from "./configure.wizard.test-support.js";

// mock-isolation: Exercise Gateway defaults without depending on the test host's container status.
vi.mock("../infra/container-environment.js", () => ({ isContainerEnvironment: vi.fn() }));

const { configureCommandFromSectionsArg } = await import("./configure.commands.js");
const { createTestConfigSnapshot } = await import("./test-runtime-config-helpers.js");

const written = () => mocks.writeConfigFile.mock.calls.at(-1)![0];
const configureWeb = () => runConfigureWizard({ sections: ["web"] });
const nativeSearchConfig: OpenClawConfig = {
  auth: { profiles: { "openai:default": { provider: "openai", mode: "oauth" } } },
};
const copilotConfig = (config: Record<string, string>): OpenClawConfig => ({
  plugins: { entries: { "github-copilot": { enabled: false, config } } },
});

function agentConfig(config: OpenClawConfig) {
  setupBaseWizardState(config);
  mocks.readConfigFileSnapshot.mockResolvedValue({
    ...EMPTY_CONFIG_SNAPSHOT,
    exists: true,
    config,
    sourceConfig: config,
  });
  queueWizardPrompts({ select: ["configure"], confirm: [], text: "/tmp/new-workspace" });
}

async function runLoopbackWizard(route: "section" | "revisit", container: boolean) {
  const { promptGatewayConfig } =
    await vi.importActual<typeof import("./configure.gateway.js")>("./configure.gateway.js");
  mocks.promptGatewayConfig.mockImplementation(promptGatewayConfig);
  vi.mocked(isContainerEnvironment).mockReturnValue(container);

  const revisit = route === "revisit";
  const loopback = ["loopback", "trusted-proxy", "off"];
  const answers = ["18789", "x-forwarded-user", "", "", "127.0.0.1"];
  queueWizardPrompts({
    select: revisit
      ? ["local", "gateway", "lan", "trusted-proxy", "off", "gateway", ...loopback, "__continue"]
      : ["local", ...loopback],
    confirm: revisit ? [false, false] : [false],
  });
  for (const value of revisit ? [...answers, ...answers] : answers) {
    mocks.clackText.mockResolvedValueOnce(value);
  }
  await runConfigureWizard(revisit ? {} : { sections: ["gateway"] });
}

function expectLoopbackWithoutConsent() {
  expect(mocks.clackConfirm).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining(t("wizard.gateway.trustedProxyAllowLoopback")),
      initialValue: false,
    }),
  );
  expect(written().gateway?.bind).toBe("loopback");
  expect(written().gateway?.auth?.trustedProxy?.allowLoopback).toBeUndefined();
}

function reachabilityWarningOrder() {
  return mocks.note.mock.invocationCallOrder.filter(
    (_, index) => mocks.note.mock.calls[index]?.[1] === "Node reachability",
  );
}

function expectWorkspaceSetup(workspaceDir: string, agentId: string) {
  expect(mocks.setupPluginConfig).toHaveBeenCalledWith(expect.objectContaining({ workspaceDir }));
  expect(mocks.setupSkills).toHaveBeenCalledWith(
    expect.any(Object),
    workspaceDir,
    expect.any(Object),
    expect.any(Object),
  );
  expect(mocks.ensureWorkspaceAndSessions).toHaveBeenCalledWith(
    workspaceDir,
    expect.any(Object),
    expect.objectContaining({ agentId }),
  );
}

describe("runConfigureWizard", () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    vi.spyOn(
      await import("../gateway/desktop/computer-target.js"),
      "desktopSetupSupported",
    ).mockResolvedValue(true);
    setupWizardTestDefaults();
    setupBaseWizardState();
  });

  it("directs invalid config to Doctor before making changes", async () => {
    mocks.readConfigFileSnapshot.mockResolvedValueOnce({
      ...EMPTY_CONFIG_SNAPSHOT,
      exists: true,
      valid: false,
      issues: [{ path: "browser.actionTimeoutTypoMs", message: "Unknown key" }],
    });
    const runtime = mocks.runtime;
    await runConfigureWizard({});
    expect(mocks.clackOutro).toHaveBeenCalledWith(
      "Config invalid. Run `openclaw doctor --fix` to apply supported repairs, then re-run configure.",
    );
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.clackSelect).not.toHaveBeenCalled();
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it.each<{
    name: string;
    gateway?: OpenClawConfig["gateway"];
    exists: boolean;
    container: boolean;
    warning: boolean;
  }>([
    {
      name: "explicit LAN",
      gateway: { bind: "lan" },
      exists: true,
      container: false,
      warning: true,
    },
    {
      name: "implicit container bind",
      gateway: { auth: { mode: "token", token: "test-token" } },
      exists: true,
      container: true,
      warning: true,
    },
    { name: "first container setup", exists: false, container: true, warning: false },
    { name: "saved config without a Gateway", exists: true, container: true, warning: false },
    {
      name: "previous remote Gateway",
      gateway: { mode: "remote", bind: "lan" },
      exists: true,
      container: false,
      warning: false,
    },
    { name: "implicit host loopback", gateway: {}, exists: true, container: false, warning: false },
    {
      name: "implicit Tailscale loopback",
      gateway: { tailscale: { mode: "serve" } },
      exists: true,
      container: true,
      warning: false,
    },
    {
      name: "unchanged container loopback",
      gateway: { bind: "loopback" },
      exists: true,
      container: true,
      warning: false,
    },
  ])(
    "handles $name before persisting and retains proxy consent",
    async ({ gateway, exists, container, warning }) => {
      const config: OpenClawConfig = gateway ? { gateway: { mode: "local", ...gateway } } : {};
      mocks.readConfigFileSnapshot.mockResolvedValue({ ...EMPTY_CONFIG_SNAPSHOT, exists, config });
      await runLoopbackWizard("section", container);

      const warnings = reachabilityWarningOrder();
      expect(warnings).toHaveLength(warning ? 1 : 0);
      if (warning) {
        expect(warnings[0]).toBeLessThan(mocks.writeConfigFile.mock.invocationCallOrder[0]!);
      }
      expectLoopbackWithoutConsent();
    },
  );

  it("warns before a same-session loopback cutover but not the initial save", async () => {
    await runLoopbackWizard("revisit", true);

    expect(mocks.writeConfigFile).toHaveBeenCalledTimes(2);
    expect(mocks.writeConfigFile.mock.calls[0]![0].gateway?.bind).toBe("lan");
    const warnings = reachabilityWarningOrder();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBeGreaterThan(mocks.writeConfigFile.mock.invocationCallOrder[0]!);
    expect(warnings[0]).toBeLessThan(mocks.writeConfigFile.mock.invocationCallOrder[1]!);
    expectLoopbackWithoutConsent();
  });

  it("dispatches the memory section and persists its verified choice without gateway setup", async () => {
    const config: OpenClawConfig = {
      memory: { search: { cache: { enabled: false } } },
    };
    setupBaseWizardState(config);
    mocks.runMemorySetupFlow.mockImplementation(async (candidate) => ({
      ...candidate,
      memory: {
        ...candidate.memory,
        search: { ...candidate.memory?.search, provider: "openai", model: "embedding-model" },
      },
    }));
    await configureCommandFromSectionsArg(["memory"]);
    expect(mocks.runMemorySetupFlow).toHaveBeenCalledOnce();
    expect(written().memory?.search).toEqual({
      cache: { enabled: false },
      provider: "openai",
      model: "embedding-model",
    });
    expect(mocks.promptGatewayConfig).not.toHaveBeenCalled();
    expect(mocks.maybeInstallDaemon).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "does not write a skipped memory section (section flag: %s)",
    async (flag) => {
      setupBaseWizardState({ gateway: { mode: "local" } });
      queueWizardPrompts({ select: ["local", "memory", "__continue"], confirm: [] });
      await runConfigureWizard(flag ? { sections: ["memory"] } : {});
      expect(mocks.runMemorySetupFlow).toHaveBeenCalledOnce();
      expect(mocks.writeConfigFile).not.toHaveBeenCalled();
      expect(mocks.clackOutro).toHaveBeenCalledWith("No configuration changes selected.");
    },
  );

  it.each([false, true])(
    "reports only other edits on an approved desktop retest (memory changed: %s)",
    async (changed) => {
      const config: OpenClawConfig = {
        gateway: { mode: "local" },
        agents: { defaults: { model: "openai/gpt-6-astra" } },
        desktop: { computer: "123e4567-e89b-42d3-a456-426614174000" },
        plugins: { entries: { "cua-computer": { enabled: true } } },
      };
      setupBaseWizardState(config);
      const current = changed ? { ...config, tools: { deny: ["exec"] } } : config;
      if (changed) {
        mocks.runMemorySetupFlow.mockResolvedValueOnce(current);
      }
      const shared = await import("../wizard/setup.shared.js");
      const consent = await import("../gateway/desktop/computer-consent.js");
      const computer = await import("../gateway/desktop/computer-process.js");
      using authority = vi.spyOn(shared, "readSetupConfigAuthority").mockResolvedValue({
        snapshot: createTestConfigSnapshot(structuredClone(current)),
        assertCurrent: vi.fn(),
      });
      using binding = vi.spyOn(consent, "computerBinding").mockResolvedValue("fixture");
      using approved = vi.spyOn(consent, "hasComputerConsent").mockResolvedValue(true);
      const { computerCapabilities } = await import("../gateway/desktop/computer.test-support.js");
      using check = vi
        .spyOn(computer, "checkNativeGatewayDesktop")
        .mockResolvedValue(
          computerCapabilities({ id: "cua-computer", label: "Test", generation: "checked" }),
        );
      mocks.createClackPrompter().select.mockResolvedValueOnce("test");
      await configureCommandFromSectionsArg(changed ? ["memory", "desktop"] : ["desktop"]);
      expect(authority).toHaveBeenCalledOnce();
      expect(binding).toHaveBeenCalledOnce();
      expect(approved).toHaveBeenCalledWith(config.desktop?.computer, expect.any(String));
      expect(check).toHaveBeenCalledOnce();
      expect(mocks.writeConfigFile).toHaveBeenCalledTimes(changed ? 1 : 0);
      if (changed) {
        expect(written()).toMatchObject(current);
      }
      expect(mocks.clackOutro).toHaveBeenCalledWith(
        changed ? "Configuration updated." : "No configuration changes selected.",
      );
    },
  );

  it("offers desktop setup without changing settings or installing a service on skip", async () => {
    setupBaseWizardState({ gateway: { mode: "local" } });
    const prompter = mocks.createClackPrompter();
    prompter.select.mockResolvedValueOnce("skip");
    await configureCommandFromSectionsArg(["desktop"]);
    expect(prompter.select).toHaveBeenCalledWith(expect.objectContaining({ initialValue: "skip" }));
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
    expect(mocks.maybeInstallDaemon).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "uses the selected agent for desktop policy (earlier section: %s)",
    async (earlier) => {
      const config: OpenClawConfig = {
        gateway: { mode: "local" },
        agents: {
          ownership: "explicit",
          entries: { alpha: {}, beta: { tools: { deny: ["computer"] } } },
        },
      };
      agentConfig(config);
      const shared = await import("../wizard/setup.shared.js");
      const assertCurrent = vi.fn();
      using authority = vi.spyOn(shared, "readSetupConfigAuthority").mockResolvedValue({
        snapshot: createTestConfigSnapshot(structuredClone(config)),
        assertCurrent,
      });
      queueWizardPrompts({ select: ["beta"], confirm: [] });
      const prompter = mocks.createClackPrompter();
      prompter.select.mockResolvedValueOnce("allow");
      await runConfigureWizard({ sections: earlier ? ["memory", "desktop"] : ["desktop"] });
      expect(authority).toHaveBeenCalledOnce();
      expect(assertCurrent).toHaveBeenCalled();
      expect(prompter.note).toHaveBeenCalledWith(
        expect.stringContaining("tool policy excludes computer"),
        expect.any(String),
      );
      expect(
        mocks.clackSelect.mock.calls.filter(
          ([p]) => p.message === "Which agent do you want to configure?",
        ),
      ).toHaveLength(1);
      expect(mocks.writeConfigFile).not.toHaveBeenCalled();
    },
  );

  it.each(["fresh", "removed", "during"])(
    "checks the current desktop agent roster: %s",
    async (scenario) => {
      const config: OpenClawConfig = {
        gateway: { mode: "local" },
        agents: { ownership: "explicit", entries: { alpha: {}, beta: {} } },
      };
      agentConfig(config);
      const shared = await import("../wizard/setup.shared.js");
      const current: OpenClawConfig = {
        ...config,
        agents: {
          ownership: "explicit",
          entries: { alpha: {}, gamma: { tools: { deny: ["computer"] } } },
        },
      };
      const assertCurrent = vi.fn(() => {
        if (scenario === "during") {
          throw new ConfigMutationConflictError("roster changed during selection");
        }
      });
      using authority = vi.spyOn(shared, "readSetupConfigAuthority").mockResolvedValue({
        snapshot: createTestConfigSnapshot(current),
        assertCurrent,
      });
      queueWizardPrompts({ select: [scenario === "removed" ? "beta" : "gamma"], confirm: [] });
      const prompter = mocks.createClackPrompter();
      prompter.select.mockResolvedValueOnce("allow");
      const result = runConfigureWizard({
        sections: scenario === "removed" ? ["memory", "desktop"] : ["desktop"],
      });
      if (scenario === "removed") {
        await expect(result).rejects.toThrow('Unknown agent id "beta"');
      } else {
        if (scenario === "during") {
          await expect(result).rejects.toThrow("roster changed during selection");
        } else {
          await result;
          expect(prompter.note).toHaveBeenCalledWith(
            expect.stringContaining("tool policy excludes computer"),
            expect.any(String),
          );
        }
        expect(mocks.clackSelect).toHaveBeenCalledWith(
          expect.objectContaining({
            options: [
              { value: "alpha", label: "alpha" },
              { value: "gamma", label: "gamma" },
            ],
          }),
        );
      }
      expect(authority).toHaveBeenCalledOnce();
      expect(mocks.writeConfigFile).not.toHaveBeenCalled();
    },
  );

  it("disables search when plugin policy leaves no available provider", async () => {
    mocks.resolveSearchProviderOptions.mockReturnValue([]);
    queueWizardPrompts({ select: [], confirm: [true, false] });
    await configureWeb();
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining("No web search providers are currently available"),
      "Web search",
    );
    expect(written().tools?.web?.search?.enabled).toBe(false);
  });

  it("enables native search without a managed provider", async () => {
    setupBaseWizardState(nativeSearchConfig);
    queueWizardPrompts({ select: ["cached"], confirm: [true, true, false, true] });
    await configureWeb();
    expect(written().tools?.web).toMatchObject({
      search: { enabled: true, openaiCodex: { enabled: true, mode: "cached" } },
      fetch: { enabled: true },
    });
    expect(mocks.setupSearch).not.toHaveBeenCalled();
  });

  it("preserves the native search mode when disabling it", async () => {
    setupBaseWizardState({
      ...nativeSearchConfig,
      tools: { web: { search: { enabled: true, openaiCodex: { enabled: true, mode: "live" } } } },
    });
    queueWizardPrompts({ select: ["firecrawl"], confirm: [true, false, true, false] });
    await configureWeb();
    expect(written().tools?.web?.search).toMatchObject({
      enabled: true,
      openaiCodex: { enabled: false, mode: "live" },
    });
    expect(mocks.setupSearch).toHaveBeenCalledOnce();
  });

  it("preserves concurrent nested plugin writes on conflict (#64188)", async () => {
    const config = copilotConfig({ region: "us-east-1" });
    const updated = copilotConfig({ region: "us-east-1", accessToken: "plugin-wrote-this" });
    queueWizardPrompts({ select: [], confirm: [] });
    const snapshot = (source: OpenClawConfig, hash: string) => ({
      ...EMPTY_CONFIG_SNAPSHOT,
      config: source,
      sourceConfig: source,
      hash,
    });
    mocks.readConfigFileSnapshot
      .mockResolvedValueOnce(snapshot(config, "before"))
      .mockResolvedValueOnce(snapshot(config, "before"))
      .mockResolvedValueOnce(snapshot(updated, "after"));
    mocks.replaceConfigFile
      .mockImplementationOnce(async ({ baseHash }) => {
        expect(baseHash).toBe("before");
        throw new ConfigMutationConflictError("config changed since last load");
      })
      .mockImplementationOnce(async ({ nextConfig, baseHash }) => {
        expect(baseHash).toBe("after");
        await mocks.writeConfigFile(nextConfig);
        return committedConfigFiles.write(nextConfig);
      });
    await runConfigureWizard({ sections: ["workspace"] });
    expect(mocks.replaceConfigFile).toHaveBeenCalledTimes(2);
    expect(mocks.writeConfigFile).toHaveBeenCalledOnce();
    expect(mocks.readConfigFileSnapshot).toHaveBeenCalledTimes(3);
    expect(written().agents?.defaults?.workspace).toContain("/.openclaw/workspace");
    expect(written().plugins).toEqual(updated.plugins);
  });

  it("does not retry after config path ownership changes", async () => {
    queueWizardPrompts({ select: [], confirm: [] });
    mocks.assertConfigPathForWrite.mockImplementation(() => {
      throw new ConfigMutationConflictError("config path changed since last load", {
        retryable: false,
      });
    });
    await expect(runConfigureWizard({ sections: ["workspace"] })).rejects.toThrow(
      "config path changed since last load",
    );
    expect(mocks.replaceConfigFile).not.toHaveBeenCalled();
    expect(mocks.readConfigFileSnapshot).toHaveBeenCalledOnce();
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("uses one selected agent through setup and commits before channel hooks", async () => {
    agentConfig({
      agents: {
        ownership: "explicit",
        defaults: { workspace: "/tmp/global" },
        entries: { alpha: { workspace: "/tmp/alpha" }, beta: {} },
      },
    });
    queueWizardPrompts({ select: ["beta", "configure"], confirm: [], text: "/tmp/new-workspace" });
    const hook = vi.fn(async () => {});
    mocks.setupChannels.mockImplementationOnce(async (config, _runtime, _prompter, options) => {
      options?.onPostWriteHook?.({ channel: "matrix", accountId: "beta", run: hook });
      return config;
    });
    await runConfigureWizard({ sections: ["workspace", "plugins", "skills", "channels"] });
    expect(written().agents).toEqual({
      ownership: "explicit",
      defaults: { workspace: "/tmp/global" },
      entries: { alpha: { workspace: "/tmp/alpha" }, beta: { workspace: "/tmp/new-workspace" } },
    });
    expectWorkspaceSetup("/tmp/new-workspace", "beta");
    expect(mocks.setupChannels).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      expect.any(Object),
      expect.objectContaining({
        workspaceDir: "/tmp/new-workspace",
        deferStatusUntilSelection: true,
        skipStatusNote: true,
      }),
    );
    expect(
      mocks.clackSelect.mock.calls.filter(([params]) =>
        params.options.some(({ value }: { value: unknown }) => value === "beta"),
      ),
    ).toHaveLength(1);
    expect(hook).toHaveBeenCalledOnce();
    expect(mocks.writeConfigFile.mock.invocationCallOrder[0]!).toBeLessThan(
      hook.mock.invocationCallOrder[0]!,
    );
  });

  it("does not persist an unprovisionable workspace", async () => {
    agentConfig({ agents: { entries: { ops: { workspace: "/tmp/ops" } } } });
    mocks.ensureWorkspaceAndSessions.mockRejectedValueOnce(new Error("workspace is unwritable"));
    await expect(
      runConfigureWizard({ sections: ["workspace", "plugins", "skills"] }),
    ).rejects.toThrow("workspace is unwritable");
    expect(mocks.setupPluginConfig).not.toHaveBeenCalled();
    expect(mocks.setupSkills).not.toHaveBeenCalled();
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("removes channel config without selecting an agent", async () => {
    const config: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { alpha: {}, beta: {} } },
    };
    agentConfig(config);
    mocks.clackSelect.mockResolvedValueOnce("remove");
    await runConfigureWizard({ sections: ["channels"] });
    expect(mocks.setupChannels).not.toHaveBeenCalled();
    expect(mocks.clackSelect).toHaveBeenCalledOnce();
    expect(written()).toEqual(config);
  });
  it("rejects non-interactive configure before prompting (#93953)", async () => {
    const runtime = mocks.runtime;
    mocks.isTerminalInteractive.mockReturnValue(false);
    await configureCommandFromSectionsArg(undefined);
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(runtime.error).toHaveBeenCalledOnce();
    const message = runtime.error.mock.calls[0]?.[0];
    expect(message).toContain("requires an interactive terminal (TTY)");
    expect(message).toContain(formatCliCommand("openclaw config set"));
    expect(message).toContain(formatCliCommand("openclaw config validate"));
    expect(mocks.clackIntro).not.toHaveBeenCalled();
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("opens the full wizard for Commander's empty section list", async () => {
    queueWizardPrompts({ select: ["local", "__continue"], confirm: [] });
    await configureCommandFromSectionsArg([]);
    expect(written().gateway?.mode).toBe("local");
    expect(mocks.writeConfigFile).toHaveBeenCalledOnce();
  });

  it("dispatches trimmed section names through the wizard", async () => {
    queueWizardPrompts({ select: ["configure"], confirm: [] });
    await configureCommandFromSectionsArg(["  channels  ", "\tplugins\t"]);
    expect(mocks.setupChannels).toHaveBeenCalledOnce();
    expect(mocks.setupPluginConfig).toHaveBeenCalledOnce();
    expect(mocks.promptGatewayConfig).not.toHaveBeenCalled();
    expect(mocks.writeConfigFile).toHaveBeenCalledOnce();
  });

  it.each([["  ", '""']])(
    "rejects section %j before the terminal guard",
    async (section, diagnostic) => {
      const runtime = mocks.runtime;
      mocks.isTerminalInteractive.mockReturnValue(false);
      await configureCommandFromSectionsArg(["channels", section]);
      expect(runtime.exit).toHaveBeenCalledWith(1);
      expect(runtime.error).toHaveBeenCalledWith(
        expect.stringContaining(`Invalid --section: ${diagnostic}`),
      );
      expect(mocks.clackIntro).not.toHaveBeenCalled();
      expect(mocks.writeConfigFile).not.toHaveBeenCalled();
    },
  );
});
