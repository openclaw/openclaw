import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeProviderModelFixture } from "../agents/test-helpers/provider-model-fixture.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as providerAuthChoices from "../plugins/provider-auth-choices.js";
import type { ProviderAuthMethod, ProviderPlugin } from "../plugins/types.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { resolveUserPath } from "../utils.js";
import * as nonInteractiveApiKeys from "./onboard-non-interactive/api-keys.js";
import {
  type ConfigSnapshotStub,
  registerOnboardResetDiscoveryTests,
} from "./onboard-reset-discovery.test-support.js";
import { setupWizardCommand } from "./onboard.js";
import { createTestRuntime as makeRuntime } from "./test-runtime-config-helpers.js";

type ProviderAuthMethodNonInteractiveValidationContext = Parameters<
  NonNullable<ProviderAuthMethod["validateNonInteractive"]>
>[0];

const mocks = vi.hoisted(() => ({
  runInteractiveSetup: vi.fn(async () => {}),
  runGuidedOnboarding: vi.fn(async () => {}),
  runNonInteractiveSetup: vi.fn(async () => {}),
  hasInteractiveOnboardingTty: vi.fn(() => true),
  resolvePluginProviders: vi.fn((): ProviderPlugin[] => [
    {
      id: "anthropic",
      label: "Anthropic",
      auth: [
        {
          id: "api-key",
          label: "API key",
          kind: "api_key",
          wizard: { choiceId: "apiKey" },
          run: vi.fn(),
          runNonInteractive: vi.fn(),
          validateNonInteractive: vi.fn(
            async (ctx: ProviderAuthMethodNonInteractiveValidationContext) =>
              Boolean(
                await ctx.resolveApiKey({
                  provider: "anthropic",
                  flagValue:
                    typeof ctx.opts.anthropicApiKey === "string"
                      ? ctx.opts.anthropicApiKey
                      : undefined,
                  flagName: "--anthropic-api-key",
                  envVar: "ANTHROPIC_API_KEY",
                }),
              ),
          ),
        },
      ],
    },
  ]),
  readConfigFileSnapshot: vi.fn<() => Promise<ConfigSnapshotStub>>(async () => ({
    exists: false,
    valid: false,
    config: {},
  })),
  handleReset: vi.fn(async () => {}),
  withSetupMigrationTargetLock: vi.fn(
    async (_stateDir: string, run: () => Promise<unknown>) => await run(),
  ),
}));

// mock-isolation: Record dispatch without starting the interactive wizard or its state owners.
vi.mock("./onboard-interactive.js", () => {
  return { runInteractiveSetup: mocks.runInteractiveSetup };
});

// mock-isolation: Record dispatch without starting guided onboarding or provider discovery.
vi.mock("./onboard-guided.js", () => {
  return { runGuidedOnboarding: mocks.runGuidedOnboarding };
});

// mock-isolation: Record dispatch without applying setup configuration or credentials.
vi.mock("./onboard-non-interactive.js", () => {
  return { runNonInteractiveSetup: mocks.runNonInteractiveSetup };
});

vi.mock("./onboard-interactive-runner.js", () => ({
  hasInteractiveOnboardingTty: mocks.hasInteractiveOnboardingTty,
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  readConfigFileSnapshot: mocks.readConfigFileSnapshot,
  resolveGatewayPort: () => 18_789,
}));

vi.mock("../config/io.factory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.factory.js")>()),
  readConfigSnapshotBeforeEngineSelection: async () => ({
    issues: [],
    ...(await mocks.readConfigFileSnapshot()),
  }),
}));

vi.mock("../cli/database-engine-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/database-engine-selection.js")>()),
  prepareCliDatabaseEngine: async () => false,
}));

vi.mock("../plugins/provider-auth-choice.runtime.js", () => ({
  resolvePluginProviders: mocks.resolvePluginProviders,
}));

vi.mock("../wizard/setup.migration-snapshot.js", () => ({
  withSetupMigrationTargetLock: mocks.withSetupMigrationTargetLock,
}));

vi.mock("./onboard-helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./onboard-helpers.js")>()),
  DEFAULT_WORKSPACE: "~/.openclaw/workspace",
  handleReset: mocks.handleReset,
}));

async function runSetup(opts: Parameters<typeof setupWizardCommand>[0]) {
  const runtime = makeRuntime();
  await setupWizardCommand(opts, runtime);
  return runtime;
}

async function expectAuthPreflightError(
  opts: Parameters<typeof setupWizardCommand>[0],
  getMessage: () => string,
): Promise<void> {
  const options = { reset: true, nonInteractive: true, acceptRisk: true, ...opts };
  const runtime = await runSetup(options);
  expect(runtime.error).toHaveBeenCalledWith(getMessage());
  expect(mocks.handleReset).not.toHaveBeenCalled();
  expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
}

describe("setupWizardCommand", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    mocks.hasInteractiveOnboardingTty.mockReturnValue(true);
    mocks.readConfigFileSnapshot.mockResolvedValue({ exists: false, valid: false, config: {} });
  });

  it.each(["Robby!"])("accepts valid first-agent name %s", async (agentName) => {
    const runtime = await runSetup({ nonInteractive: true, acceptRisk: true, agentName });

    expect(mocks.runNonInteractiveSetup).toHaveBeenCalledWith(
      expect.objectContaining({ agentName }),
      runtime,
    );
  });

  it.each(["openclaw"])(
    "rejects invalid or reserved first-agent name %s before setup",
    async (agentName) => {
      const runtime = await runSetup({
        nonInteractive: true,
        acceptRisk: true,
        reset: true,
        agentName,
      });

      expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("Invalid --agent-name"));
      expect(runtime.exit).toHaveBeenCalledWith(1);
      expect(mocks.handleReset).not.toHaveBeenCalled();
      expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
    },
  );

  it("fails fast for invalid secret-input-mode before setup starts", async () => {
    const runtime = await runSetup({
      secretInputMode: "invalid" as never, // pragma: allowlist secret
    });

    expect(runtime.error).toHaveBeenCalledExactlyOnceWith(
      `Invalid --secret-input-mode. Use "plaintext" or "ref", or run ${formatCliCommand("openclaw onboard")} for the interactive setup.`,
    );
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
    expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
  });

  it.each([["classic JSON", { reset: true, classic: true, json: true }]] as const)(
    "rejects headless %s onboarding before reset",
    async (_label, options) => {
      mocks.hasInteractiveOnboardingTty.mockReturnValue(false);

      const runtime = await runSetup(options);

      const message =
        "Onboarding needs an interactive TTY. Use `openclaw onboard --non-interactive --accept-risk ...` for automation.";
      expect(runtime.error).toHaveBeenCalledWith(message);
      expect(vi.mocked(runtime.log).mock.calls).toEqual(
        "json" in options
          ? [
              [
                JSON.stringify(
                  { ok: false, error: { type: "cli_error", message }, phase: "options", message },
                  null,
                  2,
                ),
              ],
            ]
          : [],
      );
      expect(runtime.exit).toHaveBeenCalledWith(1);
      expect(mocks.readConfigFileSnapshot).not.toHaveBeenCalled();
      expect(mocks.handleReset).not.toHaveBeenCalled();
      expect(mocks.runGuidedOnboarding).not.toHaveBeenCalled();
      expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
      expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
    },
  );

  it("keeps non-interactive reset ordering without a TTY", async () => {
    mocks.hasInteractiveOnboardingTty.mockReturnValue(false);

    const runtime = await runSetup({ reset: true, nonInteractive: true, acceptRisk: true });

    expect(mocks.withSetupMigrationTargetLock).toHaveBeenCalledOnce();
    expect(mocks.handleReset).toHaveBeenCalledExactlyOnceWith(
      "config+creds+sessions",
      expect.any(String),
      runtime,
    );
    expect(mocks.runNonInteractiveSetup).toHaveBeenCalledOnce();
    const lockOrder = mocks.withSetupMigrationTargetLock.mock.invocationCallOrder[0];
    const resetOrder = mocks.handleReset.mock.invocationCallOrder[0];
    const setupOrder = mocks.runNonInteractiveSetup.mock.invocationCallOrder[0];
    if (lockOrder === undefined || resetOrder === undefined || setupOrder === undefined) {
      throw new Error("expected lock, reset, and non-interactive setup calls");
    }
    expect(lockOrder).toBeLessThan(resetOrder);
    expect(resetOrder).toBeLessThan(setupOrder);
  });

  it("uses configured default workspace for --reset when --workspace is not provided", async () => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      exists: true,
      valid: true,
      config: {
        agents: {
          defaults: {
            workspace: "/tmp/openclaw-custom-workspace",
          },
        },
      },
    });

    const runtime = await runSetup({ reset: true });

    expect(mocks.handleReset).toHaveBeenCalledWith(
      "config+creds+sessions",
      path.resolve("/tmp/openclaw-custom-workspace"),
      runtime,
    );
  });

  it("uses the parsed workspace for a full reset when the config schema is invalid", async () => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      exists: true,
      valid: false,
      config: {},
      sourceConfig: {
        agents: {
          defaults: {
            workspace: "/tmp/openclaw-invalid-config-workspace",
          },
        },
      },
    });

    const runtime = await runSetup({ reset: true, resetScope: "full" });

    expect(mocks.handleReset).toHaveBeenCalledWith(
      "full",
      path.resolve("/tmp/openclaw-invalid-config-workspace"),
      runtime,
    );
    expect(mocks.handleReset).not.toHaveBeenCalledWith(
      "full",
      path.resolve("~/.openclaw/workspace"),
      runtime,
    );
  });

  it("does not fall back to the default workspace when invalid config names no valid path", async () => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      exists: true,
      valid: false,
      config: {},
      sourceConfig: {
        agents: {
          defaults: {
            workspace: 42,
          },
        },
      } as unknown as OpenClawConfig,
    });

    const runtime = await runSetup({ reset: true, resetScope: "full" });

    expect(runtime.error).toHaveBeenCalledWith(
      "Configured workspace is invalid. Pass --workspace with the workspace to remove, or use a narrower --reset-scope.",
    );
    expect(mocks.handleReset).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, "openclaw reset --scope config"],
    ["work", "openclaw --profile work reset --scope config"],
  ] as const)(
    "keeps the reset target for unreadable config (profile %s)",
    async (profile, command) => {
      vi.stubEnv("OPENCLAW_PROFILE", profile);
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      mocks.readConfigFileSnapshot.mockResolvedValue({
        exists: true,
        valid: false,
        config: {},
        sourceConfig: {},
        readError: { code: "EACCES" },
      });

      const runtime = await runSetup({ reset: true, resetScope: "full" });

      expect(runtime.error).toHaveBeenCalledWith(
        `Cannot determine the source database from an unreadable config. Repair the config before using onboard --reset. For a file-only reset without onboarding, use ${command}.`,
      );
      expect(mocks.handleReset).not.toHaveBeenCalled();
    },
  );

  it("keeps the selected profile in the PostgreSQL reset recovery command", async () => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    mocks.readConfigFileSnapshot.mockResolvedValue({
      exists: true,
      valid: true,
      config: { database: { engine: "postgres" } },
    });

    const runtime = await runSetup({ reset: true });

    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("openclaw --profile work database port --to sqlite"),
    );
    expect(mocks.handleReset).not.toHaveBeenCalled();
  });

  it("uses the default workspace for a full reset when a readable config configures none", async () => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      exists: true,
      valid: false,
      config: {},
      sourceConfig: { gateway: { port: 1 } },
    });

    const runtime = await runSetup({ reset: true, resetScope: "full" });

    expect(mocks.handleReset).toHaveBeenCalledWith(
      "full",
      resolveUserPath("~/.openclaw/workspace"),
      runtime,
    );
  });

  it.each(["invalid", ""])("rejects --reset-scope %j before reset", async (scope) => {
    const runtime = await runSetup({
      reset: true,
      resetScope: scope as never,
    });

    expect(runtime.error).toHaveBeenCalledExactlyOnceWith(
      `Invalid --reset-scope. Use "config", "config+creds+sessions", or "full". Run ${formatCliCommand("openclaw onboard --reset --reset-scope config")} for a config-only reset.`,
    );
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.readConfigFileSnapshot).not.toHaveBeenCalled();
    expect(mocks.handleReset).not.toHaveBeenCalled();
    expect(mocks.runGuidedOnboarding).not.toHaveBeenCalled();
    expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
    expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
  });

  it("rejects --reset-scope without --reset", async () => {
    const runtime = await runSetup({ resetScope: "full" });

    expect(runtime.error).toHaveBeenCalledWith(
      "--reset-scope requires --reset. Re-run with openclaw onboard --reset --reset-scope full.",
    );
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.handleReset).not.toHaveBeenCalled();
    expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
    expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
    expect(mocks.runGuidedOnboarding).not.toHaveBeenCalled();
  });

  it.each([{ mode: "typo", json: true }])(
    "fails fast for invalid non-interactive --mode $mode before reset",
    async ({ mode, json }) => {
      const message = `Invalid --mode "${mode}". Use "local" or "remote", or run ${formatCliCommand("openclaw onboard")} for interactive setup.`;

      const runtime = await runSetup({
        reset: true,
        nonInteractive: true,
        acceptRisk: true,
        mode: mode as never,
        ...(json && { json }),
      });

      expect(runtime.error).toHaveBeenCalledExactlyOnceWith(message);
      if (json) {
        expect(runtime.log).toHaveBeenCalledExactlyOnceWith(
          JSON.stringify(
            { ok: false, error: { type: "cli_error", message }, phase: "options", message },
            null,
            2,
          ),
        );
      } else {
        expect(runtime.log).not.toHaveBeenCalled();
      }
      expect(runtime.exit).toHaveBeenCalledWith(1);
      expect(mocks.handleReset).not.toHaveBeenCalled();
      expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["unsupported flow", { flow: "bogus" as never }, "Invalid --flow"],
    ["empty import provider", { importFrom: "" }, "--import-from is required"],
    ["blank import provider", { importFrom: "   ", json: true }, "--import-from is required"],
    ["empty import source", { importSource: "" }, "--import-source"],
    ["blank import source", { importFrom: "hermes", importSource: "   " }, "--import-source"],
    ["out-of-range Gateway port", { gatewayPort: 70_000 }, "Invalid --gateway-port"],
    ["unsupported Gateway auth", { gatewayAuth: "bogus" as never }, "Invalid --gateway-auth"],
    [
      "malformed Gateway token reference",
      { gatewayTokenRefEnv: "not-an-env-name" },
      "Invalid --gateway-token-ref-env",
    ],
    ...([true] as const).map(
      (json) =>
        [
          `remote mode without a URL${json ? " in JSON output" : ""}`,
          { mode: "remote" as const, json },
          formatCliCommand(
            "openclaw onboard --non-interactive --accept-risk --mode remote --remote-url ws://127.0.0.1:3000",
          ),
        ] as const,
    ),
    [
      "non-WebSocket remote URL",
      { mode: "remote" as const, remoteUrl: "https://example.invalid" },
      "URL must start with ws:// or wss://",
    ],
    [
      "remote URL in local mode",
      { mode: "local" as const, remoteUrl: "wss://gateway.example.invalid" },
      "--remote-url requires --mode remote in non-interactive setup.",
    ],
    [
      "unsupported daemon runtime while daemon install is skipped",
      { daemonRuntime: "bogus" as never, installDaemon: false },
      "Invalid --daemon-runtime",
    ],
    ["unsupported node manager", { nodeManager: "bogus" as never }, "Invalid --node-manager"],
  ] as const)("rejects %s before non-interactive setup without reset", async (_, opts, error) => {
    const runtime = await runSetup({ nonInteractive: true, acceptRisk: true, ...opts });

    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(error));
    if ("json" in opts && opts.json) {
      expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining(error));
    }
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.readConfigFileSnapshot).not.toHaveBeenCalled();
    expect(mocks.handleReset).not.toHaveBeenCalled();
    expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
    expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
    expect(mocks.runGuidedOnboarding).not.toHaveBeenCalled();
  });

  const refError =
    "--gateway-token-ref-env configures local gateway auth. Use --remote-token with --secret-input-mode ref in remote mode.";
  it.each([
    [
      { remoteToken: "fixture-token", remotePassword: "fixture-password" },
      "Use either --remote-token or --remote-password, not both.",
    ],
    [{ remoteToken: " " }, "Invalid --remote-token: value cannot be empty."],
    [{ gatewayTokenRefEnv: "MISSING_GATEWAY_TOKEN_ENV" }, refError],
  ] as const)("rejects invalid remote credentials %j before reset", async (options, message) => {
    const runtime = await runSetup({
      reset: true,
      nonInteractive: true,
      acceptRisk: true,
      mode: "remote",
      remoteUrl: "wss://gateway.example.invalid",
      ...options,
    });

    expect(runtime.error).toHaveBeenCalledWith(message);
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.readConfigFileSnapshot).not.toHaveBeenCalled();
    expect(mocks.handleReset).not.toHaveBeenCalled();
    expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
    expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
  });

  it.each(
    ([["remoteToken", "OPENCLAW_GATEWAY_TOKEN"]] as const).flatMap(([optionName, envName]) =>
      ["", "different-credential"].map((envValue) => ({ optionName, envName, envValue })),
    ),
  )(
    "rejects $optionName with env value $envValue before reading or resetting config",
    async ({ optionName, envName, envValue }) => {
      vi.stubEnv(envName, envValue);
      const runtime = await runSetup({
        reset: true,
        nonInteractive: true,
        acceptRisk: true,
        secretInputMode: "ref",
        [optionName]: "expected-credential",
        ...(optionName.startsWith("remote")
          ? { mode: "remote", remoteUrl: "wss://gateway.example.invalid" }
          : {}),
      });

      expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(envName));
      if (envValue) {
        expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("does not match"));
      }
      expect(runtime.exit).toHaveBeenCalledWith(1);
      expect(mocks.readConfigFileSnapshot).not.toHaveBeenCalled();
      expect(mocks.handleReset).not.toHaveBeenCalled();
      expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      name: "password",
      options: { gatewayAuth: "password" as const },
      message:
        "Missing --gateway-password for password auth. Pass --gateway-password or use --gateway-auth token.",
    },
    {
      name: "custom bind",
      options: { gatewayBind: "custom" as const },
      message: expect.stringContaining("--gateway-bind custom requires gateway.customBindHost"),
    },
  ])(
    "validates dependent $name options before provider preparation and reset",
    async ({ options, message }) => {
      const runtime = await runSetup({
        reset: true,
        nonInteractive: true,
        acceptRisk: true,
        authChoice: "ollama",
        ...options,
      });

      expect(runtime.error).toHaveBeenCalledWith(message);
      expect(mocks.resolvePluginProviders).not.toHaveBeenCalled();
      expect(mocks.handleReset).not.toHaveBeenCalled();
      expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
    },
  );

  it("validates gateway token env refs before reset", async () => {
    const runtime = await runSetup({
      reset: true,
      gatewayTokenRefEnv: "MISSING_GATEWAY_TOKEN_ENV",
    });

    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining('Environment variable "MISSING_GATEWAY_TOKEN_ENV" is missing'),
    );
    expect(mocks.handleReset).not.toHaveBeenCalled();
    expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
  });

  it("rejects conflicting gateway token inputs before reset", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "env-token");
    const runtime = await runSetup({
      reset: true,
      gatewayToken: "plaintext-token",
      gatewayTokenRefEnv: "OPENCLAW_GATEWAY_TOKEN",
    });

    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("Use either --gateway-token or --gateway-token-ref-env"),
    );
    expect(mocks.handleReset).not.toHaveBeenCalled();
    expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
  });

  it.each([
    { authChoice: "", nonInteractive: true },
    { authChoice: "   ", nonInteractive: true },
    { authChoice: "", nonInteractive: true, openaiApiKey: "o" },
    { authChoice: "", nonInteractive: false },
    { authChoice: "", nonInteractive: false, openaiApiKey: "o" },
  ])("rejects blank auth choice before reset %j", async (opts) => {
    const runtime = await runSetup({ reset: true, acceptRisk: true, json: true, ...opts });

    expect(mocks.handleReset).not.toHaveBeenCalled();
    expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining('"phase": "options"'));
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining(`Auth choice "${opts.authChoice}"`),
    );
  });

  it.each([
    {
      name: "validates dependent auth-choice options before reset",
      opts: { authChoice: "token", token: "value" },
      message: 'Auth choice "token" requires --token-provider in non-interactive setup.',
    },
    {
      name: "validates a required setup token before reset",
      opts: { authChoice: "setup-token", tokenProvider: "anthropic" },
      message: 'Auth choice "setup-token" requires --token in non-interactive setup.',
    },
    {
      name: "validates the token provider before reset",
      opts: { authChoice: "token", tokenProvider: "typo", token: "value" },
      message: 'Auth choice "token" was not matched to provider "typo".',
    },
  ] as const)("$name", ({ opts, message }) => expectAuthPreflightError(opts, () => message));

  it.each([
    { agentName: "Robby!", agentId: "robby", scope: "config", reuseProfile: true },
    { agentName: "robby", agentId: "robby", scope: "config+creds+sessions", reuseProfile: false },
  ] as const)(
    "preflights $agentId provider profiles against reset scope $scope",
    async ({ agentName, agentId, scope, reuseProfile }) => {
      const workspaceDir = "/tmp/openclaw-reset-agent-workspace";
      const agentDirSuffix = path.join("agents", agentId, "agent");
      const resolveApiKey = vi
        .spyOn(nonInteractiveApiKeys, "resolveNonInteractiveApiKey")
        .mockImplementation(async (input) =>
          input.allowProfile && input.agentDir?.endsWith(agentDirSuffix)
            ? { key: "fixture-agent-profile-key", source: "profile" }
            : null,
        );

      try {
        await runSetup({
          reset: true,
          resetScope: scope,
          nonInteractive: true,
          acceptRisk: true,
          agentName,
          workspace: workspaceDir,
          authChoice: "apiKey",
          tokenProvider: "anthropic",
        });

        expect(resolveApiKey).toHaveBeenCalledWith(
          expect.objectContaining({
            agentDir: expect.stringContaining(agentDirSuffix),
            workspaceDir,
            allowProfile: reuseProfile,
          }),
        );
        expect(mocks.handleReset).toHaveBeenCalledTimes(reuseProfile ? 1 : 0);
        expect(mocks.runNonInteractiveSetup).toHaveBeenCalledTimes(reuseProfile ? 1 : 0);
      } finally {
        resolveApiKey.mockRestore();
      }
    },
  );

  it.each([false, true])(
    "preflights Ollama before reset and setup (failed preparation: %s)",
    async (failedPreparation) => {
      const preparationError = new Error("Ollama preparation failed");
      const validateNonInteractive = vi.fn(
        async (ctx: ProviderAuthMethodNonInteractiveValidationContext) => {
          if (failedPreparation) {
            throw preparationError;
          }
          expect(ctx.opts.reset).toBe(true);
          return true;
        },
      );
      const runNonInteractive = vi.fn(async () => ({}));
      mocks.resolvePluginProviders.mockReturnValueOnce([
        {
          id: "ollama",
          label: "Ollama",
          auth: [
            {
              id: "local",
              label: "Local provider",
              kind: "custom",
              run: vi.fn(async () => ({ profiles: [] })),
              runNonInteractive,
              validateNonInteractive,
            },
          ],
        },
      ]);

      const runtime = makeRuntime();
      const setup = setupWizardCommand(
        {
          reset: true,
          nonInteractive: true,
          acceptRisk: true,
          authChoice: "ollama",
        },
        runtime,
      );
      if (failedPreparation) {
        await expect(setup).rejects.toBe(preparationError);
      } else {
        await setup;
      }

      expect(runNonInteractive).not.toHaveBeenCalled();
      expect(validateNonInteractive).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          authChoice: "ollama",
          config: {},
          baseConfig: {},
          opts: expect.objectContaining({ reset: true, nonInteractive: true }),
          runtime,
        }),
      );
      if (failedPreparation) {
        expect(mocks.handleReset).not.toHaveBeenCalled();
        expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
        return;
      }
      expect(mocks.handleReset).toHaveBeenCalledOnce();
      expect(mocks.runNonInteractiveSetup).toHaveBeenCalledOnce();
      expect(validateNonInteractive).toHaveBeenCalledBefore(mocks.handleReset);
      expect(mocks.handleReset).toHaveBeenCalledBefore(mocks.runNonInteractiveSetup);
      expect(mocks.runNonInteractiveSetup).toHaveBeenCalledWith(
        expect.objectContaining({ reset: true, authChoice: "ollama" }),
        runtime,
      );
    },
  );

  it("keeps a referenced Gateway token unchanged when provider preparation rejects reset", async () => {
    const { randomUUID } = await import("node:crypto");
    const fs = await import("node:fs/promises");
    const { readSecretStoreValue, writeSecretStoreEntry } =
      await import("../secrets/store/secret-store.js");
    const { closeOpenClawStateDatabaseAsync } = await import("../state/openclaw-state-db-cache.js");
    await withTempDir("onboard-token-preservation-", async (stateDir) => {
      await closeOpenClawStateDatabaseAsync();
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "");
      const configPath = path.join(stateDir, "openclaw.json");
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      const token = randomUUID();
      const entry = { scope: { kind: "team" as const }, name: "OPENCLAW_GATEWAY_TOKEN" };
      const ref = { source: "store" as const, provider: "default", id: entry.name };
      const config: OpenClawConfig = { gateway: { auth: { mode: "token", token: ref } } };
      const original = JSON.stringify(config);
      const rejection = new Error("provider preparation rejected");
      mocks.resolvePluginProviders.mockReturnValueOnce([
        {
          id: "ollama",
          label: "Ollama",
          auth: [
            {
              id: "local",
              label: "Local",
              kind: "custom",
              run: vi.fn(async () => ({ profiles: [] })),
              runNonInteractive: vi.fn(async () => ({})),
              validateNonInteractive: vi.fn(async () => {
                throw rejection;
              }),
            },
          ],
        },
      ]);
      mocks.readConfigFileSnapshot.mockResolvedValue({ exists: true, valid: true, config });
      try {
        await fs.writeFile(configPath, original);
        await writeSecretStoreEntry({ ...entry, value: token, kind: "secret", updatedBy: "test" });
        await expect(
          setupWizardCommand(
            {
              reset: true,
              resetScope: "config",
              nonInteractive: true,
              acceptRisk: true,
              authChoice: "ollama",
              secretInputMode: "ref",
              gatewayToken: randomUUID(),
            },
            makeRuntime(),
          ),
        ).rejects.toBe(rejection);
        const stored = await readSecretStoreValue(entry);
        expect(stored.ok && stored.value === token).toBe(true);
        expect(await fs.readFile(configPath, "utf8")).toBe(original);
        expect(config.gateway?.auth?.token).toEqual(ref);
        expect(mocks.handleReset).not.toHaveBeenCalled();
        expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
      } finally {
        await closeOpenClawStateDatabaseAsync();
      }
    });
  });

  it.each(["remote", "full-overlap"] as const)(
    "does not prepare a provider for %s reset",
    async (scenario) => {
      await withTempDir("onboard-reset-eligibility-", async (stateDir) => {
        vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
        const workspace = path.join(stateDir, "migration");
        mocks.readConfigFileSnapshot.mockResolvedValue({
          exists: true,
          valid: true,
          config: { agents: { defaults: { workspace } } },
        });
        const setup = setupWizardCommand(
          {
            reset: true,
            nonInteractive: true,
            acceptRisk: true,
            authChoice: "ollama",
            ...(scenario === "remote"
              ? {
                  mode: "remote" as const,
                  remoteUrl: "ws://127.0.0.1:18789",
                  resetScope: "config" as const,
                }
              : { resetScope: "full" as const }),
          },
          makeRuntime(),
        );
        if (scenario === "remote") {
          await setup;
          expect(mocks.handleReset).toHaveBeenCalledOnce();
          expect(mocks.runNonInteractiveSetup).toHaveBeenCalledOnce();
        } else {
          await expect(setup).rejects.toThrow(
            "Full reset workspace overlaps the active onboarding lock directory",
          );
          expect(mocks.handleReset).not.toHaveBeenCalled();
          expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
        }
        expect(mocks.resolvePluginProviders).not.toHaveBeenCalled();
      });
    },
  );

  it("validates a provider-specific API key before reset", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    await expectAuthPreflightError(
      { authChoice: "apiKey", tokenProvider: "anthropic", anthropicApiKey: "" },
      () =>
        `Missing --anthropic-api-key (or ANTHROPIC_API_KEY in env). Export ANTHROPIC_API_KEY, pass --anthropic-api-key, or run ${formatCliCommand("openclaw onboard")} for interactive setup.`,
    );
  });

  registerOnboardResetDiscoveryTests({ mocks, expectAuthPreflightError });

  it("rejects no-auth combined with a custom API key before reset", async () => {
    await expectAuthPreflightError(
      {
        customBaseUrl: "https://example.com/v1",
        customModelId: "test-model",
        customApiKey: "conflicting-key",
        customNoAuth: true,
      },
      () =>
        "Custom provider flags conflict: --custom-no-auth cannot be combined with --custom-api-key. Omit one.",
    );
  });

  it("rejects Azure no-auth before reset", async () => {
    await expectAuthPreflightError(
      {
        customBaseUrl: "https://resource.openai.azure.com",
        customModelId: "test-model",
        customNoAuth: true,
      },
      () =>
        'auth: "none" requires the openai-completions adapter. Select that adapter or configure an API key.',
    );
  });

  it.each([false, true])("preflights Responses after reset (no-auth: %s)", async (noAuth) => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      exists: true,
      valid: true,
      config: {
        models: {
          providers: {
            custom: {
              baseUrl: "https://example.com/v1",
              api: "openai-completions",
              auth: "none",
              models: noAuth
                ? [
                    makeProviderModelFixture({
                      provider: "custom",
                      id: "test-model",
                      api: "openai-completions",
                      baseUrl: "https://example.com/v1",
                    }),
                  ]
                : [],
            },
          },
        },
      },
    });

    const runtime = await runSetup({
      reset: true,
      nonInteractive: true,
      acceptRisk: true,
      customProviderId: "custom",
      customBaseUrl: "https://example.com/v1",
      customModelId: "test-model",
      customCompatibility: "openai-responses",
      customApiKey: noAuth ? undefined : "synthetic-replacement-key",
      customNoAuth: noAuth,
    });

    expect(runtime.error.mock.calls).toEqual(
      noAuth
        ? [
            [
              'auth: "none" requires the openai-completions adapter. Select that adapter or configure an API key.',
            ],
          ]
        : [],
    );
    expect(mocks.handleReset).toHaveBeenCalledTimes(noAuth ? 0 : 1);
    expect(mocks.runNonInteractiveSetup).toHaveBeenCalledTimes(noAuth ? 0 : 1);
  });

  it("rejects ambiguous interactive provider flags before reset", async () => {
    await runSetup({ reset: true, nvidiaApiKey: "n", openaiApiKey: "o" });
    expect(mocks.handleReset).not.toHaveBeenCalled();
  });

  it("validates custom credential storage before reset", async () => {
    vi.stubEnv("CUSTOM_API_KEY", "");
    await expectAuthPreflightError(
      {
        customBaseUrl: "https://example.com/v1",
        customModelId: "test-model",
        customApiKey: "test-token",
        secretInputMode: "ref",
      },
      () =>
        [
          "--custom-api-key cannot be used with --secret-input-mode ref unless CUSTOM_API_KEY is set in env.",
          "Set CUSTOM_API_KEY in env and omit --custom-api-key, or use --secret-input-mode plaintext.",
        ].join("\n"),
    );
  });

  it.each([
    { importFrom: "", nonInteractive: true },
    { importFrom: "   ", nonInteractive: false },
    { importSource: "", nonInteractive: true },
    { importSource: "   ", nonInteractive: false },
  ])("rejects blank import options before reset %j", async (opts) => {
    const runtime = await runSetup({ reset: true, acceptRisk: true, json: true, ...opts });

    expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining('"phase": "options"'));
    expect(mocks.readConfigFileSnapshot).not.toHaveBeenCalled();
    expect(mocks.handleReset).not.toHaveBeenCalled();
  });

  it("runs local setup when import flags are omitted", async () => {
    const runtime = await runSetup({ nonInteractive: true, acceptRisk: true });

    expect(runtime.exit).not.toHaveBeenCalled();
    expect(mocks.runNonInteractiveSetup).toHaveBeenCalledOnce();
  });

  it("rejects migration import before reset because provider input is not preplanned", async () => {
    const runtime = await runSetup({
      reset: true,
      nonInteractive: true,
      acceptRisk: true,
      authChoice: "ollama",
      flow: "import",
      importFrom: "hermes",
    });

    expect(runtime.error).toHaveBeenCalledWith(
      "Migration import cannot be combined with --reset because provider input must be planned before any state is removed. Run the import without --reset.",
    );
    expect(mocks.resolvePluginProviders).not.toHaveBeenCalled();
    expect(mocks.handleReset).not.toHaveBeenCalled();
    expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
  });

  it.each([
    ["--agent-name", { agentName: "robby" }],
    ["--team", { team: true }],
    ["--gateway-bind-display", { gatewayBindDisplay: "lan" as const }],
    ["--team --gateway-bind-display", { team: true, gatewayBindDisplay: "lan" as const }],
    ["--skip-ui", { skipUi: true }],
    ["--suppress-gateway-token-output", { suppressGatewayTokenOutput: true }],
    ["a free --auth-choice", { authChoice: "openrouter-free" }],
  ])("keeps %s on guided onboarding", async (_label, opts) => {
    const runtime = await runSetup(opts);

    expect(mocks.runGuidedOnboarding).toHaveBeenCalledWith(opts, runtime, expect.any(Object));
    expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
  });

  it.each([{ classic: true }, { mode: "local" as const }, { skipChannels: true }])(
    "does not start free in classic setup with %j",
    async (opts) => {
      const runtime = await runSetup({ authChoice: "openrouter-free", ...opts });

      expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("uses guided setup"));
      expect(runtime.exit).toHaveBeenCalledWith(1);
      expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
      expect(mocks.runGuidedOnboarding).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["--custom-text-input", { customImageInput: false }],
    ["another --auth-choice", { authChoice: "openrouter-oauth" }],
  ])("keeps the classic interactive wizard for %s", async (_label, opts) => {
    await runSetup(opts);

    expect(mocks.runInteractiveSetup).toHaveBeenCalledOnce();
    expect(mocks.runGuidedOnboarding).not.toHaveBeenCalled();
  });

  it.each([
    {
      opts: { classic: true },
      error:
        "--classic cannot be combined with --non-interactive. Remove --non-interactive to open the classic wizard, or remove --classic for automated setup.",
    },
    {
      opts: { tui: true },
      error:
        "--tui cannot be combined with --non-interactive. Remove --tui for automation, or remove --non-interactive to open the terminal hatch.",
    },
  ])("rejects conflicting $opts and non-interactive modes", async ({ opts, error }) => {
    const runtime = await runSetup({ ...opts, nonInteractive: true, acceptRisk: true });
    expect(runtime.error).toHaveBeenCalledWith(error);
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
    expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
    expect(mocks.runGuidedOnboarding).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "rejects a deprecated choice before non-interactive effects",
      authChoice: "claude-cli",
      hasReplacement: true,
      nonInteractive: true,
      expectedAuthChoice: "demo-provider-api-key",
    },
    {
      name: "warns before interactive dispatch of the replacement",
      authChoice: "claude-cli",
      hasReplacement: true,
      nonInteractive: false,
      expectedAuthChoice: "demo-provider-api-key",
    },
    {
      name: "normalizes oauth without a deprecation warning",
      authChoice: "oauth",
      hasReplacement: true,
      nonInteractive: false,
      expectedAuthChoice: "setup-token",
    },
    {
      name: "keeps the original choice when replacement metadata is missing",
      authChoice: "claude-cli",
      hasReplacement: false,
      nonInteractive: false,
      expectedAuthChoice: "claude-cli",
    },
  ])("$name", async ({ authChoice, hasReplacement, nonInteractive, expectedAuthChoice }) => {
    const warning = 'Auth choice "claude-cli" is deprecated; using Fixture Provider setup instead.';
    const manifest = vi
      .spyOn(providerAuthChoices, "resolveManifestDeprecatedProviderAuthChoice")
      .mockImplementation((choice) =>
        hasReplacement && choice === "claude-cli"
          ? {
              pluginId: "fixture-provider",
              providerId: "fixture-provider",
              methodId: "api-key",
              choiceId: "demo-provider-api-key",
              choiceLabel: "  Fixture Provider  ",
              deprecatedChoiceIds: ["claude-cli"],
            }
          : undefined,
      );

    try {
      const runtime = await runSetup(
        nonInteractive
          ? { authChoice, nonInteractive: true, json: true, reset: true }
          : { authChoice, classic: true },
      );

      expect(mocks.readConfigFileSnapshot).not.toHaveBeenCalled();
      expect(mocks.handleReset).not.toHaveBeenCalled();
      expect(mocks.runGuidedOnboarding).not.toHaveBeenCalled();
      expect(mocks.runNonInteractiveSetup).not.toHaveBeenCalled();
      if (nonInteractive) {
        const message =
          'Auth choice "claude-cli" is deprecated.\nUse "--auth-choice demo-provider-api-key".';
        expect(runtime.error).toHaveBeenCalledExactlyOnceWith(message);
        expect(runtime.log).toHaveBeenCalledExactlyOnceWith(
          JSON.stringify(
            { ok: false, error: { type: "cli_error", message }, phase: "options", message },
            null,
            2,
          ),
        );
        expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
        expect(mocks.withSetupMigrationTargetLock).not.toHaveBeenCalled();
        expect(mocks.runInteractiveSetup).not.toHaveBeenCalled();
        return;
      }

      expect(runtime.error).not.toHaveBeenCalled();
      expect(runtime.exit).not.toHaveBeenCalled();
      expect(mocks.runInteractiveSetup).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ authChoice: expectedAuthChoice, classic: true }),
        runtime,
      );
      const logCalls = vi.mocked(runtime.log).mock.calls;
      expect(logCalls.filter(([message]) => String(message).startsWith('Auth choice "'))).toEqual(
        hasReplacement && authChoice === "claude-cli" ? [[warning]] : [],
      );
      if (hasReplacement && authChoice === "claude-cli") {
        const warningIndex = logCalls.findIndex(([message]) => message === warning);
        const warningOrder = vi.mocked(runtime.log).mock.invocationCallOrder[warningIndex];
        const setupOrder = mocks.runInteractiveSetup.mock.invocationCallOrder[0];
        if (warningOrder === undefined || setupOrder === undefined) {
          throw new Error("Expected legacy warning and interactive dispatch");
        }
        expect(warningOrder).toBeLessThan(setupOrder);
      }
    } finally {
      manifest.mockRestore();
    }
  });
});
