import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import {
  applyLocalSetupWorkspaceConfig,
  applySkipBootstrapConfig,
} from "../commands/onboard-config.js";
import { createTestConfigFileStore } from "../commands/test-runtime-config-helpers.js";
import type { ConfigWriteOptions } from "../config/io.js";
import { resolvePersistCandidateForWrite } from "../config/io.write-prepare.js";
import type { OpenClawConfigWithLegacyRoster } from "../config/legacy.roster.js";
import { ConfigMutationConflictError } from "../config/mutation-conflict.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { toErrorObject } from "../infra/errors.js";
import { createCanonicalAgentConfigFixture } from "../test-utils/config-roster.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runWizardWithPromptNavigation } from "./navigation-prompter.js";
import { WizardCancelledError, WizardNavigationError, type WizardPrompter } from "./prompts.js";
import { agentConfig, authCandidate as candidate } from "./setup.credentials.test-support.js";
import { runSetupModelAuthStep } from "./setup.model-auth.js";
import {
  requestTelemetryConsent,
  requireRiskAcknowledgement,
  resolveQuickstartGatewayDefaults as gatewayDefaults,
  writeWizardConfigFile,
} from "./setup.shared.js";

type ResolveManifestProviderAuthChoice =
  typeof import("../plugins/provider-auth-choices.js").resolveManifestProviderAuthChoice;
type ResolvePluginSetupProvider =
  typeof import("../plugins/setup-registry.js").resolvePluginSetupProviderCore;

const applyAuthChoice = vi.hoisted(() => vi.fn());
const warnIfModelConfigLooksOff = vi.hoisted(() => vi.fn());
const resolveDefaultModelAuthStatus = vi.hoisted(() =>
  vi.fn(async (): Promise<{ status: string; provider?: string; model?: string }> => ({
    status: "unconfigured",
  })),
);
const resolvePreferredProviderForAuthChoice = vi.hoisted(() => vi.fn());
const promptDefaultModel = vi.hoisted(() => vi.fn());
const promptAuthChoiceGrouped = vi.hoisted(() => vi.fn());
const promptCustomApiConfig = vi.hoisted(() => vi.fn());
const ensureAuthProfileStore = vi.hoisted(() => vi.fn(() => ({ profiles: {} })));
const detectAvailableSetupProviderIds = vi.hoisted(() => vi.fn());
const ensureAuthProfileStoreWithoutExternalProfilesAsync = vi.hoisted(() =>
  vi.fn(async (): Promise<AuthProfileStore> => ({ version: 1, profiles: {} })),
);
const prepareOAuthRefreshConfigured = vi.hoisted(() =>
  vi.fn(async () => new Map<string, boolean>()),
);
const resolveManifestProviderAuthChoice = vi.hoisted(() =>
  vi.fn<ResolveManifestProviderAuthChoice>(() => ({
    pluginId: "anthropic",
    providerId: "anthropic",
    methodId: "anthropic-cli",
    choiceId: "anthropic-cli",
    choiceLabel: "Anthropic CLI",
  })),
);
const resolvePluginSetupProviderCore = vi.hoisted(() =>
  vi.fn<ResolvePluginSetupProvider>(() => undefined),
);

vi.mock("../commands/auth-choice.apply.js", () => ({
  applyAuthChoice,
  prepareAuthChoice: applyAuthChoice,
}));
vi.mock("../commands/auth-choice.model-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/auth-choice.model-check.js")>()),
  resolveDefaultModelAuthStatus,
  warnIfModelConfigLooksOff,
}));
vi.mock("../plugins/provider-auth-choice-preference.js", () => ({
  resolvePreferredProviderForAuthChoice,
}));
vi.mock("../flows/model-picker.js", () => ({ promptDefaultModel }));
vi.mock("../commands/onboard-custom.js", () => ({ promptCustomApiConfig }));
vi.mock("../commands/auth-choice-prompt.js", () => ({
  isKeepCurrentAuthChoice: (value: unknown) => value === "__keep-current",
  promptAuthChoiceGrouped,
}));
vi.mock("../agents/auth-profiles.runtime.js", () => ({ ensureAuthProfileStore }));
vi.mock("../plugins/provider-setup-availability.js", () => ({ detectAvailableSetupProviderIds }));
vi.mock("../agents/auth-profiles/store-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/store-runtime.js")>()),
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
}));
vi.mock("../agents/auth-profiles/oauth-provider-operations.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../agents/auth-profiles/oauth-provider-operations.js")
  >()),
  prepareOAuthRefreshConfigured,
}));
vi.mock("../plugins/provider-auth-choices.js", () => ({ resolveManifestProviderAuthChoice }));
vi.mock("../plugins/setup-registry.js", () => ({ resolvePluginSetupProviderCore }));

function runStep(params: Partial<Parameters<typeof runSetupModelAuthStep>[0]> = {}) {
  return runSetupModelAuthStep({
    config: {},
    opts: {},
    prompter: createWizardPrompter({ disableBackNavigation: vi.fn() }),
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    ...params,
  });
}

function expectCall(mock: unknown, fields: object) {
  expect(mock).toHaveBeenCalledWith(expect.objectContaining(fields));
}

describe("runSetupModelAuthStep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    promptDefaultModel.mockResolvedValue({});
    warnIfModelConfigLooksOff.mockResolvedValue(undefined);
    detectAvailableSetupProviderIds.mockResolvedValue(new Set(["ollama"]));
  });

  it("keeps the migrated setup owner and pending credentials through config copies", async () => {
    const raw: OpenClawConfigWithLegacyRoster = agentConfig();
    raw.agents!.entries = { alpha: {}, ...raw.agents!.entries };
    raw.agents!.entries!.ops!.default = true;
    let config = createCanonicalAgentConfigFixture(raw).config;
    const prompter = createWizardPrompter();
    config = await requireRiskAcknowledgement({ config, opts: { acceptRisk: true }, prompter });
    vi.mocked(prompter.select).mockResolvedValueOnce(false);
    config = await requestTelemetryConsent({ config, opts: {}, prompter });
    config = applySkipBootstrapConfig(applyLocalSetupWorkspaceConfig(config, "/tmp/requested"));
    const prepared = candidate({ ...config }, [
      {
        profileId: "anthropic:default",
        credential: { type: "api_key", provider: "anthropic", key: "test-anthropic-key" },
      },
    ]);
    promptAuthChoiceGrouped.mockResolvedValueOnce("anthropic-cli");
    applyAuthChoice.mockResolvedValueOnce(prepared);
    resolvePluginSetupProviderCore.mockReturnValueOnce({
      id: "anthropic",
      label: "Anthropic",
      auth: [
        {
          id: "anthropic-cli",
          label: "CLI",
          kind: "custom",
          wizard: { modelSelection: { allowKeepCurrent: false } },
          run: vi.fn(async () => ({ profiles: [] })),
        },
      ],
    });
    const result = await runStep({ config, prompter });
    const target = { agentId: "ops", agentDir: "/tmp/ops-agent" };
    expect(ensureAuthProfileStore).not.toHaveBeenCalled();
    expectCall(applyAuthChoice, { ...target, preserveExistingDefaultModel: true });
    expectCall(promptDefaultModel, {
      ...target,
      workspaceDir: "/tmp/ops-workspace",
      allowKeep: false,
    });
    expect(warnIfModelConfigLooksOff).toHaveBeenCalledWith(expect.anything(), prompter, {
      ...target,
      pendingAuthProfiles: prepared.authProfiles,
    });
    expect(result.authProfiles).toEqual(prepared.authProfiles);
    expect(result.persistAuthProfiles).toBe(prepared.persistAuthProfiles);
    expect(prepared.persistAuthProfiles).not.toHaveBeenCalled();
  });

  it("re-prompts after failed and utility-only setup, keeping pending-agent credentials scoped", async () => {
    const workspaceDir = "/tmp/robby-workspace";
    const config: OpenClawConfig = { agents: { defaults: { workspace: workspaceDir } } };
    const profile = (provider: string) => ({
      profileId: `${provider}:default`,
      credential: { type: "api_key" as const, provider, key: `test-${provider}-key` },
    });
    const utilityProfile = profile("levanto"),
      agentProfile = profile("anthropic");
    const utility = {
      ...candidate(config, [utilityProfile]),
      utilityModelOverride: "levanto/sage",
    };
    const agent = candidate(config, [agentProfile]);
    const prompter = createWizardPrompter();
    const error = new Error("Claude CLI is not authenticated on this host.");
    promptAuthChoiceGrouped
      .mockResolvedValueOnce("anthropic-cli")
      .mockResolvedValueOnce("levanto-api-key")
      .mockResolvedValueOnce("anthropic-cli");
    applyAuthChoice
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(utility)
      .mockImplementationOnce(async (args) => ({ ...agent, config: args.config }));
    promptDefaultModel.mockResolvedValueOnce({ model: "anthropic/claude-test" });
    const pendingAgent = { name: "Robby!", workspaceDir };
    const result = await runStep({ config, prompter, pendingAgent });
    const target = {
      agentId: "robby",
      agentDir: expect.stringMatching(/[/\\]agents[/\\]robby[/\\]agent$/),
    };
    expect(ensureAuthProfileStore).not.toHaveBeenCalled();
    expect(applyAuthChoice).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...target, workspaceDir }),
    );
    expectCall(promptDefaultModel, { ...target, workspaceDir });
    expect(warnIfModelConfigLooksOff).toHaveBeenCalledWith(
      expect.anything(),
      prompter,
      expect.objectContaining(target),
    );
    expect(promptAuthChoiceGrouped).toHaveBeenCalledTimes(3);
    expect(prompter.note).toHaveBeenCalledWith(
      expect.stringContaining(error.message),
      "Provider setup failed",
    );
    expect(result.config.agents?.defaults).toMatchObject({
      utilityModel: "levanto/sage",
      model: { primary: "anthropic/claude-test" },
    });
    expect(result.authProfiles).toEqual([utilityProfile, agentProfile]);
    await result.persistAuthProfiles();
    expect(utility.persistAuthProfiles).toHaveBeenCalledOnce();
    expect(agent.persistAuthProfiles).toHaveBeenCalledOnce();
    const verificationProfile = { ...agentProfile, profileId: "anthropic:setup-test" };
    await result.persistAuthProfiles([verificationProfile]);
    expect(agent.persistAuthProfiles).toHaveBeenLastCalledWith([verificationProfile]);
  });

  it("passes the explicit system agent to custom setup while preserving its existing model", async () => {
    const config = agentConfig({
      ownership: "explicit",
      defaults: { systemAgent: { agentId: "ops" }, model: { primary: "global/current" } },
      entries: { ops: { model: { primary: "ops/current" }, workspace: "/tmp/ops-workspace" } },
    });
    promptCustomApiConfig.mockResolvedValueOnce({ config });
    const result = await runStep({
      config,
      opts: { authChoice: "custom-api-key" },
      preserveExistingModelSelection: true,
    });
    await result.persistAuthProfiles();
    expectCall(promptCustomApiConfig, {
      target: expect.objectContaining({ agentId: "ops", workspaceDir: "/tmp/ops-workspace" }),
      setAsPrimary: false,
    });
    expect(result.config.agents).toEqual(config.agents);
  });

  it("applies and validates an interactive model selection on the configured agent", async () => {
    const config = agentConfig();
    config.agents!.defaults!.model = "openai/global-model";
    config.agents!.entries!.ops!.model = {
      primary: "anthropic/old-model",
      fallbacks: ["openai/fallback-model"],
    };
    promptAuthChoiceGrouped.mockResolvedValueOnce("skip");
    promptDefaultModel.mockResolvedValueOnce({ model: "google/new-model" });
    const result = await runStep({ config });
    expect(result.config.agents?.entries?.ops?.model).toEqual({
      primary: "google/new-model",
      fallbacks: ["openai/fallback-model"],
    });
    expect(result.config.agents?.defaults?.model).toBe("openai/global-model");
  });

  it("keeps the current provider without applying auth or automatic lean changes", async () => {
    const config: OpenClawConfig = { agents: { defaults: { model: "managed-local/model" } } };
    promptAuthChoiceGrouped.mockResolvedValueOnce("__keep-current");
    const result = await runStep({ config });
    expect(result.config).toBe(config);
    expect(applyAuthChoice).not.toHaveBeenCalled();
  });

  const expiredAt = Date.now() - 60_000;
  const healthyUntil = Date.now() + 30 * 24 * 60 * 60_000;
  it.each([
    ["an expired sign-in with no other usable auth", [expiredAt], "missing", ["google"]],
    ["an expired sign-in beside usable auth", [expiredAt, healthyUntil], "ready", []],
    ["a healthy sign-in", [healthyUntil], "ready", []],
    ["unusable auth without an expired sign-in", [healthyUntil], "missing", []],
  ])("tells the provider picker about %s", async (_case, untils, authStatus, expired) => {
    resolveDefaultModelAuthStatus.mockResolvedValueOnce({
      provider: "google",
      model: "gemini-4-hydrogen",
      status: authStatus,
    });
    ensureAuthProfileStoreWithoutExternalProfilesAsync.mockResolvedValue({
      version: 1,
      profiles: Object.fromEntries(
        untils.map((until, index) => [
          `google:profile-${index}`,
          {
            type: "oauth" as const,
            provider: "google",
            access: "synthetic-access",
            refresh: "synthetic-refresh",
            expires: until,
            refreshExpiresAt: until,
          },
        ]),
      ),
    });
    promptAuthChoiceGrouped.mockResolvedValueOnce("__keep-current");
    await runStep({
      config: { agents: { defaults: { model: "google/gemini-4-hydrogen" } } },
    });
    expectCall(promptAuthChoiceGrouped, {
      allowKeepCurrentProvider: true,
      expiredSignInProviderIds: new Set(expired),
    });
  });

  it("still fails loudly when the auth choice came from a flag", async () => {
    applyAuthChoice.mockRejectedValueOnce(
      new Error("Claude CLI is not authenticated on this host."),
    );
    await expect(runStep({ opts: { authChoice: "anthropic-cli" } })).rejects.toThrow(
      "Claude CLI is not authenticated",
    );
  });

  it("propagates wizard cancellation from provider setup", async () => {
    promptAuthChoiceGrouped.mockResolvedValueOnce("anthropic-cli");
    applyAuthChoice.mockRejectedValueOnce(new WizardCancelledError());
    await expect(runStep()).rejects.toThrow(WizardCancelledError);
  });

  it("ends a pending provider sign-in when the setup session is cancelled", async () => {
    const controller = new AbortController();
    const inProviderAuth = createDeferred();
    promptAuthChoiceGrouped.mockResolvedValueOnce("anthropic-cli");
    applyAuthChoice.mockImplementationOnce(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          inProviderAuth.resolve();
          signal?.addEventListener(
            "abort",
            () => reject(toErrorObject(signal.reason, "Setup cancelled")),
            { once: true },
          );
        }),
    );
    const pending = runStep({ signal: controller.signal });
    await inProviderAuth.promise;
    controller.abort(new WizardCancelledError());
    await expect(pending).rejects.toThrow(WizardCancelledError);
  });

  it("ends a pending model-picker provider sign-in when the setup session is cancelled", async () => {
    const controller = new AbortController();
    const inProviderAuth = createDeferred();
    promptAuthChoiceGrouped.mockResolvedValueOnce("anthropic-cli");
    applyAuthChoice.mockResolvedValueOnce(candidate({}));
    promptDefaultModel.mockImplementationOnce(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          inProviderAuth.resolve();
          signal?.addEventListener(
            "abort",
            () => reject(toErrorObject(signal.reason, "Setup cancelled")),
            { once: true },
          );
        }),
    );
    const pending = runStep({ signal: controller.signal });
    await inProviderAuth.promise;
    controller.abort(new WizardCancelledError());
    await expect(pending).rejects.toThrow(WizardCancelledError);
  });

  it("returns to the provider picker when back is pressed on a provider's first question", async () => {
    const text = vi.fn(async (params: { navigation?: { canGoBack: boolean } }) => {
      if (params.navigation?.canGoBack) {
        throw new WizardNavigationError("back");
      }
      return "pasted";
    });
    const prompter = createWizardPrompter({
      disableBackNavigation: vi.fn(),
      text: text as unknown as WizardPrompter["text"],
    });
    const config: OpenClawConfig = {};
    promptAuthChoiceGrouped
      .mockResolvedValueOnce("google-plan")
      .mockResolvedValueOnce("anthropic-cli");
    applyAuthChoice
      .mockImplementationOnce(async (args) => {
        await args.prompter.text({ message: "Paste the sign-in page address" });
        throw new Error("unreachable");
      })
      .mockResolvedValueOnce(candidate(config));
    await runStep({ config, prompter });
    expect(promptAuthChoiceGrouped).toHaveBeenCalledTimes(2);
    expect(applyAuthChoice).toHaveBeenLastCalledWith(
      expect.objectContaining({ authChoice: "anthropic-cli" }),
    );
    expect(prompter.note).not.toHaveBeenCalledWith(expect.anything(), "Provider setup failed");
  });

  it("keeps custom setup navigable after leaving another provider", async () => {
    const questions: string[] = [];
    const base = createWizardPrompter({
      text: async ({ message, navigation }) => {
        questions.push(message);
        expect(navigation?.canGoBack).toBe(true);
        if (questions.length === 2) {
          return "https://example.test/v1";
        }
        throw new WizardNavigationError("back");
      },
    });
    promptAuthChoiceGrouped
      .mockResolvedValueOnce("google-plan")
      .mockResolvedValueOnce("custom-api-key")
      .mockResolvedValueOnce("__keep-current");
    applyAuthChoice.mockImplementationOnce(async ({ prompter }) => {
      await prompter.text({ message: "Sign in" });
    });
    const askEndpoint = async ({ prompter }: { prompter: WizardPrompter }) => {
      await prompter.text({ message: "API Base URL" });
      await prompter.text({ message: "API Key", sensitive: true });
    };
    promptCustomApiConfig.mockImplementationOnce(askEndpoint).mockImplementationOnce(askEndpoint);
    await runWizardWithPromptNavigation(base, async (prompter) => {
      await runStep({ prompter });
    });
    expect(questions).toEqual(["Sign in", "API Base URL", "API Key", "API Base URL"]);
    expect(applyAuthChoice).toHaveBeenCalledOnce();
    expect(promptAuthChoiceGrouped).toHaveBeenCalledTimes(3);
  });

  it("keeps the staged sign-in after Back from a custom provider retry", async () => {
    const config = agentConfig({ defaults: { model: "openai/original" } });
    const stagedCandidate = candidate(
      agentConfig({ defaults: { model: "google/retry@google:saved" } }),
    );
    promptAuthChoiceGrouped
      .mockResolvedValueOnce("custom-api-key")
      .mockResolvedValueOnce("__keep-current");
    promptCustomApiConfig.mockImplementationOnce(async (args) => {
      expect(args.config).toBe(config);
      await args.prompter.text({ message: "API Base URL" });
      throw new Error("Unexpected custom provider answer");
    });
    const prompter = createWizardPrompter({
      text: async ({ navigation }) => {
        expect(navigation?.canGoBack).toBe(true);
        throw new WizardNavigationError("back");
      },
    });
    const kept = await runStep({ config, stagedCandidate, prompter });
    expect(promptAuthChoiceGrouped).toHaveBeenLastCalledWith(
      expect.objectContaining({ config: stagedCandidate.config }),
    );
    expect(kept).toEqual(stagedCandidate);
    expect(stagedCandidate.persistAuthProfiles).not.toHaveBeenCalled();
  });

  it("keeps provider questions without back when the auth choice came from a flag", async () => {
    const navigation: Array<boolean | undefined> = [];
    const prompter = createWizardPrompter({
      disableBackNavigation: vi.fn(),
      text: vi.fn(async (params: { navigation?: { canGoBack: boolean } }) => {
        navigation.push(params.navigation?.canGoBack);
        return "answer";
      }) as unknown as WizardPrompter["text"],
    });
    applyAuthChoice.mockImplementationOnce(async (args) => {
      await args.prompter.text({ message: "Paste the sign-in page address" });
      return candidate({});
    });
    await runStep({ opts: { authChoice: "google-plan" }, prompter });
    expect(navigation).toEqual([undefined]);
  });

  it.each([
    { source: "root", phase: "chooser" },
    { source: "include", phase: "preparation" },
  ])(
    "revokes prepared provider requests when the $source config changes during $phase",
    async ({ source, phase }) => {
      await withOpenClawTestState({ label: "setup-auth-authority" }, async (state) => {
        const config: OpenClawConfig = { gateway: { port: 19489 } };
        const includePath = path.join(state.stateDir, "provider.json");
        const write = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value));
        await write(includePath, config);
        await write(
          state.configPath,
          source === "include" ? { $include: "provider.json" } : config,
        );
        const replaceConfig = () =>
          write(source === "include" ? includePath : state.configPath, {
            gateway: { port: 19490 },
          });
        promptAuthChoiceGrouped
          .mockReset()
          .mockImplementationOnce(async () => {
            if (phase === "chooser") {
              await replaceConfig();
            }
            return "anthropic-cli";
          })
          .mockResolvedValueOnce("skip");
        const sendCredentialRequest = vi.fn();
        applyAuthChoice.mockReset().mockImplementationOnce(async ({ assertCurrent }) => {
          if (phase === "preparation") {
            await replaceConfig();
          }
          assertCurrent?.();
          sendCredentialRequest();
          return candidate(config);
        });
        await expect(runStep({ config, stateDir: state.stateDir })).rejects.toBeInstanceOf(
          ConfigMutationConflictError,
        );
        expect(sendCredentialRequest).not.toHaveBeenCalled();
        expect(promptAuthChoiceGrouped).toHaveBeenCalledTimes(1);
      });
    },
  );
});

const configFiles = createTestConfigFileStore();

const mocks = vi.hoisted(() => ({
  currentConfig: {} as OpenClawConfig,
  transform: vi.fn(),
}));

vi.mock("../plugins/install-record-commit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/install-record-commit.js")>()),
  transformConfigWithPendingPluginInstalls: mocks.transform,
}));

it("records telemetry consent only once", async () => {
  const prompter = createWizardPrompter();
  vi.mocked(prompter.select).mockResolvedValue(true);
  const config = await requestTelemetryConsent({ opts: {}, prompter, config: {} });
  expect(config.telemetry).toEqual({ enabled: true, consentedAt: expect.any(String) });
  await expect(requestTelemetryConsent({ opts: {}, prompter, config })).resolves.toBe(config);
  expect(prompter.select).toHaveBeenCalledOnce();
});

describe("resolveQuickstartGatewayDefaults", () => {
  const storedConfig: OpenClawConfig = {
    gateway: { auth: { mode: "token", token: "stored-token", password: "stored-password" } },
  };
  const passwordConfig: OpenClawConfig = {
    gateway: { auth: { mode: "password", password: "stored-password" } },
  };
  it.each([
    [{}, "token", { gateway: { auth: { mode: "none" } } }],
    [{}, "token", { gateway: { auth: { mode: "none", token: "stored-token" } } }],
    [{}, "password", { gateway: { auth: { mode: "none", password: "stored-password" } } }],
    [{ gatewayPassword: "explicit-password" }, "password", storedConfig],
    [{ gatewayToken: "explicit-token" }, "token", passwordConfig],
    [{ gatewayAuth: "password", gatewayToken: "explicit-token" }, "password", storedConfig],
    [{ gatewayAuth: "token", gatewayPassword: "explicit-password" }, "token", storedConfig],
  ] as const)(
    "infers auth from credentials and honors explicit mode: %j => %s",
    (opts, expected, config) => {
      expect(gatewayDefaults(config, opts).authMode).toBe(expected);
    },
  );
});

describe("writeWizardConfigFile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentConfig = {};
    mocks.transform.mockImplementation(
      async (params: { transform: (current: OpenClawConfig) => { nextConfig: OpenClawConfig } }) =>
        configFiles.write(params.transform(mocks.currentConfig).nextConfig),
    );
  });

  it("delegates CAS and pending-install ownership to the canonical transform", async () => {
    const config: OpenClawConfig = { gateway: { port: 18789 } };
    const baseSnapshot = { path: "/tmp/openclaw.json", exists: false } as ConfigFileSnapshot;
    const afterWrite = { mode: "none" as const, reason: "restart after setup" };
    await writeWizardConfigFile(config, {
      allowConfigSizeDrop: false,
      baseHash: "verified-hash",
      baseSnapshot,
      afterWrite,
    });

    expect(mocks.transform).toHaveBeenCalledWith({
      baseHash: "verified-hash",
      maxAttempts: 1,
      afterWrite,
      writeOptions: { allowConfigSizeDrop: false, baseSnapshot },
      transform: expect.any(Function),
    });
  });

  it("preserves literal nulls added by the wizard", async () => {
    const pluginConfig = (config: Record<string, unknown>): OpenClawConfig => ({
      plugins: { entries: { demo: { enabled: true, config } } },
    });
    const original = { choice: 1, unchangedNull: null, nested: { existing: true } };
    const concurrent = { ...original, unchangedNull: "concurrent" };
    const base = pluginConfig(original);
    const requested = { choice: null, nested: { existing: true, optional: null } };
    const next = pluginConfig({ ...original, ...requested });
    const sourceConfig = {
      ...pluginConfig(concurrent),
      gateway: { port: 19001 },
    };
    mocks.currentConfig = {
      ...sourceConfig,
      ...pluginConfig({ ...concurrent, callerOwned: "concurrent" }),
    };
    const explicitSetValueSource = pluginConfig({ callerOwned: "caller" });
    mocks.transform.mockImplementationOnce(
      async (params: {
        transform: (current: OpenClawConfig) => { nextConfig: OpenClawConfig };
        writeOptions?: ConfigWriteOptions;
      }) => {
        return {
          nextConfig: resolvePersistCandidateForWrite({
            runtimeConfig: mocks.currentConfig,
            sourceConfig,
            nextConfig: params.transform(mocks.currentConfig).nextConfig,
            ...params.writeOptions,
          }) as OpenClawConfig,
        };
      },
    );

    const committed = await writeWizardConfigFile(next, {
      mergeBase: base,
      writeOptions: {
        explicitSetPaths: [["plugins", "entries", "demo", "config", "callerOwned"]],
        explicitSetValueSource,
      },
    });
    expect(committed.nextConfig).toEqual({
      ...sourceConfig,
      ...pluginConfig({ ...concurrent, ...requested, callerOwned: "caller" }),
    });
  });
});
