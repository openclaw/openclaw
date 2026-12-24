import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { createWizardPrompter as buildWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { PreparedModelCatalogConfigReplacedError } from "../agents/prepared-model-catalog.errors.js";
import type * as AuthChoiceModelCheck from "../commands/auth-choice.model-check.js";
import { requestOnboardingWelcome } from "../commands/onboard-welcome.js";
import type { OpenClawConfig } from "../config/config.js";
import * as programArgs from "../daemon/program-args.js";
import * as runtimePaths from "../daemon/runtime-paths.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { distroboxTestEnv, setHostUserRuntime } from "../test-utils/container-host-fs.js";
import { withEnvAsync } from "../test-utils/env.js";
import { expectCallCount, expectNoCalls, mockCall } from "../test-utils/mock-call-assertions.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import {
  createFinalizeArgs,
  createLaterPrompter,
  createRuntime,
  sessionGatewayTuiCases,
  sessionGatewayTuiTarget,
  type FinalizeArgs,
  type FinalizeArgsOverrides,
  createGatewayPasswordRefConfig,
} from "./setup.finalize.fixtures.test-support.js";
import { readPin } from "./setup.finalize.runtime-pin.test-support.js";
import {
  createRuntimeProbeResult,
  expectNoteContains,
  expectNoteTitleNotCalled,
  expectNoteNotContains,
} from "./setup.finalize.test-support.js";

type DefaultModelAuthStatus = Awaited<
  ReturnType<typeof AuthChoiceModelCheck.resolveDefaultModelAuthStatus>
>;

const runExec = vi.hoisted(() => vi.fn());
const hasOrphanedGatewayLauncher = vi.hoisted(() => vi.fn(async () => false));
vi.mock("node:fs", async (importOriginal) =>
  (await import("../test-utils/container-host-fs.js")).withHostUserRuntime(
    await importOriginal<typeof import("node:fs")>(),
  ),
);
vi.mock("../daemon/systemd-user-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd-user-transport.js")>()),
  resolveSystemdUserTransport: (await import("../test-utils/container-host-fs.js"))
    .selectTestTransport,
}));
vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/exec.js")>()),
  runExec,
}));

const {
  runTui,
  restoreTerminalState,
  probeGatewayReachable,
  waitForGatewayReachable,
  resolveControlUiHandoffTarget,
  waitForControlUiDocument,
  resolveAdvertisedControlUiLinks,
  resolveLocalControlUiProbeLinks,
  setupWizardShellCompletion,
  loadModelCatalog,
  gatewayServiceInstall,
  gatewayServiceRestart,
  gatewayServiceUninstall,
  gatewayServiceIsLoaded,
  gatewayServiceReadCommand,
  startGatewayService,
  resolveGatewayInstallToken,
  isSystemdUserServiceAvailable,
  resolveSystemdUserServiceAccount,
  readSystemdUserLingerStatus,
  resolveSetupSecretInputString,
  resolveExistingKey,
  hasExistingKey,
  hasKeyInEnv,
  listWebSearchProviders,
  hasAuthProfileForProvider,
  isContainerEnvironment,
  startOnboardingGatewayProcess,
  describeGatewayServiceRestart,
  resetFinalizeMocks,
} = await vi.hoisted(async () => {
  const { createFinalizeMocks } = await import("./setup.finalize.fixtures.test-support.js");
  return createFinalizeMocks();
});

const healthCommand = vi.hoisted(() => vi.fn(async () => {}));
const installGatewayTerminalCli = vi.hoisted(() =>
  vi.fn<typeof import("../daemon/terminal-cli.js").installGatewayTerminalCli>(),
);
// mock-isolation: Wizard fixtures do not publish host launchers or edit host PATH.
vi.mock("../daemon/terminal-cli.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/terminal-cli.js")>()),
  installGatewayTerminalCli,
}));
const resolveDefaultModelAuthStatus = vi.hoisted(() =>
  vi.fn<
    (
      ...args: Parameters<typeof AuthChoiceModelCheck.resolveDefaultModelAuthStatus>
    ) => DefaultModelAuthStatus
  >(),
);
const resolveDefaultModelCatalogFacts = vi.hoisted(() =>
  vi.fn((): ReturnType<typeof AuthChoiceModelCheck.resolveDefaultModelCatalogFacts> => ({})),
);
const buildGatewayInstallPlan = vi.hoisted(() =>
  vi.fn<typeof import("../commands/daemon-install-helpers.js").buildGatewayInstallPlan>(
    async () => ({
      runtime: "node",
      programArguments: [],
      workingDirectory: "/tmp",
      environment: {},
      environmentValueSources: {},
    }),
  ),
);
const inspectWindowsGatewayFirewall = vi.hoisted(() => vi.fn<() => Promise<unknown>>());

vi.mock("../commands/onboard-helpers.js", () => ({
  probeGatewayReachable,
  resolveAdvertisedControlUiLinks,
  resolveLocalControlUiProbeLinks,
  waitForGatewayReachable,
}));

vi.mock("../commands/control-ui-handoff.js", () => ({
  resolveControlUiHandoffTarget,
  waitForControlUiDocument,
}));

vi.mock("../infra/windows-gateway-firewall-diagnostics.js", () => ({
  inspectWindowsGatewayFirewall,
  formatWindowsGatewayFirewallGuidance: (params: { bind?: string }) =>
    params.bind === "lan"
      ? [
          "Windows firewall: if another device cannot connect to the LAN URL, run `openclaw gateway status --deep` from this Windows host.",
        ]
      : [],
}));

vi.mock("../commands/daemon-install-helpers.js", () => ({
  buildGatewayInstallPlan,
  gatewayInstallErrorHint: vi.fn(() => "hint"),
}));

vi.mock("../commands/gateway-install-token.js", () => ({
  resolveGatewayInstallToken,
}));

vi.mock("../commands/health-format.js", () => ({
  formatHealthCheckFailure: vi.fn(() => "health failed"),
}));

vi.mock("../commands/health.js", () => ({
  healthCommandNonExiting: healthCommand,
}));

vi.mock("../flows/search-setup.js", () => ({
  listSearchProviderOptions: () => [],
  resolveSearchProviderOptions: () => [],
  hasExistingKey,
  hasKeyInEnv,
  resolveExistingKey,
}));

vi.mock("../agents/tools/model-config.helpers.js", () => ({
  hasAuthProfileForProvider,
}));

// mock-isolation: Setup summaries use fixture providers, not installed plugins.
vi.mock("../web-search/runtime.js", () => ({
  listWebSearchProviders,
}));

vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  describeGatewayServiceRestart: vi.fn(describeGatewayServiceRestart),
  formatGatewayServiceStartRepairIssues: (issues: Array<{ message: string }>) =>
    issues.map((issue) => issue.message).join("; "),
  startGatewayService,
  resolveGatewayService: vi.fn(() => ({
    label: "Mock Platform Service",
    isLoaded: gatewayServiceIsLoaded,
    readCommand: gatewayServiceReadCommand,
    restart: gatewayServiceRestart,
    uninstall: gatewayServiceUninstall,
    install: gatewayServiceInstall,
  })),
}));

// mock-isolation: Leftover detection reads Windows Task Scheduler.
vi.mock("../daemon/schtasks-layout.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/schtasks-layout.js")>()),
  hasOrphanedGatewayLauncher,
}));

vi.mock("../daemon/systemd.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/systemd.js")>()),
  isSystemdUserServiceAvailable,
  resolveSystemdUserServiceAccount,
  readSystemdUserLingerStatus,
}));

vi.mock("../infra/container-environment.js", () => ({
  isContainerEnvironment,
}));

vi.mock("../commands/onboard-gateway-process.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/onboard-gateway-process.js")>()),
  startOnboardingGatewayProcess,
}));

vi.mock("../../packages/terminal-core/src/restore.js", () => ({
  restoreTerminalState,
}));

// mock-isolation: Onboarding handoff fixtures isolate the interactive terminal graph.
vi.mock("../tui/tui.js", () => ({ runTui }));

// mock-isolation: Finalization controls readiness outcomes without probing live provider accounts.
vi.mock("../commands/auth-choice.model-check.js", () => ({
  resolveDefaultModelCatalogFacts,
  resolveDefaultModelAuthStatus: async (
    ...args: Parameters<typeof AuthChoiceModelCheck.resolveDefaultModelAuthStatus>
  ) => resolveDefaultModelAuthStatus(...args),
  warnIfModelConfigLooksOff: vi.fn(),
}));

vi.mock("../agents/prepared-model-catalog.js", () => ({
  loadProviderScopedThinkingCatalog: vi.fn(async () => []),
  loadPreparedModelCatalogSnapshot: async (...args: unknown[]) => {
    const entries = await loadModelCatalog(...args);
    return { entries, routeVariants: entries };
  },
}));

vi.mock("./setup.secret-input.js", () => ({
  resolveSetupSecretInputString,
}));

vi.mock("./setup.completion.js", () => ({
  setupWizardShellCompletion,
}));

import { ensureGatewayServiceForOnboarding, finalizeSetupWizard } from "./setup.finalize.js";

function createServiceSetupArgs(
  overrides: Partial<Parameters<typeof ensureGatewayServiceForOnboarding>[0]> = {},
): Parameters<typeof ensureGatewayServiceForOnboarding>[0] {
  return {
    flow: "quickstart",
    opts: {},
    nextConfig: {},
    settings: { port: 18789 },
    prompter: createLaterPrompter(),
    runtime: createRuntime(),
    ...overrides,
  };
}

function createSearchConfig(provider = "firecrawl"): OpenClawConfig {
  return { tools: { web: { search: { provider, enabled: true } } } };
}

function finalize(flow: FinalizeArgs["flow"], overrides: FinalizeArgsOverrides = {}) {
  return finalizeSetupWizard(createFinalizeArgs(flow, overrides));
}

describe("finalizeSetupWizard", () => {
  beforeEach(() => {
    readPin.mockReset().mockReturnValue({ revision: "empty", stored: false });
    runExec.mockReset().mockResolvedValue(createRuntimeProbeResult());
    resetFinalizeMocks();
    healthCommand.mockReset().mockResolvedValue(undefined);
    installGatewayTerminalCli.mockReset().mockResolvedValue(undefined);
    buildGatewayInstallPlan.mockClear();
    inspectWindowsGatewayFirewall.mockReset().mockResolvedValue({
      applies: false,
      severity: "info",
      code: "windows_firewall_not_applicable",
      message: "Windows LAN firewall diagnostics do not apply.",
      details: [],
    });
    resolveDefaultModelAuthStatus.mockReset().mockReturnValue({
      provider: "anthropic",
      model: "claude-opus-4-8",
      status: "ready",
    });
    resolveDefaultModelCatalogFacts.mockReset().mockReturnValue({});
  });

  it("resolves gateway password SecretRef for probe but omits auth from TUI hatch", async () => {
    resolveSetupSecretInputString.mockResolvedValueOnce("resolved-gateway-password");
    const prompter = createLaterPrompter();
    const runtime = createRuntime();

    await withEnvAsync({ OPENCLAW_GATEWAY_PASSWORD: "resolved-gateway-password" }, async () => {
      await finalizeSetupWizard(
        createFinalizeArgs("quickstart", {
          settings: { authMode: "password" },
          nextConfig: createGatewayPasswordRefConfig(),
          prompter,
          runtime,
        }),
      );
    });

    const probeParams = mockCall(probeGatewayReachable)[0] as {
      url?: string;
      password?: string;
    };
    expect(probeParams.url).toBe("ws://127.0.0.1:18789");
    expect(probeParams.password).toBe("resolved-gateway-password"); // pragma: allowlist secret
    expect(runTui).toHaveBeenCalledWith({
      local: true,
      deliver: false,
      message: undefined,
      initialMessageTimeoutMs: 300_000,
    });
  });

  it("opens the saved welcome in the classic terminal handoff instead of sending the bootstrap message", async () => {
    vi.spyOn(fs, "access").mockResolvedValueOnce(undefined);
    probeGatewayReachable.mockResolvedValue({ ok: true });
    using rpc = vi
      .spyOn(await import("../gateway/call.js"), "callGatewayCli")
      .mockResolvedValue({ sessionKey: "agent:ada:dashboard:welcome" });
    const prompter = createLaterPrompter();

    await finalizeSetupWizard({
      ...createFinalizeArgs("quickstart", { prompter }),
      requestWelcome: requestOnboardingWelcome,
    });

    expect(rpc).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        method: "openclaw.setup.welcome",
        scopes: ["operator.admin"],
        localPortOverride: 18789,
      }),
    );
    expect(probeGatewayReachable.mock.invocationCallOrder[0]).toBeLessThan(
      rpc.mock.invocationCallOrder[0]!,
    );
    expect(runTui).toHaveBeenCalledWith(
      expect.objectContaining({ session: "agent:ada:dashboard:welcome", message: undefined }),
    );
    expectNoteNotContains(prompter, "Wake up, my friend!");
  });

  it("waits for the served dashboard before announcing its URL", async () => {
    probeGatewayReachable.mockResolvedValue({ ok: true });
    const stop = vi.fn();
    const prompter = buildWizardPrompter({
      progress: vi.fn(() => ({ update: vi.fn(), stop })),
    });
    let resolveDocument: ((value: { ready: true }) => void) | undefined;
    waitForControlUiDocument.mockImplementation(async ({ onPending }) => {
      onPending?.();
      return await new Promise<{ ready: true }>((resolve) => {
        resolveDocument = resolve;
      });
    });

    const finalizing = finalizeSetupWizard(createFinalizeArgs("quickstart", { prompter }));
    await vi.waitFor(() => expect(waitForControlUiDocument).toHaveBeenCalledOnce());
    expectNoteTitleNotCalled(prompter, "Control UI");
    expect(prompter.outro).not.toHaveBeenCalled();
    expect(prompter.progress).toHaveBeenCalledWith("Preparing the Control UI…");

    resolveDocument?.({ ready: true });
    await finalizing;

    expect(stop).toHaveBeenCalledOnce();
    expectNoteContains(prompter, "Web UI: http://127.0.0.1:18789", "Control UI");
    expect(prompter.outro).toHaveBeenCalledWith(
      "Onboarding complete. Use the dashboard link above to control OpenClaw.",
    );
    expect(runTui).toHaveBeenCalledOnce();
    expect(vi.mocked(prompter.outro).mock.invocationCallOrder[0]).toBeLessThan(
      runTui.mock.invocationCallOrder[0]!,
    );
  });

  it("keeps the reachable Gateway and TUI when dashboard preparation fails", async () => {
    probeGatewayReachable.mockResolvedValue({ ok: true });
    waitForControlUiDocument.mockResolvedValue({
      ready: false,
      reason: "Control UI build failed: missing startup.js",
    });
    const prompter = createLaterPrompter();
    const args = createFinalizeArgs("quickstart", { prompter });
    const gatewayToken = ["classic", "token"].join("-");

    await finalizeSetupWizard({
      ...args,
      settings: { ...args.settings, gatewayToken },
    });

    expect(args.runtime.error).toHaveBeenCalledWith("Control UI build failed: missing startup.js");
    expectNoteContains(prompter, "Gateway: reachable", "Control UI");
    expectNoteNotContains(prompter, "Web UI:");
    expectNoteNotContains(prompter, gatewayToken);
    expect(prompter.outro).toHaveBeenCalledWith(
      "OpenClaw is ready. When you're ready: openclaw dashboard",
    );
    expect(runTui).toHaveBeenCalledWith(
      expect.objectContaining({
        config: args.nextConfig,
        boundGateway: {
          url: "ws://127.0.0.1:18789",
          token: gatewayToken,
        },
      }),
    );
    const tuiOptions = runTui.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(tuiOptions).not.toHaveProperty("url");
    expect(tuiOptions).not.toHaveProperty("token");
    expect(tuiOptions).toMatchObject({ initialMessageTimeoutMs: 300_000 });
    expect(tuiOptions).not.toHaveProperty("timeoutMs");
  });

  it("does not wait for dashboard assets when the UI is disabled", async () => {
    probeGatewayReachable.mockResolvedValue({ ok: true });
    const prompter = createLaterPrompter();

    await finalize("quickstart", {
      nextConfig: { gateway: { controlUi: { enabled: false } } },
      settings: { gatewayToken: "offline-token" },
      prompter,
    });

    expectNoCalls(resolveControlUiHandoffTarget, waitForControlUiDocument);
    expectNoteNotContains(prompter, "Web UI:");
    expect(prompter.outro).toHaveBeenCalledWith("OpenClaw is ready.");
  });

  it("probes the canonical loopback dashboard for custom TLS Gateway paths", async () => {
    probeGatewayReachable.mockResolvedValue({ ok: true });
    const tlsConfig = { enabled: true, caPath: "/gateway/clients.pem" };
    resolveControlUiHandoffTarget.mockResolvedValueOnce({
      documentUrl: "https://127.0.0.1:19876/dashboard/",
      tlsConfig,
    });
    const nextConfig: OpenClawConfig = {
      gateway: {
        port: 18789,
        bind: "loopback",
        tls: tlsConfig,
      },
    };
    await finalize("quickstart", {
      baseConfig: { gateway: { controlUi: { basePath: "/dashboard" } } },
      nextConfig,
      settings: {
        port: 19876,
        bind: "custom",
        customBindHost: "10.0.0.5",
      },
    });

    expect(resolveControlUiHandoffTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          gateway: expect.objectContaining({
            port: 19876,
            bind: "custom",
            customBindHost: "10.0.0.5",
            controlUi: { basePath: "/dashboard" },
            tls: tlsConfig,
          }),
        }),
        env: expect.objectContaining({ OPENCLAW_GATEWAY_PORT: "19876" }),
      }),
    );
    expect(waitForControlUiDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://127.0.0.1:19876/dashboard/",
        tlsConfig,
      }),
    );
  });

  it("advertises LAN Control UI links but uses loopback for probes and terminal chat", async () => {
    probeGatewayReachable.mockResolvedValue({ ok: true });
    resolveAdvertisedControlUiLinks.mockResolvedValueOnce({
      httpUrl: "http://10.211.55.3:18789/",
      wsUrl: "ws://10.211.55.3:18789",
    });
    resolveLocalControlUiProbeLinks.mockReturnValue({
      httpUrl: "http://127.0.0.1:18789/",
      wsUrl: "ws://127.0.0.1:18789",
    });
    const prompter = createLaterPrompter();
    await finalize("advanced", {
      opts: { skipHealth: false, skipUi: false },
      nextConfig: { gateway: { bind: "lan" } },
      settings: { bind: "lan", gatewayToken: "test-token" },
      prompter,
    });

    expect(resolveAdvertisedControlUiLinks).toHaveBeenCalledWith(
      expect.objectContaining({ bind: "lan", port: 18789 }),
    );
    expect(probeGatewayReachable).toHaveBeenCalledWith(
      expect.objectContaining({ url: "ws://127.0.0.1:18789" }),
    );
    expect(runTui).toHaveBeenCalledWith(expect.objectContaining(sessionGatewayTuiTarget));
    expectNoteContains(prompter, "http://10.211.55.3:18789/", "Control UI");
    expectNoteContains(prompter, "ws://10.211.55.3:18789", "Control UI");
    expect(inspectWindowsGatewayFirewall).not.toHaveBeenCalled();
    expectNoteContains(
      prompter,
      "Windows firewall: if another device cannot connect to the LAN URL",
      "Control UI",
    );
  });

  it("finishes without a hatch message when the prepared catalog owner was replaced", async () => {
    vi.spyOn(fs, "access").mockResolvedValueOnce(undefined);
    loadModelCatalog.mockRejectedValueOnce(
      new PreparedModelCatalogConfigReplacedError("/tmp/replaced-agent"),
    );
    const prompter = createLaterPrompter();

    await expect(
      finalizeSetupWizard(createFinalizeArgs("quickstart", { prompter })),
    ).resolves.toEqual({ launchedTui: true });

    expect(runTui).toHaveBeenCalledWith(
      expect.objectContaining({
        message: undefined,
      }),
    );
    expectNoCalls(resolveDefaultModelCatalogFacts, resolveDefaultModelAuthStatus);
  });

  it("propagates unrelated prepared catalog failures", async () => {
    const error = new Error("catalog read failed");
    loadModelCatalog.mockRejectedValueOnce(error);

    await expect(finalizeSetupWizard(createFinalizeArgs("quickstart"))).rejects.toBe(error);

    expect(runTui).not.toHaveBeenCalled();
  });

  it("passes physical catalog routes into the bootstrap auth decision", async () => {
    vi.spyOn(fs, "access").mockResolvedValueOnce(undefined);
    const catalog = [
      {
        id: "gpt-5.4-nano",
        name: "GPT 5.4 Nano",
        provider: "openai",
      },
    ];
    const observedRoutes = [
      {
        api: "openai-chatgpt-responses" as const,
        baseUrl: "https://chatgpt.com/backend-api/codex",
      },
      { api: "openai-responses" as const, baseUrl: "https://api.openai.com/v1" },
    ];
    loadModelCatalog.mockResolvedValueOnce(catalog);
    resolveDefaultModelCatalogFacts.mockReturnValueOnce({ observedRoutes });
    const prompter = buildWizardPrompter();
    const nextConfig = {
      agents: {
        defaults: { model: "openai/gpt-5.4-nano" },
        entries: { main: { agentDir: "/tmp/custom-agent" } },
      },
    } satisfies OpenClawConfig;

    await finalizeSetupWizard(createFinalizeArgs("quickstart", { prompter, nextConfig }));

    expect(loadModelCatalog).toHaveBeenCalledWith({ config: nextConfig, readOnly: true });
    expect(resolveDefaultModelCatalogFacts).toHaveBeenCalledWith(nextConfig, catalog, {
      routeVariants: catalog,
    });
    expect(resolveDefaultModelAuthStatus).toHaveBeenCalledWith(nextConfig, {
      agentDir: "/tmp/custom-agent",
      observedRoutes,
    });
    expect(runTui).toHaveBeenCalledWith({
      local: true,
      deliver: false,
      message: "Wake up, my friend!",
      initialMessageTimeoutMs: 300_000,
    });
  });

  it("skips the doomed hatch seed message and warns when model auth is missing", async () => {
    vi.spyOn(fs, "access").mockResolvedValueOnce(undefined);
    resolveDefaultModelAuthStatus.mockReturnValueOnce({
      provider: "openai",
      model: "gpt-5.5",
      status: "missing",
    });
    const prompter = buildWizardPrompter();

    await finalize("quickstart", {
      prompter,
      nextConfig: {
        agents: {
          entries: { main: { agentDir: "/tmp/custom-agent" } },
        },
      },
    });

    expect(runTui).toHaveBeenCalledWith(expect.objectContaining({ message: undefined }));
    expect(resolveDefaultModelAuthStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        agents: {
          entries: { main: { agentDir: "/tmp/custom-agent" } },
        },
      }),
      { agentDir: "/tmp/custom-agent" },
    );
    expectNoteContains(
      prompter,
      'No credentials are configured for provider "openai"',
      "Model auth missing",
    );
  });

  it("hatches without a seed and omits setup advice for an incompatible model route", async () => {
    vi.spyOn(fs, "access").mockResolvedValueOnce(undefined);
    resolveDefaultModelAuthStatus.mockReturnValueOnce({
      provider: "openai",
      model: "gpt-5.6",
      status: "incompatible",
      message: "gpt-5.6 requires OpenAI Platform API-key authentication.",
    });
    const prompter = buildWizardPrompter();

    await finalizeSetupWizard(createFinalizeArgs("quickstart", { prompter }));

    expect(runTui).toHaveBeenCalledWith(expect.objectContaining({ message: undefined }));
    expectNoteTitleNotCalled(prompter, "Model auth missing");
    expectNoteNotContains(prompter, "No credentials are configured");
    expectNoteNotContains(prompter, "openclaw configure --section model");
  });

  it("does not resend the bootstrap hatch message on setup reruns", async () => {
    vi.spyOn(fs, "access").mockResolvedValueOnce(undefined);
    const prompter = buildWizardPrompter();

    await finalizeSetupWizard(
      createFinalizeArgs("quickstart", { hadExistingConfig: true, prompter }),
    );

    expect(runTui).toHaveBeenCalledWith({
      local: true,
      deliver: false,
      message: undefined,
      initialMessageTimeoutMs: 300_000,
    });
  });

  it("restores terminal state after failed TUI hatch", async () => {
    runTui.mockRejectedValueOnce(new Error("TUI exited with code 1"));
    const prompter = createLaterPrompter();

    await expect(
      finalizeSetupWizard(
        createFinalizeArgs("advanced", {
          opts: { skipUi: false },
          settings: { gatewayToken: "test-token" },
          prompter,
        }),
      ),
    ).rejects.toThrow("TUI exited with code 1");

    expect(restoreTerminalState).toHaveBeenCalledWith("pre-setup tui", {
      resumeStdinIfPaused: false,
    });
    expect(restoreTerminalState).toHaveBeenCalledWith("post-setup tui", {
      resumeStdinIfPaused: false,
    });
  });

  it("does not persist resolved SecretRef token in daemon install plan", async () => {
    const prompter = createLaterPrompter();
    const runtime = createRuntime();
    buildGatewayInstallPlan.mockResolvedValueOnce({
      runtime: "node",
      programArguments: [],
      workingDirectory: "/tmp",
      environment: {
        DISCORD_BOT_TOKEN: "discord-test-token",
      },
      environmentValueSources: {
        DISCORD_BOT_TOKEN: "file",
      },
    });

    await finalize("advanced", {
      opts: { installDaemon: true },
      settings: { gatewayToken: "session-token" },
      nextConfig: {
        gateway: {
          auth: {
            mode: "token",
            token: {
              source: "env",
              provider: "default",
              id: "OPENCLAW_GATEWAY_TOKEN",
            },
          },
        },
      },
      prompter,
      runtime,
    });

    expectCallCount(1, resolveGatewayInstallToken, buildGatewayInstallPlan);
    expect(buildGatewayInstallPlan.mock.calls[0]?.[0]).not.toHaveProperty("token");
    expect(gatewayServiceInstall).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentValueSources: {
          DISCORD_BOT_TOKEN: "file",
        },
      }),
    );
  });

  it("reports Bun for a Bun-only QuickStart install", async () => {
    const { buildGatewayInstallPlan: realPlan } = await vi.importActual<
      typeof import("../commands/daemon-install-helpers.js")
    >("../commands/daemon-install-helpers.js");
    const bunVersion = Object.getOwnPropertyDescriptor(process.versions, "bun");
    Object.defineProperty(process.versions, "bun", { configurable: true, value: "1.4.4" });
    const discoverNode = vi
      .spyOn(runtimePaths, "resolvePreferredNodePath")
      .mockResolvedValue(undefined);
    const probeBun = vi.spyOn(runtimePaths, "resolveBunRuntimeInfo").mockResolvedValue({
      status: "supported",
      version: "1.4.4",
      sqliteVersion: "3.53.4",
      sqliteProbe: { available: true, version: "3.53.4", text: true, blob: true, json: true },
      nodeSharedSqlite: false,
    });
    const resolveArguments = vi
      .spyOn(programArgs, "resolveGatewayProgramArguments")
      .mockResolvedValue({ programArguments: [process.execPath, "/app/openclaw.mjs", "gateway"] });
    buildGatewayInstallPlan.mockImplementationOnce(realPlan);
    const prompter = buildWizardPrompter();
    try {
      const result = await ensureGatewayServiceForOnboarding(
        createServiceSetupArgs({ flow: "quickstart", opts: { installDaemon: true }, prompter }),
      );
      expect(result.gateway).toEqual({ status: "ready", action: "installed" });
      expect(resolveArguments).toHaveBeenCalledWith(
        expect.objectContaining({ runtime: "bun", runtimePath: process.execPath }),
      );
      expectNoteContains(prompter, "QuickStart uses Bun", "Gateway service runtime");
      expectNoteNotContains(prompter, "QuickStart uses Node");
      expect(gatewayServiceInstall).toHaveBeenCalledOnce();
    } finally {
      discoverNode.mockRestore();
      probeBun.mockRestore();
      resolveArguments.mockRestore();
      if (bunVersion) {
        Object.defineProperty(process.versions, "bun", bunVersion);
      } else {
        delete process.versions.bun;
      }
    }
  });

  it("waits for gateway install warnings before installing the service", async () => {
    const warningAcknowledged = createDeferred();
    installGatewayTerminalCli.mockImplementationOnce(async ({ warn }) => {
      warn("Terminal command warning");
    });
    const prompter = buildWizardPrompter({
      select: vi.fn(async () => "later") as never,
      confirm: vi.fn(async () => false),
      note: vi.fn(async (message: string) => {
        if (message === "Gateway install warning") {
          await warningAcknowledged.promise;
        }
      }),
    });
    buildGatewayInstallPlan.mockImplementationOnce(async (params) => {
      params?.warn?.("Gateway install warning", "Gateway service");
      return {
        runtime: "node",
        programArguments: [],
        workingDirectory: "/tmp",
        environment: {},
        environmentValueSources: {},
      };
    });

    const finalizePromise = finalizeSetupWizard(
      createFinalizeArgs("advanced", { opts: { installDaemon: true }, prompter }),
    );
    await vi.waitFor(() => {
      expect(prompter.note).toHaveBeenCalledWith("Gateway install warning", "Gateway service");
    });
    expect(gatewayServiceInstall).not.toHaveBeenCalled();

    warningAcknowledged.resolve();
    await finalizePromise;

    expect(gatewayServiceInstall).toHaveBeenCalledTimes(1);
    expect(prompter.note).toHaveBeenCalledWith("Terminal command warning", "Terminal command");
  });

  it("shows gateway install warnings when planning fails", async () => {
    const prompter = createLaterPrompter();
    buildGatewayInstallPlan.mockImplementationOnce(async (params) => {
      params?.warn?.("Gateway install warning", "Gateway service");
      throw new Error("plan failed");
    });

    await finalizeSetupWizard(
      createFinalizeArgs("advanced", { opts: { installDaemon: true }, prompter }),
    );

    expect(prompter.note).toHaveBeenCalledWith("Gateway install warning", "Gateway service");
    expectNoteContains(prompter, "plan failed", "Gateway");
    expect(gatewayServiceInstall).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "detects the surviving gateway after failed reinstall (skipHealth=%s)",
    async (skipHealth) => {
      gatewayServiceIsLoaded.mockResolvedValue(true);
      buildGatewayInstallPlan.mockRejectedValueOnce(new Error("replacement plan failed"));
      probeGatewayReachable.mockResolvedValue({ ok: true });
      const prompter = buildWizardPrompter({
        select: vi.fn().mockResolvedValueOnce("reinstall"),
      });

      const result = await finalizeSetupWizard(
        createFinalizeArgs("quickstart", {
          opts: { installDaemon: true, skipHealth, skipUi: false },
          prompter,
        }),
      );

      expect(result).toEqual({ launchedTui: false, requestedServiceFailed: true });
      expectNoCalls(resolveControlUiHandoffTarget, waitForControlUiDocument);
      expectNoCalls(gatewayServiceUninstall, gatewayServiceInstall, waitForGatewayReachable);
      expect(probeGatewayReachable).toHaveBeenCalledOnce();
      expect(healthCommand).toHaveBeenCalledTimes(skipHealth ? 0 : 1);
      expect(runTui).not.toHaveBeenCalled();
      expectNoteContains(prompter, "replacement plan failed", "Gateway");
      expectNoteNotContains(prompter, "Gateway: not detected");
      expect(prompter.outro).toHaveBeenCalledWith(expect.stringContaining("setup failed"));
    },
  );

  it.each(["install", "restart"] as const)(
    "reports gateway %s failure with recovery guidance instead of success",
    async (action) => {
      gatewayServiceIsLoaded.mockResolvedValue(action === "restart");
      const error = `service ${action} exploded`;
      (action === "restart" ? gatewayServiceRestart : gatewayServiceInstall).mockRejectedValueOnce(
        new Error(error),
      );
      const progressStop = vi.fn();
      const prompter = buildWizardPrompter(
        {
          progress: () => ({ update: vi.fn(), stop: progressStop }),
        },
        { defaultSelect: "restart" },
      );
      const runtime = createRuntime();
      const result = await finalize("advanced", {
        opts: { installDaemon: true, skipHealth: false, skipUi: false },
        prompter,
        runtime,
      });

      expect(result).toEqual({ launchedTui: false, requestedServiceFailed: true });
      expect(runTui).not.toHaveBeenCalled();
      expect(progressStop).not.toHaveBeenCalledWith("Gateway service restarted.");
      expect(progressStop).not.toHaveBeenCalledWith("Gateway service installed.");
      expect(waitForGatewayReachable).not.toHaveBeenCalled();
      expect(probeGatewayReachable).toHaveBeenCalledOnce();
      expect(runtime.error).toHaveBeenCalledWith("health failed");
      expectNoteContains(prompter, error, "Gateway");
      expectNoteContains(prompter, "Gateway: not detected (offline)", "Control UI");
      expect(prompter.outro).toHaveBeenCalledWith(
        expect.stringContaining("managed Mock Platform Service setup failed"),
      );
      expectNoteContains(prompter, "openclaw gateway status --deep", "Gateway");
      expectNoteContains(prompter, "openclaw gateway install --force", "Gateway");
      expectNoteNotContains(prompter, "openclaw gateway run");
      expectNoteNotContains(prompter, "openclaw gateway restart");
    },
  );

  it("keeps local chat when the default QuickStart service install fails", async () => {
    gatewayServiceInstall.mockRejectedValueOnce(new Error("service install exploded"));
    const prompter = createLaterPrompter();

    const result = await finalize("quickstart", { opts: { installDaemon: undefined }, prompter });

    expect(result).toEqual({ launchedTui: true });
    expect(runTui).toHaveBeenCalledOnce();
    expectNoteContains(prompter, "service install exploded", "Gateway");
  });

  it("skips Gateway checks when service startup, health and UI are skipped", async () => {
    const prompter = createLaterPrompter();
    const requestWelcome = vi.fn<typeof requestOnboardingWelcome>();

    const result = await finalize("quickstart", {
      opts: { installDaemon: false, skipHealth: true, skipUi: true },
      prompter,
      requestWelcome,
    });

    expect(result).toEqual({ launchedTui: false });
    expectNoCalls(
      probeGatewayReachable,
      waitForGatewayReachable,
      healthCommand,
      startOnboardingGatewayProcess,
      requestWelcome,
      runTui,
    );
    expectNoteNotContains(prompter, "Gateway: not detected");
    expectNoteNotContains(prompter, "Gateway: reachable");
    expect(prompter.outro).not.toHaveBeenCalled();
  });

  it("waits for the installed Gateway without a health check or a second probe", async () => {
    const prompter = createLaterPrompter();
    await finalize("quickstart", { opts: { installDaemon: true, skipHealth: true }, prompter });

    expect(runTui).toHaveBeenCalledWith(
      expect.objectContaining({ boundGateway: { url: "ws://127.0.0.1:18789" } }),
    );
    expect(healthCommand).not.toHaveBeenCalled();
    expect(probeGatewayReachable).not.toHaveBeenCalled();
  });

  it("bounds skipped-health startup on Windows and recovers without probing again", async () => {
    await withMockedPlatform("win32", async () => {
      waitForGatewayReachable.mockResolvedValueOnce({ ok: false, detail: "offline" });
      const prompter = createLaterPrompter();
      await finalize("advanced", { opts: { installDaemon: true, skipHealth: true }, prompter });

      expect(waitForGatewayReachable).toHaveBeenCalledWith(
        expect.objectContaining({ deadlineMs: 45_000 }),
      );
      expect(probeGatewayReachable).not.toHaveBeenCalled();
      expect(prompter.outro).toHaveBeenCalledWith(expect.stringContaining("gateway status --deep"));
    });
  });

  it.each([true, false])(
    "cancels the installed Gateway wait before recovery or handoff (skipHealth=%s)",
    async (skipHealth) => {
      const scope = new AsyncWorkScope();
      const cancelled = new Error("setup cancelled");
      waitForGatewayReachable.mockImplementationOnce(async ({ signal }) => {
        scope.beginClose(cancelled);
        signal?.throwIfAborted();
        return { ok: false };
      });
      await expect(
        scope.run(() => finalize("quickstart", { opts: { installDaemon: true, skipHealth } })),
      ).rejects.toBe(cancelled);
      expect(probeGatewayReachable).not.toHaveBeenCalled();
      expect(runTui).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "does not hand off to a local TUI after a cancelled one-shot probe (skipHealth=%s)",
    async (skipHealth) => {
      const scope = new AsyncWorkScope();
      const cancelled = new Error("setup cancelled");
      probeGatewayReachable.mockImplementationOnce(async () => {
        scope.beginClose(cancelled);
        return { ok: false, detail: "aborted" };
      });
      await expect(
        scope.run(() => finalize("quickstart", { opts: { installDaemon: false, skipHealth } })),
      ).rejects.toBe(cancelled);
      expect(probeGatewayReachable).toHaveBeenCalledOnce();
      expect(runTui).not.toHaveBeenCalled();
    },
  );

  it("keeps managed readiness timeout recovery on the canonical service path", async () => {
    const detail = "gateway readiness timed out";
    waitForGatewayReachable.mockResolvedValue({ ok: false, detail });
    probeGatewayReachable.mockResolvedValue({ ok: false, detail });
    const prompter = createLaterPrompter();
    await finalize("advanced", {
      opts: { installDaemon: true, skipHealth: false },
      prompter,
    });

    expectNoteContains(prompter, "managed Mock Platform Service", "Gateway");
    expectNoteContains(prompter, "openclaw gateway status --deep", "Gateway");
    expectNoteContains(prompter, "openclaw gateway restart", "Gateway");
    expectNoteNotContains(prompter, "openclaw gateway run");
    expectNoteNotContains(prompter, "openclaw onboard --install-daemon");
    expectNoteNotContains(prompter, "openclaw gateway install --force");
  });

  it("preserves external supervision through unreachable container recovery", async () => {
    await withMockedPlatform("linux", async () => {
      await withEnvAsync({ OPENCLAW_SUPERVISOR_MODE: "external" }, async () => {
        isSystemdUserServiceAvailable.mockResolvedValue(false);
        isContainerEnvironment.mockReturnValue(true);
        waitForGatewayReachable.mockResolvedValue({
          ok: false,
          detail: "external gateway is offline",
        });
        probeGatewayReachable.mockResolvedValue({
          ok: false,
          detail: "external gateway is offline",
        });
        const prompter = createLaterPrompter();
        await finalizeSetupWizard(
          createFinalizeArgs("advanced", {
            opts: { skipHealth: false, skipUi: false },
            prompter,
          }),
        );

        expectNoCalls(
          isSystemdUserServiceAvailable,
          isContainerEnvironment,
          startOnboardingGatewayProcess,
        );
        expectNoteContains(prompter, "Use that supervisor to start the gateway.", "Gateway");
        expectNoteNotContains(prompter, "openclaw gateway run");
        expectNoteNotContains(prompter, "openclaw onboard --install-daemon");
        expect(prompter.outro).toHaveBeenCalledWith(
          "Gateway not detected yet. OpenClaw gateway lifecycle is managed by an external " +
            "supervisor (OPENCLAW_SUPERVISOR_MODE=external). Use that supervisor to start the " +
            "gateway.",
        );
      });
    });
  });

  it.each([
    [false, true, true],
    [undefined, false, false],
    [false, false, false],
  ] as const)(
    "offers the service retry only when it can install on Linux (installDaemon=%s, systemd=%s)",
    async (installDaemon, systemd, retry) => {
      await withMockedPlatform("linux", async () => {
        isSystemdUserServiceAvailable.mockResolvedValueOnce(systemd);
        const prompter = createLaterPrompter();
        await finalize("quickstart", {
          opts: { installDaemon, skipHealth: false, skipUi: true },
          prompter,
        });

        expect(gatewayServiceInstall).not.toHaveBeenCalled();
        expectNoteContains(prompter, "Start now: openclaw gateway run", "Gateway");
        if (retry) {
          expectNoteContains(
            prompter,
            "Or rerun with: openclaw onboard --install-daemon",
            "Gateway",
          );
        } else {
          expectNoteNotContains(prompter, "openclaw onboard --install-daemon");
        }
        expectNoteNotContains(prompter, "a fresh install without a wrapper is refused");
      });
    },
  );

  describe("inside a distrobox that shares the host's user manager", () => {
    beforeEach(() => {
      setHostUserRuntime("shared");
      for (const [key, value] of Object.entries(distroboxTestEnv)) {
        vi.stubEnv(key, value);
      }
    });
    afterEach(() => {
      setHostUserRuntime("absent");
    });

    it.each([
      [undefined, true],
      [true, true],
      [false, true],
      [false, false],
      [undefined, false],
    ] as const)(
      "points recovery at the foreground gateway (installDaemon=%s, systemd=%s)",
      async (installDaemon, systemd) => {
        await withMockedPlatform("linux", async () => {
          isSystemdUserServiceAvailable.mockResolvedValueOnce(systemd);
          const prompter = createLaterPrompter();
          await finalize("quickstart", {
            opts: { installDaemon, skipHealth: false, skipUi: !systemd },
            prompter,
          });

          expect(gatewayServiceInstall).not.toHaveBeenCalled();
          if (installDaemon === false || !systemd) {
            expectNoteNotContains(prompter, "Gateway install blocked");
            expectNoCalls(
              readSystemdUserLingerStatus,
              gatewayServiceIsLoaded,
              gatewayServiceReadCommand,
              gatewayServiceRestart,
              startGatewayService,
            );
          } else {
            expectNoteContains(prompter, "Gateway install blocked", "Gateway service");
          }
          expectNoteContains(prompter, "Start now: openclaw gateway run", "Gateway");
          expectNoteNotContains(prompter, "openclaw gateway install --force");
          if (installDaemon === false && systemd) {
            expectNoteContains(
              prompter,
              "Or rerun with: openclaw onboard --install-daemon\n" +
                "In a distrobox or Toolbx container that shares the host's systemd user manager, " +
                "a fresh install without a wrapper is refused. " +
                "See https://docs.openclaw.ai/cli/gateway/service#inside-distrobox-or-toolbx",
              "Gateway",
            );
          } else {
            expectNoteNotContains(prompter, "openclaw onboard --install-daemon");
            expectNoteNotContains(prompter, "a fresh install without a wrapper is refused");
          }
          const outro = String(vi.mocked(prompter.outro).mock.calls.at(-1)?.[0]);
          expect(outro).toContain("Start now: openclaw gateway run");
          expect(outro).not.toMatch(/install --force|--install-daemon/);
        });
      },
    );
  });

  it("installs a missing gateway service when onboarding resumes before installation", async () => {
    startGatewayService.mockResolvedValueOnce({
      outcome: "missing-install",
      state: {
        installed: false,
        loaded: false,
        running: false,
        env: process.env,
        command: null,
      },
    });

    const result = await ensureGatewayServiceForOnboarding(
      createServiceSetupArgs({ loadedAction: "resume" }),
    );

    expect(result.gateway).toEqual({ status: "ready", action: "installed" });
    expect(startGatewayService).toHaveBeenCalledOnce();
    expect(buildGatewayInstallPlan).toHaveBeenCalledOnce();
    expect(gatewayServiceInstall).toHaveBeenCalledOnce();
    expect(gatewayServiceRestart).not.toHaveBeenCalled();
  });

  it.each(["resume", "restart"] as const)(
    "reinstalls a leftover Windows service instead of starting it (%s)",
    async (loadedAction) => {
      hasOrphanedGatewayLauncher.mockResolvedValueOnce(true);
      gatewayServiceIsLoaded.mockResolvedValue(true);

      const result = await withMockedPlatform("win32", () =>
        ensureGatewayServiceForOnboarding(createServiceSetupArgs({ loadedAction })),
      );

      expect(result.gateway).toEqual({ status: "ready", action: "installed" });
      expect(gatewayServiceInstall).toHaveBeenCalledOnce();
      expectNoCalls(startGatewayService, gatewayServiceRestart);
    },
  );

  it("resumes the Windows service normally when the leftover check fails", async () => {
    hasOrphanedGatewayLauncher.mockRejectedValueOnce(new Error("Startup entry unreadable"));
    startGatewayService.mockResolvedValueOnce({
      outcome: "started",
      state: { installed: true, loaded: true, running: true, env: process.env, command: null },
    });

    const result = await withMockedPlatform("win32", () =>
      ensureGatewayServiceForOnboarding(createServiceSetupArgs({ loadedAction: "resume" })),
    );

    expect(result.gateway).toEqual({ status: "ready", action: "started" });
    expectNoCalls(gatewayServiceRestart, gatewayServiceInstall);
  });

  it("reuses a running gateway while resuming without restarting it", async () => {
    startGatewayService.mockResolvedValueOnce({
      outcome: "already-running",
      state: {
        installed: true,
        loaded: true,
        running: true,
        env: process.env,
        command: { programArguments: ["openclaw", "gateway"] },
      },
      issues: [],
    });

    const result = await ensureGatewayServiceForOnboarding(
      createServiceSetupArgs({ loadedAction: "resume" }),
    );

    expect(result.gateway).toEqual({ status: "ready", action: "reused" });
    expectNoCalls(gatewayServiceRestart, gatewayServiceInstall);
    expect(startGatewayService).toHaveBeenCalledOnce();
  });

  it("starts an installed but stopped gateway while resuming", async () => {
    const stopped = {
      installed: true,
      loaded: true,
      running: false,
      env: process.env,
      command: { programArguments: ["openclaw", "gateway"] },
    };
    startGatewayService.mockResolvedValueOnce({
      outcome: "started",
      state: { ...stopped, running: true },
    });

    const result = await ensureGatewayServiceForOnboarding(
      createServiceSetupArgs({ loadedAction: "resume" }),
    );

    expect(result.gateway).toEqual({ status: "ready", action: "started" });
    expectNoCalls(gatewayServiceRestart, gatewayServiceInstall);
  });

  it("reports service definition repair failures without restarting on resume", async () => {
    const prompter = createLaterPrompter();
    startGatewayService.mockResolvedValueOnce({
      outcome: "repair-required",
      state: { installed: true, loaded: true, running: false },
      issues: [
        { message: "service is configured for another port" },
        { message: "service command points at a missing path" },
      ],
    });

    const result = await ensureGatewayServiceForOnboarding(
      createServiceSetupArgs({ prompter, loadedAction: "resume" }),
    );

    expect(result.gateway).toEqual({
      status: "failed",
      error: "service is configured for another port; service command points at a missing path",
    });
    expect(
      vi
        .mocked(prompter.note)
        .mock.calls.some(([message]) => message.includes("service is configured for another port")),
    ).toBe(false);
    expectNoCalls(gatewayServiceRestart, gatewayServiceInstall);
  });

  it("never prints the reusable Gateway token during classic onboarding", async () => {
    const prompter = createLaterPrompter();
    const runtimeLog = vi.fn();
    const runtimeError = vi.fn();
    const runtime = { log: runtimeLog, error: runtimeError, exit: vi.fn() };
    probeGatewayReachable.mockResolvedValue({ ok: true });

    await finalize("advanced", {
      opts: { skipUi: false },
      settings: { gatewayToken: "session-token" },
      prompter,
      runtime,
    });

    const terminalOutput = [prompter.note, prompter.outro]
      .flatMap((writer) => vi.mocked(writer).mock.calls.flat())
      .join("\n");
    const runtimeOutput = [runtimeLog, runtimeError]
      .flatMap((writer) => writer.mock.calls.flat())
      .join("\n");
    expect(terminalOutput).toContain("http://127.0.0.1:18789");
    expect(terminalOutput).toContain("openclaw dashboard --no-open");
    for (const output of [terminalOutput, runtimeOutput]) {
      expect(output).not.toContain("session-token");
      expect(output).not.toContain("#token=");
    }
  });

  it("stops after a scheduled restart instead of reinstalling the service", async () => {
    const progressUpdate = vi.fn();
    const progressStop = vi.fn();
    gatewayServiceIsLoaded.mockResolvedValue(true);
    gatewayServiceRestart.mockResolvedValueOnce({ outcome: "scheduled" });
    const prompter = buildWizardPrompter({
      select: vi.fn(
        async ({ options }: { options: Array<{ value: unknown }> }) =>
          options.find(({ value }) => value === "restart")?.value ?? "later",
      ) as never,
      confirm: vi.fn(async () => false),
      progress: vi.fn(() => ({ update: progressUpdate, stop: progressStop })),
    });

    await finalizeSetupWizard(
      createFinalizeArgs("advanced", { opts: { installDaemon: true }, prompter }),
    );

    expect(gatewayServiceRestart).toHaveBeenCalledTimes(1);
    expectNoCalls(gatewayServiceInstall, gatewayServiceUninstall);
    expect(progressUpdate).toHaveBeenCalledWith("Restarting Gateway service...");
    expect(progressStop).toHaveBeenCalledWith("Gateway service restart scheduled.");
  });

  it("preserves the installed service when reinstall authentication fails", async () => {
    let installed = true;
    gatewayServiceIsLoaded.mockImplementation(async () => installed);
    gatewayServiceUninstall.mockImplementationOnce(async () => {
      installed = false;
    });
    resolveGatewayInstallToken.mockImplementationOnce(async () => ({
      warnings: [],
      unavailableReason: "replacement auth unavailable",
    }));
    const prompter = buildWizardPrompter(undefined, { defaultSelect: "reinstall" });

    const result = await ensureGatewayServiceForOnboarding(
      createFinalizeArgs("quickstart", { opts: { installDaemon: true }, prompter }),
    );

    expect(result.gateway.status).toBe("failed");
    expect(installed).toBe(true);
    expect(gatewayServiceInstall).not.toHaveBeenCalled();
  });

  it.each([undefined, "node"] as const)(
    "passes installed pin intent to the reinstall owner (explicit=%s)",
    async (daemonRuntime) => {
      const pin = { runtime: "bun", path: "/opt/pinned/bun" } as const;
      const expected = { revision: "pin-version", stored: true, pin };
      readPin.mockReturnValue(expected);
      let installed = true;
      gatewayServiceIsLoaded.mockImplementation(async () => installed);
      gatewayServiceUninstall.mockImplementationOnce(async () => {
        installed = false;
      });
      gatewayServiceInstall.mockImplementationOnce(async () => {
        expect(installed).toBe(true);
      });
      const managedDefinition = {
        programArguments: [
          "/usr/bin/node",
          "--max-old-space-size=24576",
          "--require=/tmp/service-preload.js",
          "/usr/local/bin/openclaw",
          "gateway",
        ],
        environment: { NODE_OPTIONS: "--max-heap-size=32768", UNRELATED: "not-persisted" },
      };
      const existingCommand = {
        programArguments: ["/operator/drop-in-wrapper", "gateway"],
        environment: { NODE_OPTIONS: "--max-old-space-size=1024" },
        managedDefinition,
        managedOverrides: { environment: { keys: ["NODE_OPTIONS"] } },
      };
      gatewayServiceReadCommand.mockResolvedValue(existingCommand);
      const prompter = buildWizardPrompter(undefined, { defaultSelect: "reinstall" });

      const result = await ensureGatewayServiceForOnboarding(
        createFinalizeArgs("quickstart", {
          opts: { installDaemon: true, daemonRuntime },
          prompter,
        }),
      );

      expect(result.gateway).toEqual({ status: "ready", action: "installed" });
      expect(buildGatewayInstallPlan).toHaveBeenCalledWith(
        expect.objectContaining({
          existingCommand,
        }),
      );
      expect(buildGatewayInstallPlan.mock.calls[0]?.[0]).not.toHaveProperty("existingEnvironment");
      expect(gatewayServiceInstall).toHaveBeenCalledOnce();
      expect(gatewayServiceInstall).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimePinUpdate: { expected, pin: daemonRuntime ? undefined : pin },
        }),
      );
      expect(buildGatewayInstallPlan).toHaveBeenCalledWith(
        expect.objectContaining({
          runtime: daemonRuntime ?? "bun",
          pinnedRuntimePath: daemonRuntime ? undefined : pin.path,
        }),
      );
      expect(gatewayServiceUninstall).not.toHaveBeenCalled();
    },
  );

  it.each([
    { flow: "advanced", choice: "node" },
    { flow: "quickstart", choice: "bun" },
  ] as const)(
    "reinstalls recorded Bun through $flow with choice=$choice",
    async ({ flow, choice }) => {
      const recordedPath = "/opt/recorded/bin/bun";
      runExec.mockResolvedValue(createRuntimeProbeResult("1.4.4"));
      gatewayServiceIsLoaded.mockResolvedValue(true);
      gatewayServiceReadCommand.mockResolvedValue({
        programArguments: [recordedPath, "/app/openclaw.mjs", "gateway"],
      });
      const prompter = buildWizardPrompter();
      const selectRuntime = vi
        .mocked(prompter.select)
        .mockResolvedValueOnce("reinstall")
        .mockResolvedValueOnce(choice);

      const result = await ensureGatewayServiceForOnboarding(
        createServiceSetupArgs({
          flow,
          opts: { installDaemon: true },
          prompter,
        }),
      );

      expect(result.gateway).toEqual({ status: "ready", action: "installed" });
      if (flow === "advanced") {
        expect(selectRuntime).toHaveBeenCalledWith(
          expect.objectContaining({ initialValue: "bun" }),
        );
      }
      expect(selectRuntime).toHaveBeenCalledTimes(flow === "advanced" ? 2 : 1);
      expect(mockCall(buildGatewayInstallPlan)[0]).toMatchObject({
        runtime: choice,
        runtimePath: choice === "bun" ? recordedPath : undefined,
        pinnedRuntimePath: undefined,
      });
    },
  );

  it.each(["skip", "restart"])("does not turn %s into an implicit reinstall", async (action) => {
    gatewayServiceIsLoaded.mockResolvedValueOnce(true).mockResolvedValue(false);
    const prompter = buildWizardPrompter(undefined, { defaultSelect: action });

    const result = await ensureGatewayServiceForOnboarding(
      createFinalizeArgs("quickstart", { opts: { installDaemon: true }, prompter }),
    );

    expect(result.gateway).toEqual({
      status: "ready",
      action: action === "restart" ? "restarted" : "reused",
    });
    expect(readPin).not.toHaveBeenCalled();
    expectNoCalls(gatewayServiceInstall, gatewayServiceUninstall);
    expect(gatewayServiceRestart).toHaveBeenCalledTimes(action === "restart" ? 1 : 0);
  });

  it("reports selected providers blocked by plugin policy as unavailable", async () => {
    const prompter = createLaterPrompter();

    await finalize("advanced", {
      nextConfig: createSearchConfig(),
      prompter,
    });

    expectNoteContains(
      prompter,
      "selected but unavailable under the current plugin policy",
      "Web search",
    );
    expectNoCalls(resolveExistingKey, hasExistingKey);
  });

  it("uses the setup token for health checks to avoid local env token drift", async () => {
    probeGatewayReachable.mockResolvedValue({ ok: true });
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "env-token");

    await finalize("quickstart", {
      opts: { skipHealth: false, skipUi: true },
      settings: { gatewayToken: "session-token" },
      nextConfig: {
        gateway: {
          auth: {
            mode: "token",
            token: "config-token",
          },
        },
      },
    });

    expect(mockCall(healthCommand)[0]).toMatchObject({
      json: false,
      timeoutMs: 10_000,
      token: "session-token",
      config: { gateway: { auth: { mode: "token", token: "session-token" } } },
    });
    expect(mockCall(healthCommand)[1]).toBeTypeOf("object");
  });

  it("ends with a health-failure outro when the health check exits after a reachable probe", async () => {
    probeGatewayReachable.mockResolvedValue({ ok: true });
    const { ExitError } = await vi.importActual<typeof import("../runtime.js")>("../runtime.js");
    healthCommand.mockRejectedValueOnce(new ExitError(1));
    const prompter = createLaterPrompter();

    await finalize("quickstart", {
      opts: { skipHealth: false, skipUi: true },
      settings: { gatewayToken: "session-token" },
      prompter,
    });

    expect(prompter.outro).toHaveBeenCalledWith(expect.stringContaining("health check failed"));
  });

  it.each(sessionGatewayTuiCases)(
    "joins the temporary Gateway around TUI %s (skipHealth=%s, ready=%s)",
    async (outcome, skipHealth, gatewayReady) => {
      await withMockedPlatform("linux", async () => {
        isSystemdUserServiceAvailable.mockResolvedValue(false);
        isContainerEnvironment.mockReturnValue(true);
        const probeStarted = createDeferred();
        const reachable = createDeferred<{ ok: boolean }>();
        waitForGatewayReachable.mockImplementationOnce(() => {
          probeStarted.resolve();
          return reachable.promise;
        });
        const closeStarted = createDeferred();
        const allowClose = createDeferred();
        const sessionGateway = {
          wait: new Promise<void>(() => {}),
          close: vi.fn(async () => {
            closeStarted.resolve();
            await allowClose.promise;
          }),
        };
        const tuiFailure = new Error("TUI failed");
        if (outcome === "reject") {
          runTui.mockRejectedValueOnce(tuiFailure);
        }
        startOnboardingGatewayProcess.mockResolvedValueOnce(sessionGateway);
        const prompter = createLaterPrompter();

        const finalizing = finalizeSetupWizard(
          createFinalizeArgs("quickstart", {
            opts: { installDaemon: undefined, skipHealth },
            settings: { gatewayToken: "test-token" },
            prompter,
          }),
        );
        await awaitGateBeforeSettlement(
          probeStarted.promise,
          closeStarted.promise,
          "wizard launched the TUI before waiting for its temporary Gateway",
        );
        expect(runTui).not.toHaveBeenCalled();
        reachable.resolve({ ok: gatewayReady });

        let finalized = false;
        const markFinalized = () => {
          finalized = true;
        };
        const settled = finalizing.then(markFinalized, markFinalized);
        try {
          await awaitGateBeforeSettlement(
            closeStarted.promise,
            finalizing,
            "wizard returned before closing its temporary Gateway",
          );
          expect(finalized).toBe(false);
          if (!gatewayReady) {
            expect(runTui).not.toHaveBeenCalled();
          }
        } finally {
          allowClose.resolve();
          await settled;
        }
        if (outcome === "reject") {
          await expect(finalizing).rejects.toBe(tuiFailure);
        } else {
          await expect(finalizing).resolves.toEqual({ launchedTui: true });
        }

        expect(startOnboardingGatewayProcess).toHaveBeenCalledOnce();
        expect(runTui).toHaveBeenCalledWith(
          expect.objectContaining({
            ...(gatewayReady ? sessionGatewayTuiTarget : { local: true }),
            deliver: false,
            message: undefined,
            initialMessageTimeoutMs: 300_000,
          }),
        );
        expect(runTui.mock.calls.at(-1)?.[0]).not.toHaveProperty("timeoutMs");

        expect(sessionGateway.close).toHaveBeenCalledOnce();
        expectNoteContains(
          prompter,
          "Systemd user services are not available inside this container.",
          "Container runtime",
        );
        expectNoteTitleNotCalled(prompter, "Systemd");
        expect(gatewayServiceInstall).not.toHaveBeenCalled();
      });
    },
  );

  it.each(["probe", "child"])(
    "closes a session gateway on %s failure before TUI launch",
    async (source) => {
      await withMockedPlatform("linux", async () => {
        isSystemdUserServiceAvailable.mockResolvedValue(false);
        isContainerEnvironment.mockReturnValue(true);
        const failure = new Error(`${source} failed`);
        const child = createDeferred();
        void child.promise.catch(() => {});
        waitForGatewayReachable.mockImplementationOnce(() => {
          if (source === "probe") {
            return Promise.reject(failure);
          }
          child.reject(failure);
          return new Promise(() => {});
        });
        const sessionGateway = { wait: child.promise, close: vi.fn(async () => {}) };
        startOnboardingGatewayProcess.mockResolvedValueOnce(sessionGateway);
        const prompter = createLaterPrompter();

        await expect(
          finalizeSetupWizard(
            createFinalizeArgs("quickstart", {
              opts: { installDaemon: undefined, skipHealth: false },
              prompter,
            }),
          ),
        ).rejects.toBe(failure);

        expect(runTui).not.toHaveBeenCalled();
        expect(sessionGateway.close).toHaveBeenCalledOnce();
      });
    },
  );

  it("uses the resolved setup password for health checks", async () => {
    probeGatewayReachable.mockResolvedValue({ ok: true });
    vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", "env-password");
    resolveSetupSecretInputString.mockResolvedValueOnce("session-password");
    const prompter = createLaterPrompter();

    await finalize("quickstart", {
      opts: { skipHealth: false, skipUi: true },
      settings: { authMode: "password" },
      nextConfig: createGatewayPasswordRefConfig(),
      prompter,
    });

    expect(mockCall(probeGatewayReachable)[0]).toMatchObject({
      url: "ws://127.0.0.1:18789",
      token: undefined,
      password: "session-password",
    });
    expect(mockCall(healthCommand)[0]).toMatchObject({
      json: false,
      timeoutMs: 10_000,
      token: undefined,
      password: "session-password",
      config: { gateway: { auth: { mode: "password" } } },
    });
    expect(mockCall(healthCommand)[1]).toBeTypeOf("object");
  });

  it("shows actionable gateway guidance instead of a hard error in no-daemon onboarding", async () => {
    await withMockedPlatform("linux", async () => {
      waitForGatewayReachable.mockResolvedValue({
        ok: false,
        detail: "gateway closed (1006 abnormal closure (no close frame)): no close reason",
      });
      probeGatewayReachable.mockResolvedValue({
        ok: false,
        detail: "gateway closed (1006 abnormal closure (no close frame)): no close reason",
      });
      const prompter = createLaterPrompter();
      const runtime = createRuntime();

      await finalizeSetupWizard(
        createFinalizeArgs("quickstart", {
          opts: { skipHealth: false },
          settings: { gatewayToken: "test-token" },
          prompter,
          runtime,
        }),
      );

      expect(runtime.error).not.toHaveBeenCalledWith("health failed");
      expectNoteContains(prompter, "Setup was run without Gateway service install", "Gateway");
      expectNoteTitleNotCalled(prompter, "Dashboard ready");
      expect(prompter.outro).toHaveBeenCalledWith(
        "Gateway not detected yet. Start now: openclaw gateway run",
      );
      expectNoCalls(
        readSystemdUserLingerStatus,
        gatewayServiceIsLoaded,
        gatewayServiceInstall,
        gatewayServiceRestart,
        startGatewayService,
      );
      expect(prompter.confirm).not.toHaveBeenCalled();
      expect(prompter.select).not.toHaveBeenCalled();
    });
  });
});
