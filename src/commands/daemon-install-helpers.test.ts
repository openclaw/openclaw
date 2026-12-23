import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { writeStateDirDotEnv } from "../config/test-helpers.js";
import type { OpenClawConfig } from "../config/types.js";
import type { SecretRef } from "../config/types.secrets.js";
import {
  buildLaunchAgentPlist,
  readLaunchAgentProgramArgumentsFromFile,
} from "../daemon/launchd-plist.js";
import { decodeLaunchAgentPlistFixture } from "../daemon/launchd-plist.test-support.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { createPluginManifestRecordFixture } from "../plugins/plugin-metadata.test-support.js";

const mocks = vi.hoisted(() => ({
  hasAnyAuthProfileStoreSource: vi.fn(() => true),
  loadAuthProfileStoreForSecretsRuntime: vi.fn(),
  resolvePreferredBunPath: vi.fn(),
  resolvePreferredNodePath: vi.fn(),
  resolveGatewayProgramArguments: vi.fn(),
  resolveSystemNodeInfo: vi.fn(),
  renderSystemNodeWarning: vi.fn(),
  buildServiceEnvironment: vi.fn(),
  resolveOpenClawWrapperPath: vi.fn(),
  assertNoSystemLaunchDaemonOwnership: vi.fn(),
  execLaunchctl: vi.fn(),
  loadPluginManifestRegistryCore: vi.fn<(...args: unknown[]) => PluginManifestRegistry>(() => ({
    diagnostics: [],
    plugins: [],
  })),
  loadPluginManifestRegistryForPluginRegistry: vi.fn<
    (...args: unknown[]) => PluginManifestRegistry
  >(() => ({ diagnostics: [], plugins: [] })),
}));

vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/exec.js")>()),
  runExec: vi.fn(
    async (_command: string, args: string[], options: { input: string | Uint8Array }) =>
      decodeLaunchAgentPlistFixture(options.input, args[1]),
  ),
}));

// mock-isolation: Service-env planning controls whether synthetic credential sources exist.
vi.mock("./daemon-install-auth-profiles-source.runtime.js", () => ({
  hasAnyAuthProfileStoreSourceAsync: async () => mocks.hasAnyAuthProfileStoreSource(),
}));

// mock-isolation: Service-env planning must not read operator secrets from the host auth store.
vi.mock("./daemon-install-auth-profiles-store.runtime.js", () => ({
  loadAuthProfileStoreForSecretsRuntimeAsync: async () =>
    mocks.loadAuthProfileStoreForSecretsRuntime(),
}));

vi.mock("../daemon/runtime-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/runtime-paths.js")>()),
  resolveNodeRuntimeInfo: async () => ({ status: "unsupported" }),
  resolvePreferredBunPath: mocks.resolvePreferredBunPath,
  resolvePreferredNodePath: mocks.resolvePreferredNodePath,
  resolveSystemNodeInfo: mocks.resolveSystemNodeInfo,
  renderSystemNodeWarning: mocks.renderSystemNodeWarning,
}));

vi.mock("../daemon/program-args.js", () => ({
  OPENCLAW_WRAPPER_ENV_KEY: "OPENCLAW_WRAPPER",
  resolveGatewayProgramArguments: mocks.resolveGatewayProgramArguments,
  resolveOpenClawWrapperPath: mocks.resolveOpenClawWrapperPath,
}));

vi.mock("../daemon/service-env.js", () => ({
  buildServiceEnvironment: mocks.buildServiceEnvironment,
}));

vi.mock("../config/io.plugin-metadata.js", () => ({
  resolveConfigWidePluginManifestRegistry: (...args: unknown[]) =>
    mocks.loadPluginManifestRegistryCore(...args),
}));

vi.mock("../daemon/launchd-exec.js", async (importActual) => ({
  ...(await importActual<typeof import("../daemon/launchd-exec.js")>()),
  execLaunchctl: mocks.execLaunchctl,
}));

vi.mock("../daemon/launchd-system.js", async (importActual) => ({
  ...(await importActual<typeof import("../daemon/launchd-system.js")>()),
  assertNoSystemLaunchDaemonOwnership: mocks.assertNoSystemLaunchDaemonOwnership,
}));

vi.mock("../plugins/manifest-registry.js", async (importActual) => {
  const actual = await importActual<typeof import("../plugins/manifest-registry.js")>();
  const hasPluginIntegrationProvider = (
    params?: Parameters<typeof actual.loadPluginManifestRegistryCore>[0],
  ) =>
    Object.values(params?.config?.secrets?.providers ?? {}).some(
      (provider) => provider?.source === "exec" && "pluginIntegration" in provider,
    );
  return {
    ...actual,
    loadPluginManifestRegistryCore: (
      params?: Parameters<typeof actual.loadPluginManifestRegistryCore>[0],
    ) =>
      hasPluginIntegrationProvider(params)
        ? mocks.loadPluginManifestRegistryCore(params)
        : actual.loadPluginManifestRegistryCore(params),
  };
});

vi.mock("../plugins/plugin-registry.js", async (importActual) => {
  const actual = await importActual<typeof import("../plugins/plugin-registry.js")>();
  return {
    ...actual,
    loadPluginManifestRegistryForPluginRegistry: mocks.loadPluginManifestRegistryForPluginRegistry,
  };
});

import { writeFixtureJsonSync } from "../cli/cli-fixtures.test-support.js";
import { stageLaunchAgent } from "../daemon/launchd.js";
import { buildGatewayInstallPlan, gatewayInstallErrorHint } from "./daemon-install-helpers.js";

beforeEach(() => mockNodeGatewayPlanFixture());
afterEach(() => vi.resetAllMocks());

function buildNodePlan(
  params: Omit<Parameters<typeof buildGatewayInstallPlan>[0], "port" | "runtime">,
) {
  return buildGatewayInstallPlan({ port: 3000, runtime: "node", ...params });
}

function expectRequest(mock: { mock: { calls: unknown[][] } }, fields: Record<string, unknown>) {
  expect(mock.mock.calls[0]?.[0]).toMatchObject(fields);
}

const secretRef = (
  id: string,
  source: SecretRef["source"] = "env",
  provider = "default",
): SecretRef => ({ source, provider, id });
const apiKeyProfile = (provider: string, keyRef: SecretRef) => ({
  type: "api_key" as const,
  provider,
  keyRef,
});
const tokenProfile = (provider: string, id: string) => ({
  type: "token" as const,
  provider,
  tokenRef: secretRef(id),
});
const pluginExecProvider = {
  source: "exec" as const,
  pluginIntegration: { pluginId: "acme-secrets", integrationId: "secret-store" },
};

function writeSecurePluginEntrypoint(pathname: string): void {
  fs.writeFileSync(pathname, "");
  fs.chmodSync(pathname, 0o644);
}

function createSecurePluginRoot(pathname: string): void {
  fs.mkdirSync(pathname);
  fs.chmodSync(pathname, 0o755);
}

function secretProviderPlugin(home: string, passEnv: string[]) {
  const rootDir = path.join(home, "acme-secrets");
  createSecurePluginRoot(rootDir);
  writeSecurePluginEntrypoint(path.join(rootDir, "secret-ref-resolver.js"));
  return createPluginManifestRecordFixture({
    id: "acme-secrets",
    origin: "global",
    rootDir,
    channels: [],
    secretProviderIntegrations: {
      "secret-store": {
        source: "exec",
        command: "${node}",
        args: ["./secret-ref-resolver.js"],
        passEnv,
      },
    },
  });
}

function mockNodeGatewayPlanFixture(
  params: {
    workingDirectory?: string;
    version?: string;
    supported?: boolean;
    warning?: string;
    serviceEnvironment?: Record<string, string>;
  } = {},
) {
  const {
    version = "22.0.0",
    supported = true,
    warning,
    serviceEnvironment = { OPENCLAW_PORT: "3000" },
  } = params;
  const workingDirectory = Object.hasOwn(params, "workingDirectory")
    ? params.workingDirectory
    : "/Users/me";
  mocks.resolvePreferredNodePath.mockResolvedValue("/opt/node");
  mocks.resolveOpenClawWrapperPath.mockImplementation(async (value: string | undefined) =>
    value?.trim() ? path.resolve(value) : undefined,
  );
  mocks.resolveGatewayProgramArguments.mockResolvedValue({
    programArguments: ["node", "gateway"],
    workingDirectory,
  });
  mocks.loadAuthProfileStoreForSecretsRuntime.mockReturnValue({ version: 1, profiles: {} });
  mocks.resolveSystemNodeInfo.mockResolvedValue({
    path: "/opt/node",
    version,
    status: supported ? "supported" : "unsupported",
  });
  mocks.renderSystemNodeWarning.mockReturnValue(warning);
  mocks.buildServiceEnvironment.mockReturnValue(serviceEnvironment);
  mocks.loadPluginManifestRegistryCore.mockReturnValue({ diagnostics: [], plugins: [] });
  mocks.loadPluginManifestRegistryForPluginRegistry.mockReturnValue({
    diagnostics: [],
    plugins: [],
  });
}

function mockLaunchAgentPlanFixture() {
  mockNodeGatewayPlanFixture({
    serviceEnvironment: {
      HOME: "/from-service",
      OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.gateway",
      OPENCLAW_PORT: "3000",
    },
  });
}

async function readGeneratedLaunchAgentFixture(params: {
  root: string;
  environment: Record<string, string>;
}) {
  const label = "ai.openclaw.gateway";
  const envDir = path.join(params.root, "service-env");
  const envFilePath = path.join(envDir, `${label}.env`);
  const wrapperPath = path.join(envDir, `${label}-env-wrapper.sh`);
  const plistPath = path.join(params.root, `${label}.plist`);
  const gatewayArgs = ["/opt/node", "openclaw.mjs", "gateway", "run"];
  fs.mkdirSync(envDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    envFilePath,
    [
      "# Generated by OpenClaw. Do not edit while the gateway service is installed.",
      ...Object.entries(params.environment).map(
        ([key, value]) => `export ${key}='${value.replaceAll("'", "'\\''")}'`,
      ),
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    plistPath,
    buildLaunchAgentPlist({
      label,
      programArguments: ["/bin/sh", wrapperPath, envFilePath, ...gatewayArgs],
      stdoutPath: path.join(params.root, "gateway.log"),
      stderrPath: "/dev/null",
    }),
    { mode: 0o600 },
  );
  const command = await readLaunchAgentProgramArgumentsFromFile(plistPath, {
    expectedEnvironmentWrapperPath: wrapperPath,
    expectedEnvironmentFilePath: envFilePath,
    generatedEnvironmentLabel: label,
  });
  if (!command?.environment) {
    throw new Error("Expected generated LaunchAgent environment fixture");
  }
  return command;
}

async function buildPluginConfigExecSecretRefPlan(home: string) {
  mockNodeGatewayPlanFixture({ serviceEnvironment: { OPENCLAW_PORT: "3000" } });
  const providerPlugin = secretProviderPlugin(home, ["ACME_SECRETS_TOKEN"]);
  const configuredPluginRoot = path.join(home, "acme-plugin");
  createSecurePluginRoot(configuredPluginRoot);
  const configuredPlugin = createPluginManifestRecordFixture({
    id: "acme-plugin",
    origin: "global",
    rootDir: configuredPluginRoot,
    channels: [],
    configContracts: { secretInputs: { paths: [{ path: "apiKey", expected: "string" }] } },
  });
  mocks.loadPluginManifestRegistryCore.mockReturnValue({
    diagnostics: [],
    plugins: [providerPlugin, configuredPlugin],
  });
  mocks.loadPluginManifestRegistryForPluginRegistry.mockReturnValue({
    diagnostics: [],
    plugins: [configuredPlugin],
  });

  return await buildNodePlan({
    env: { HOME: home, ACME_SECRETS_TOKEN: "secret-token" },
    config: {
      plugins: {
        enabled: true,
        entries: {
          "acme-plugin": {
            enabled: true,
            config: { apiKey: secretRef("providers/acme-plugin/apiKey", "exec", "team-secrets") },
          },
        },
      },
      secrets: {
        providers: {
          "team-secrets": pluginExecProvider,
        },
      },
    },
  });
}

describe("buildGatewayInstallPlan", () => {
  it.each([
    {
      label: "explicit empty CA",
      platform: "linux" as const,
      current: { NODE_EXTRA_CA_CERTS: "" },
      installed: { NODE_EXTRA_CA_CERTS: "/opt/installed.pem" },
      expected: undefined,
    },
    {
      label: "Windows caller CA",
      platform: "win32" as const,
      current: { node_extra_ca_certs: "/opt/current.pem" },
      installed: { NODE_EXTRA_CA_CERTS: "/opt/installed.pem" },
      expected: "/opt/current.pem",
    },
    {
      label: "Windows installed CA",
      platform: "win32" as const,
      current: {},
      installed: { node_extra_ca_certs: "/opt/installed.pem" },
      expected: "/opt/installed.pem",
    },
  ])(
    "preserves explicit and installed CA choices ($label)",
    async ({ platform, current, installed, expected }) => {
      const actual = await vi.importActual<typeof import("../daemon/service-env.js")>(
        "../daemon/service-env.js",
      );
      mocks.buildServiceEnvironment.mockImplementation(actual.buildServiceEnvironment);
      const plan = await buildNodePlan({
        env: isolatedPlanEnv(current),
        platform,
        existingEnvironment: installed,
      });
      expect(plan.environment.NODE_EXTRA_CA_CERTS).toBe(expected);
    },
  );

  it("repairs persisted proxy trust while retaining unrelated service settings", async () => {
    const ca = "/state/a/secret-egress-proxy/gateway-old/trust-bundle.pem";
    const plan = await buildNodePlan({
      env: isolatedPlanEnv({ NODE_EXTRA_CA_CERTS: ca }),
      existingEnvironment: { SSL_CERT_FILE: ca, CURL_CA_BUNDLE: ca, CUSTOM_SETTING: "keep" },
    });
    expect(plan.environment).not.toHaveProperty("SSL_CERT_FILE");
    expect(plan.environment).not.toHaveProperty("CURL_CA_BUNDLE");
    expect(plan.environment.CUSTOM_SETTING).toBe("keep");
  });

  beforeAll(async () => {
    const { resolveConfigSecretTargetByPath } = await import("../secrets/target-registry.js");
    resolveConfigSecretTargetByPath(["channels", "discord", "token"]);
    const warmHome = fs.mkdtempSync(path.join(os.tmpdir(), "oc-plan-plugin-warm-"));
    try {
      await buildPluginConfigExecSecretRefPlan(warmHome);
    } finally {
      fs.rmSync(warmHome, { recursive: true, force: true });
    }
    vi.clearAllMocks();
  });

  let isolatedHome: string;
  beforeEach(() => {
    isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "oc-plan-test-"));
  });
  afterEach(() => fs.rmSync(isolatedHome, { recursive: true, force: true }));
  const isolatedPlanEnv = (env: Record<string, string | undefined> = {}) => ({
    HOME: isolatedHome,
    ...env,
  });

  it("resolves and forwards Bun for a Bun Gateway install plan", async () => {
    const bunPath = "/home/test/.bun/bin/bun";
    mocks.resolvePreferredBunPath.mockResolvedValue(bunPath);
    mocks.resolveGatewayProgramArguments.mockResolvedValue({
      programArguments: [bunPath, "/opt/openclaw/dist/index.js", "gateway"],
    });
    const env = isolatedPlanEnv();
    await buildGatewayInstallPlan({ env, port: 3000, runtime: "bun" });
    expect(env).toEqual({ HOME: isolatedHome });
    expect(mocks.resolvePreferredBunPath).toHaveBeenCalledWith({ env, runtime: "bun" });
    expect(mocks.resolvePreferredNodePath).not.toHaveBeenCalled();
    expect(mocks.resolveGatewayProgramArguments).toHaveBeenCalledWith({
      env,
      port: 3000,
      allowUnconfigured: false,
      dev: false,
      runtime: "bun",
      runtimePath: bunPath,
      wrapperPath: undefined,
    });
    expect(mocks.resolveSystemNodeInfo).not.toHaveBeenCalled();
    expectRequest(mocks.buildServiceEnvironment, { runtime: "bun" });
  });

  it("preserves remote managed launch options through repair", async () => {
    const managedDefinition = {
      programArguments: [
        "node",
        "--max-heap-size=24576",
        "cli.js",
        "gateway",
        "--allow-unconfigured",
      ],
      environment: { NODE_OPTIONS: "--max-old-space-size=6144" },
    };
    const existingCommand = {
      ...managedDefinition,
      environment: { NODE_OPTIONS: "--max-old-space-size=512 --require=/operator/preload.js" },
      managedDefinition,
      managedOverrides: { environment: { keys: ["NODE_OPTIONS"] } },
    };

    await buildGatewayInstallPlan({
      env: { HOME: isolatedHome, NODE_OPTIONS: "--max-old-space-size=16384" },
      port: 3000,
      runtime: "node",
      existingCommand,
      config: { gateway: { mode: "remote" } },
      allowUnconfigured: undefined,
    });

    expectRequest(mocks.buildServiceEnvironment, {
      existingNodeOptions: "--max-old-space-size=6144",
    });
    expect(mocks.resolveGatewayProgramArguments).toHaveBeenCalledWith(
      expect.objectContaining({ existingCommand, allowUnconfigured: true }),
    );
  });

  it("adds the active openclaw command bin directory to the managed service PATH", async () => {
    const originalArgv = process.argv;
    const openclawBinPath = path.resolve("/home/test/.npm-global/bin/openclaw");
    process.argv = ["node", openclawBinPath, "gateway", "install"];
    try {
      await buildNodePlan({
        env: { HOME: isolatedHome },
        runtimePath: "/opt/homebrew/opt/node/bin/node",
        platform: "darwin",
      });
    } finally {
      process.argv = originalArgv;
    }
    expectRequest(mocks.buildServiceEnvironment, {
      extraPathDirs: ["/opt/homebrew/opt/node/bin", path.dirname(openclawBinPath)],
    });
  });

  it("emits warnings when renderSystemNodeWarning returns one", async () => {
    const warn = vi.fn();
    mockNodeGatewayPlanFixture({
      workingDirectory: undefined,
      version: "18.0.0",
      supported: false,
      warning: "Node too old",
      serviceEnvironment: {},
    });
    await buildNodePlan({ env: isolatedPlanEnv(), warn });
    expect(warn).toHaveBeenCalledWith("Node too old", "Gateway runtime");
  });

  it("uses the state dir as the default macOS launchd working directory", async () => {
    mockNodeGatewayPlanFixture({ workingDirectory: undefined, serviceEnvironment: {} });
    const plan = await buildNodePlan({ env: isolatedPlanEnv(), platform: "darwin" });
    expect(plan.workingDirectory).toBe(path.join(isolatedHome, ".openclaw"));
    expect(mocks.buildServiceEnvironment).toHaveBeenCalledOnce();
    expectRequest(mocks.buildServiceEnvironment, { platform: "darwin" });
  });

  it("passes OPENCLAW_WRAPPER through program args and managed service env", async () => {
    const wrapperPath = path.resolve("/usr/local/bin/openclaw-doppler");
    mockNodeGatewayPlanFixture({
      serviceEnvironment: { OPENCLAW_PORT: "3000", OPENCLAW_WRAPPER: wrapperPath },
    });
    const plan = await buildNodePlan({ env: isolatedPlanEnv({ OPENCLAW_WRAPPER: wrapperPath }) });
    expect(mocks.resolveGatewayProgramArguments).toHaveBeenCalledOnce();
    expectRequest(mocks.resolveGatewayProgramArguments, { wrapperPath });
    expect(mocks.buildServiceEnvironment).toHaveBeenCalledOnce();
    expectRequest(mocks.buildServiceEnvironment, {
      env: expect.objectContaining({ OPENCLAW_WRAPPER: wrapperPath }),
    });
    expect(plan.environment.OPENCLAW_WRAPPER).toBe(wrapperPath);
  });

  it("clears a Windows wrapper env that points at the generated gateway.cmd script", async () => {
    const selfWrapperPath = path.join(isolatedHome, ".openclaw", "gateway.cmd");
    const warn = vi.fn();
    const plan = await buildNodePlan({
      env: isolatedPlanEnv({ OPENCLAW_WRAPPER: selfWrapperPath }),
      platform: "win32",
      warn,
    });
    expect(mocks.resolveGatewayProgramArguments).toHaveBeenCalledOnce();
    expectRequest(mocks.resolveGatewayProgramArguments, {
      wrapperPath: undefined,
      runtimePath: "/opt/node",
    });
    expect(mocks.buildServiceEnvironment).toHaveBeenCalledOnce();
    expect(mocks.buildServiceEnvironment.mock.calls[0]?.[0].env.OPENCLAW_WRAPPER).toBeUndefined();
    expect(plan.environment.OPENCLAW_WRAPPER).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "Ignoring OPENCLAW_WRAPPER because it points to the Windows task script",
      ),
    );
  });

  it("tracks safe config env keys without embedding literal values", async () => {
    mockNodeGatewayPlanFixture({
      serviceEnvironment: { HOME: "/Users/service", OPENCLAW_PORT: "3000" },
    });
    const plan = await buildNodePlan({
      env: isolatedPlanEnv(),
      config: {
        env: {
          HOME: "/Users/config",
          CUSTOM_VAR: "custom-value",
          EMPTY_KEY: "",
          TRIMMED_KEY: "  ",
          vars: {
            GOOGLE_API_KEY: "test-key", // pragma: allowlist secret
            OPENCLAW_PORT: "9999",
            NODE_OPTIONS: "--require /tmp/evil.js",
            SAFE_KEY: "safe-value",
          },
        },
      },
    });
    expect(plan.environment.GOOGLE_API_KEY).toBeUndefined();
    expect(plan.environment.CUSTOM_VAR).toBeUndefined();
    expect(plan.environment.SAFE_KEY).toBeUndefined();
    expect(plan.environment.NODE_OPTIONS).toBeUndefined();
    expect(plan.environment.EMPTY_KEY).toBeUndefined();
    expect(plan.environment.TRIMMED_KEY).toBeUndefined();
    expect(plan.environment.HOME).toBe("/Users/service");
    expect(plan.environment.OPENCLAW_PORT).toBe("3000");
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBe(
      "CUSTOM_VAR,GOOGLE_API_KEY,SAFE_KEY",
    );
    expect(mocks.loadPluginManifestRegistryForPluginRegistry).not.toHaveBeenCalled();
  });

  it("keeps first-install provider API keys file-backed without capturing unrelated credentials", async () => {
    mocks.hasAnyAuthProfileStoreSource.mockReturnValue(false);
    const plan = await buildNodePlan({
      env: isolatedPlanEnv({
        OPENAI_API_KEY: "ambient-openai",
        ANTHROPIC_API_KEY: "ambient-anthropic",
        ANTHROPIC_OAUTH_TOKEN: "ambient-oauth",
        ANTHROPIC_ADMIN_API_KEY: "ambient-anthropic-admin",
        OPENAI_ADMIN_KEY: "ambient-openai-admin",
        GITHUB_TOKEN: "ambient-github",
        GH_TOKEN: "ambient-gh",
        UNRECOGNIZED_API_KEY: "ambient-unrecognized",
        NODE_OPTIONS: "--require /tmp/untrusted.js",
      }),
      platform: "linux",
      config: {},
    });
    expect(plan.environment.OPENAI_API_KEY).toBe("ambient-openai");
    expect(plan.environment.ANTHROPIC_API_KEY).toBe("ambient-anthropic");
    expect(plan.environmentValueSources?.OPENAI_API_KEY).toBe("file");
    expect(plan.environmentValueSources?.ANTHROPIC_API_KEY).toBe("file");
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBeUndefined();
    expect(plan.environment.ANTHROPIC_OAUTH_TOKEN).toBeUndefined();
    expect(plan.environment.ANTHROPIC_ADMIN_API_KEY).toBeUndefined();
    expect(plan.environment.OPENAI_ADMIN_KEY).toBeUndefined();
    expect(plan.environment.GITHUB_TOKEN).toBeUndefined();
    expect(plan.environment.GH_TOKEN).toBeUndefined();
    expect(plan.environment.UNRECOGNIZED_API_KEY).toBeUndefined();
    expect(plan.environment.NODE_OPTIONS).toBeUndefined();
  });

  it("does not persist process-local provider credential sentinels", async () => {
    const sentinel = "oc-sent-v2.fixture.end";
    const plan = await buildNodePlan({
      env: isolatedPlanEnv({ OPENAI_API_KEY: sentinel, ANTHROPIC_API_KEY: "durable-key" }),
      existingEnvironment: { GOOGLE_API_KEY: sentinel, ANTHROPIC_API_KEY: sentinel },
      existingEnvironmentValueSources: { GOOGLE_API_KEY: "file", ANTHROPIC_API_KEY: "file" },
      platform: "linux",
      config: {},
    });
    expect(plan.environment.OPENAI_API_KEY).toBeUndefined();
    expect(plan.environment.GOOGLE_API_KEY).toBeUndefined();
    expect(plan.environment.ANTHROPIC_API_KEY).toBe("durable-key");
    expect(plan.environmentValueSources?.ANTHROPIC_API_KEY).toBe("file");
  });

  it("does not let enabled third-party plugins capture ambient provider API keys", async () => {
    const pluginId = "third-party-provider";
    const pluginRoot = path.join(isolatedHome, pluginId);
    createSecurePluginRoot(pluginRoot);
    writeSecurePluginEntrypoint(path.join(pluginRoot, "index.js"));
    writeFixtureJsonSync(path.join(pluginRoot, "openclaw.plugin.json"), {
      id: pluginId,
      configSchema: { type: "object", additionalProperties: false },
      setup: { providers: [{ id: pluginId, envVars: ["THIRD_PARTY_API_KEY"] }] },
      providerAuthChoices: [
        {
          provider: pluginId,
          method: "api-key",
          choiceId: "third-party-api-key",
          appGuidedSecret: true,
        },
      ],
    });
    mocks.hasAnyAuthProfileStoreSource.mockReturnValue(false);
    const env = isolatedPlanEnv({
      OPENAI_API_KEY: "bundled-openai",
      THIRD_PARTY_API_KEY: "ambient-third-party",
    });
    const config: OpenClawConfig = {
      plugins: {
        enabled: true,
        load: { paths: [pluginRoot] },
        entries: { [pluginId]: { enabled: true } },
      },
    };
    const { loadManifestMetadataSnapshot } =
      await import("../plugins/manifest-contract-eligibility.js");
    const snapshot = loadManifestMetadataSnapshot({ config, env });
    const externalPlugin = snapshot.plugins.find(({ id }) => id === pluginId);
    expect(externalPlugin).toEqual(expect.objectContaining({ origin: "config" }));
    expect(externalPlugin?.trustedOfficialInstall).not.toBe(true);
    expect(snapshot.index.plugins.find(({ pluginId: id }) => id === pluginId)?.enabled).toBe(true);
    const plan = await buildNodePlan({ env, config, platform: "linux" });
    expect(plan.environment.OPENAI_API_KEY).toBe("bundled-openai");
    expect(plan.environment.THIRD_PARTY_API_KEY).toBeUndefined();
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBeUndefined();
  });

  it("retires managed provider keys while preserving genuinely rotated replacements", async () => {
    mocks.hasAnyAuthProfileStoreSource.mockReturnValue(false);

    const plan = await buildNodePlan({
      env: isolatedPlanEnv({
        OPENAI_API_KEY: "rotated-operator-openai",
        ANTHROPIC_API_KEY: "fresh-operator-anthropic",
      }),
      existingEnvironment: {
        OPENAI_API_KEY: "existing-managed-openai",
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "OPENAI_API_KEY",
      },
      existingEnvironmentValueSources: { OPENAI_API_KEY: "file" },
      platform: "linux",
      config: {},
    });

    expect(plan.environment.OPENAI_API_KEY).toBe("rotated-operator-openai");
    expect(plan.environmentValueSources?.OPENAI_API_KEY).toBe("file");
    expect(plan.environment.ANTHROPIC_API_KEY).toBe("fresh-operator-anthropic");
    expect(plan.environmentValueSources?.ANTHROPIC_API_KEY).toBe("file");
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBeUndefined();
  });

  it("keeps config env SecretRefs managed when auth profiles reuse the key", async () => {
    const plan = await buildNodePlan({
      env: isolatedPlanEnv({ OPENAI_API_KEY: "sk-openai-test" }),
      platform: "linux",
      config: {
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              apiKey: secretRef("OPENAI_API_KEY"),
              models: [],
            },
          },
        },
      },
      authStore: {
        version: 1,
        profiles: {
          "openai:default": apiKeyProfile("openai", secretRef("OPENAI_API_KEY")),
        },
      },
    });
    expect(plan.environment.OPENAI_API_KEY).toBe("sk-openai-test");
    expect(plan.environmentValueSources?.OPENAI_API_KEY).toBe("file");
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBe("OPENAI_API_KEY");
  });

  it("includes passEnv values for plugin config exec SecretRefs", async () => {
    const plan = await buildPluginConfigExecSecretRefPlan(isolatedHome);
    expect(plan.environment.ACME_SECRETS_TOKEN).toBe("secret-token");
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBeUndefined();
  });

  it("includes passEnv values for auth-profile plugin-managed exec SecretRef providers", async () => {
    mocks.loadPluginManifestRegistryCore.mockReturnValue({
      diagnostics: [],
      plugins: [secretProviderPlugin(isolatedHome, ["ACME_SECRETS_ADDR", "ACME_SECRETS_TOKEN"])],
    });
    const plan = await buildNodePlan({
      env: isolatedPlanEnv({
        ACME_SECRETS_ADDR: "http://secrets.example.test",
        ACME_SECRETS_TOKEN: "secret-token",
      }),
      config: {
        secrets: {
          providers: { "team-secrets": pluginExecProvider },
        },
      },
      authStore: {
        version: 1,
        profiles: {
          "openai:default": apiKeyProfile(
            "openai",
            secretRef("providers/openai/apiKey", "exec", "team-secrets"),
          ),
        },
      },
    });
    expect(plan.environment.ACME_SECRETS_ADDR).toBe("http://secrets.example.test");
    expect(plan.environment.ACME_SECRETS_TOKEN).toBe("secret-token");
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBeUndefined();
  });

  it("ignores missing passEnv values while blocking populated dangerous values on linux", async () => {
    const missing = ["NODE_OPTIONS", "SYSTEMROOT", "WINDIR"];
    const blocked = [
      "BASH_ENV",
      "XDG_CONFIG_HOME",
      "XDG_CONFIG_DIRS",
      "GH_TOKEN",
      "AWS_ACCESS_KEY_ID",
      "DOCKER_HOST",
      "NODE_TLS_REJECT_UNAUTHORIZED",
    ];
    const env = isolatedPlanEnv({
      SYSTEMROOT: " ",
      SAFE_PASS_ENV: " safe-value ",
      BASH_ENV: "/tmp/openclaw-test-bashenv",
      XDG_CONFIG_HOME: "/tmp/openclaw-test-xdg-home",
      XDG_CONFIG_DIRS: "/etc/xdg:/opt/xdg",
      GH_TOKEN: "gh-test-token",
      AWS_ACCESS_KEY_ID: "aws-access-key",
      DOCKER_HOST: "tcp://docker.example.test:2376",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    });
    Object.setPrototypeOf(env, { WINDIR: "C:/Inherited" });
    const warn = vi.fn();
    const plan = await buildNodePlan({
      env,
      platform: "linux",
      warn,
      config: {
        secrets: {
          providers: {
            onepassword: {
              source: "exec",
              command: "/usr/bin/op",
              args: ["read", "op://Private/Discord/password"],
              passEnv: ["HOME", ...missing, "SAFE_PASS_ENV", ...blocked],
            },
          },
        },
        channels: { discord: { token: secretRef("value", "exec", "onepassword") } },
      },
    });

    expect(plan.environment.HOME).toBe(isolatedHome);
    expect(plan.environment.SAFE_PASS_ENV).toBe("safe-value");
    for (const blockedName of [...missing, ...blocked]) {
      expect(plan.environment[blockedName]).toBeUndefined();
    }
    const warningOutput = warn.mock.calls.map(([message]) => message).join("\n");
    for (const silentName of ["HOME", ...missing]) {
      expect(warn).not.toHaveBeenCalledWith(
        `Exec SecretRef passEnv ref "${silentName}" blocked by host-env security policy`,
        "Config SecretRef",
      );
    }
    for (const blockedName of blocked) {
      expect(warningOutput).toContain(blockedName);
    }
    expect(warn.mock.calls.every(([, title]) => title === "Config SecretRef")).toBe(true);
  });

  it("does not include passEnv values for unused exec SecretRef providers", async () => {
    const plan = await buildNodePlan({
      env: isolatedPlanEnv({ OP_CONNECT_TOKEN: "op-connect-token" }),
      config: {
        secrets: {
          providers: {
            onepassword: { source: "exec", command: "/usr/bin/op", passEnv: ["OP_CONNECT_TOKEN"] },
          },
        },
      },
    });
    expect(plan.environment.OP_CONNECT_TOKEN).toBeUndefined();
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBeUndefined();
  });

  it("does not embed gateway auth SecretRef values into the service environment", async () => {
    const plan = await buildNodePlan({
      env: isolatedPlanEnv({ OPENCLAW_GATEWAY_TOKEN: "gateway-test-token" }),
      config: { gateway: { auth: { token: secretRef("OPENCLAW_GATEWAY_TOKEN") } } },
    });
    expect(plan.environment.OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBe("OPENCLAW_GATEWAY_TOKEN");
  });

  it("does not inline config env SecretRef values already backed by state-dir dotenv", async () => {
    await writeStateDirDotEnv("DISCORD_BOT_TOKEN=discord-dotenv-token\n", {
      stateDir: path.join(isolatedHome, ".openclaw"),
    });
    const plan = await buildNodePlan({
      env: isolatedPlanEnv({ DISCORD_BOT_TOKEN: "discord-shell-token" }),
      config: { channels: { discord: { token: secretRef("DISCORD_BOT_TOKEN") } } },
    });
    expect(plan.environment.DISCORD_BOT_TOKEN).toBeUndefined();
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBe("DISCORD_BOT_TOKEN");
  });

  it.each([
    { name: "UTF-16 dotenv text", platform: "linux", value: "dotenv\nkey", planned: undefined },
    { name: "the shell", platform: "linux", value: "shell-key", planned: "shell-key" },
    { name: "the installed service", platform: "win32", value: "dotenv\nkey", planned: "stored" },
  ] as const)("plans service keys from $name", async ({ platform, value, planned }) => {
    const keys = ["DISCORD_BOT_TOKEN", "OP_CONNECT_TOKEN", "ANTHROPIC_TOKEN", "OPENAI_API_KEY"];
    const storedKeys = platform === "win32" ? keys : [];
    const stateDir = path.join(isolatedHome, ".openclaw");
    fs.mkdirSync(stateDir, { recursive: true });
    const dotEnv = keys.map((key) => `${key}="dotenv\r\nkey"\r\n`).join("");
    fs.writeFileSync(path.join(stateDir, ".env"), dotEnv, "utf16le");
    const plan = await buildNodePlan({
      env: isolatedPlanEnv(Object.fromEntries(keys.map((key) => [key, value]))),
      existingEnvironment: Object.fromEntries(storedKeys.map((key) => [key, "stored"])),
      platform,
      config: {
        channels: { discord: { token: secretRef("DISCORD_BOT_TOKEN") } },
        secrets: {
          providers: {
            onepassword: { source: "exec", command: "/usr/bin/op", passEnv: ["OP_CONNECT_TOKEN"] },
          },
        },
      },
      authStore: {
        version: 1,
        profiles: {
          "anthropic:default": tokenProfile("anthropic", "ANTHROPIC_TOKEN"),
          "groq:default": apiKeyProfile("groq", secretRef("value", "exec", "onepassword")),
        },
      },
    });
    expect(keys.map((key) => plan.environment[key])).toEqual(keys.map(() => planned));
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toContain("DISCORD_BOT_TOKEN");
  });

  it.each(["linux", "darwin", "win32"] as const)(
    "merges only portable auth-profile env refs into the %s service environment",
    async (platform) => {
      mocks.loadAuthProfileStoreForSecretsRuntime.mockReturnValue({
        version: 1,
        profiles: {
          "node:default": tokenProfile("node", "NODE_OPTIONS"),
          "git:default": tokenProfile("git", "GIT_ASKPASS"),
          "broken:default": tokenProfile("broken", "BAD KEY"),
          "openai:default": apiKeyProfile("openai", secretRef("OPENAI_API_KEY")),
          "anthropic:default": tokenProfile("anthropic", "ANTHROPIC_TOKEN"),
          "missing:default": tokenProfile("missing", "MISSING_TOKEN"),
        },
      });
      const warn = vi.fn();
      const plan = await buildNodePlan({
        env: isolatedPlanEnv({
          NODE_OPTIONS: "--require ./pwn.js",
          GIT_ASKPASS: "/tmp/askpass.sh",
          OPENAI_API_KEY: "sk-openai-test", // pragma: allowlist secret
          ANTHROPIC_TOKEN: "ant-test-token",
        }),
        warn,
        platform,
      });
      expect(plan.environment.NODE_OPTIONS).toBeUndefined();
      expect(plan.environment.GIT_ASKPASS).toBeUndefined();
      expect(plan.environment["BAD KEY"]).toBeUndefined();
      expect(plan.environment.MISSING_TOKEN).toBeUndefined();
      expect(plan.environment.OPENAI_API_KEY).toBe("sk-openai-test");
      expect(plan.environment.ANTHROPIC_TOKEN).toBe("ant-test-token");
      expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBe(
        platform === "linux" ? "ANTHROPIC_TOKEN,MISSING_TOKEN,OPENAI_API_KEY" : undefined,
      );
      expect(plan.environmentValueSources?.OPENAI_API_KEY).toBe(
        platform === "linux" ? "file" : "inline",
      );
      expect(plan.environmentValueSources?.ANTHROPIC_TOKEN).toBe(
        platform === "linux" ? "file" : "inline",
      );
      expect(warn).toHaveBeenCalledWith(
        'Auth profile env ref "NODE_OPTIONS" blocked by host-env security policy',
        "Auth profile",
      );
      expect(warn).toHaveBeenCalledWith(
        'Auth profile env ref "GIT_ASKPASS" blocked by host-env security policy',
        "Auth profile",
      );
    },
  );
});

describe("buildGatewayInstallPlan — dotenv merge", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-plan-dotenv-"));
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it("retains active gateway auth and channel SecretRefs through real LaunchAgent regeneration", async () => {
    mockLaunchAgentPlanFixture();
    const existing = await readGeneratedLaunchAgentFixture({
      root: tmpDir,
      environment: {
        OPENCLAW_GATEWAY_AUTH_TOKEN: "gateway-existing-env-file-token",
        OLD_GATEWAY_AUTH_TOKEN: "stale-gateway-token",
        RETIRED_BOTTOKEN: "retired-channel-token",
        TELEGRAM_DEFAULT_BOTTOKEN: "telegram-existing-env-file-token",
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS:
          "OLD_GATEWAY_AUTH_TOKEN,OPENCLAW_GATEWAY_AUTH_TOKEN,RETIRED_BOTTOKEN,TELEGRAM_DEFAULT_BOTTOKEN",
      },
    });
    const plan = await buildNodePlan({
      env: { HOME: tmpDir },
      platform: "darwin",
      existingEnvironment: existing.environment,
      existingEnvironmentValueSources: existing.environmentValueSources,
      config: {
        gateway: { auth: { mode: "token", token: secretRef("OPENCLAW_GATEWAY_AUTH_TOKEN") } },
        channels: {
          telegram: { accounts: { default: { botToken: secretRef("TELEGRAM_DEFAULT_BOTTOKEN") } } },
        },
      } as unknown as OpenClawConfig,
    });
    expect(plan.environment.OPENCLAW_GATEWAY_AUTH_TOKEN).toBe("gateway-existing-env-file-token");
    expect(plan.environment.TELEGRAM_DEFAULT_BOTTOKEN).toBe("telegram-existing-env-file-token");
    expect(plan.environmentValueSources?.OPENCLAW_GATEWAY_AUTH_TOKEN).toBe("file");
    expect(plan.environmentValueSources?.TELEGRAM_DEFAULT_BOTTOKEN).toBe("file");
    expect(plan.environment.OLD_GATEWAY_AUTH_TOKEN).toBeUndefined();
    expect(plan.environment.RETIRED_BOTTOKEN).toBeUndefined();
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBe(
      "OPENCLAW_GATEWAY_AUTH_TOKEN,TELEGRAM_DEFAULT_BOTTOKEN",
    );
    const home = path.join(tmpDir, "rewritten-home");
    const stateDir = path.join(home, ".openclaw");
    const label = "ai.openclaw.gateway";
    mocks.assertNoSystemLaunchDaemonOwnership.mockResolvedValue(undefined);
    mocks.execLaunchctl.mockResolvedValue({ code: 1, stdout: "", stderr: "not loaded" });
    await stageLaunchAgent({
      env: { HOME: home, OPENCLAW_STATE_DIR: stateDir, OPENCLAW_LAUNCHD_LABEL: label },
      stdout: new Writable({ write: (_chunk, _encoding, callback) => callback() }),
      programArguments: plan.programArguments,
      workingDirectory: plan.workingDirectory,
      environment: plan.environment,
      environmentValueSources: plan.environmentValueSources,
    });
    const envFilePath = path.join(stateDir, "service-env", `${label}.env`);
    const wrapperPath = path.join(stateDir, "service-env", `${label}-env-wrapper.sh`);
    const plistPath = path.join(home, "Library", "LaunchAgents", `${label}.plist`);
    const [envFile, plist, envStat, wrapperStat, plistStat] = await Promise.all([
      fs.promises.readFile(envFilePath, "utf8"),
      fs.promises.readFile(plistPath, "utf8"),
      fs.promises.stat(envFilePath),
      fs.promises.stat(wrapperPath),
      fs.promises.stat(plistPath),
    ]);
    expect(envStat.mode & 0o777).toBe(0o600);
    expect(wrapperStat.mode & 0o777).toBe(0o700);
    expect(plistStat.mode & 0o777).toBe(0o644);
    expect(envFile).toContain(
      "export OPENCLAW_GATEWAY_AUTH_TOKEN='gateway-existing-env-file-token'",
    );
    expect(envFile).toContain(
      "export TELEGRAM_DEFAULT_BOTTOKEN='telegram-existing-env-file-token'",
    );
    expect(envFile).not.toContain("OLD_GATEWAY_AUTH_TOKEN");
    expect(envFile).not.toContain("RETIRED_BOTTOKEN");
    expect(plist).not.toContain("OPENCLAW_GATEWAY_AUTH_TOKEN");
    expect(plist).not.toContain("TELEGRAM_DEFAULT_BOTTOKEN");
    expect(plist).not.toContain("gateway-existing-env-file-token");
    expect(plist).not.toContain("telegram-existing-env-file-token");
    const rewritten = await readLaunchAgentProgramArgumentsFromFile(plistPath, {
      expectedEnvironmentWrapperPath: wrapperPath,
      expectedEnvironmentFilePath: envFilePath,
      generatedEnvironmentLabel: label,
    });
    expect(rewritten?.environment?.OPENCLAW_GATEWAY_AUTH_TOKEN).toBe(
      "gateway-existing-env-file-token",
    );
    expect(rewritten?.environment?.TELEGRAM_DEFAULT_BOTTOKEN).toBe(
      "telegram-existing-env-file-token",
    );
    expect(rewritten?.environmentValueSources?.OPENCLAW_GATEWAY_AUTH_TOKEN).toBe("file");
  });

  const tokenKey = "OPENCLAW_GATEWAY_TOKEN";
  const authTokenKey = "OPENCLAW_GATEWAY_AUTH_TOKEN";
  const gatewayAuthPersistenceCases = [
    ["darwin", "token", tokenKey, "inline", "process-secret", "existing-secret"],
    ["win32", "token", authTokenKey, "file", undefined, undefined],
    ["linux", "password", authTokenKey, "file", undefined, undefined],
  ] as const;
  it.each(gatewayAuthPersistenceCases)(
    "preserves %s gateway auth (%s, %s, %s)",
    async (platform, mode, key, source, processValue, expectedValue) => {
      mockLaunchAgentPlanFixture();
      const plan = await buildNodePlan({
        env: { HOME: tmpDir, ...(processValue ? { [key]: processValue } : {}) },
        platform,
        existingEnvironment: {
          [key]: "existing-secret",
          ...(source === "file" ? { OPENCLAW_SERVICE_MANAGED_ENV_KEYS: key } : {}),
        },
        existingEnvironmentValueSources: { [key]: source },
        config: {
          gateway: {
            auth: {
              mode,
              token: secretRef(key),
              ...(mode === "password" ? { password: "configured-active-secret" } : {}),
            },
          },
        },
      });
      expect(plan.environment[key]).toBe(expectedValue);
      expect(plan.environmentValueSources?.[key]).toBe(expectedValue ? "file" : undefined);
      expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBe(
        mode === "token" ? key : undefined,
      );
    },
  );

  it("drops legacy inline env values when the key is now managed by .env", async () => {
    await writeStateDirDotEnv("TAVILY_API_KEY=fresh-dotenv-value\n", {
      stateDir: path.join(tmpDir, ".openclaw"),
    });
    mockNodeGatewayPlanFixture({
      serviceEnvironment: { HOME: "/from-service", OPENCLAW_PORT: "3000" },
    });
    const plan = await buildNodePlan({
      env: { HOME: tmpDir },
      existingEnvironment: {
        TAVILY_API_KEY: "old-inline-value",
        CUSTOM_TOOL_HOME: "/Users/test/.custom-tool",
      },
    });
    expect(plan.environment.TAVILY_API_KEY).toBeUndefined();
    expect(plan.environment.OPENCLAW_SERVICE_MANAGED_ENV_KEYS).toBe("TAVILY_API_KEY");
    expect(plan.environment.CUSTOM_TOOL_HOME).toBe("/Users/test/.custom-tool");
  });

  it("preserves Windows startup tracing while regenerating managed service values", async () => {
    mockNodeGatewayPlanFixture({ serviceEnvironment: { OPENCLAW_GATEWAY_PORT: "3000" } });
    const plan = await buildNodePlan({
      env: { HOME: tmpDir },
      platform: "win32",
      existingEnvironment: {
        OPENCLAW_GATEWAY_STARTUP_TRACE: "1",
        OPENCLAW_CONFIG_READONLY: "1",
        OPENCLAW_CONFIG_READONLY_NOTICE: "Edit the deployment.",
        OPENCLAW_GATEWAY_PORT: "18789",
        OPENCLAW_GATEWAY_RESTART_TRACE: "1",
        CUSTOM_TOOL_HOME: "/custom-tool",
      },
    });
    expect(plan.environment.OPENCLAW_GATEWAY_STARTUP_TRACE).toBe("1");
    expect(plan.environment.OPENCLAW_CONFIG_READONLY).toBe("1");
    expect(plan.environment.OPENCLAW_CONFIG_READONLY_NOTICE).toBe("Edit the deployment.");
    expect(plan.environment.OPENCLAW_GATEWAY_PORT).toBe("3000");
    expect(plan.environment.OPENCLAW_GATEWAY_RESTART_TRACE).toBeUndefined();
    expect(plan.environment.CUSTOM_TOOL_HOME).toBe("/custom-tool");
  });
});

it("returns platform-specific gateway install hints", () => {
  expect(gatewayInstallErrorHint("win32")).toContain("Startup-folder login item");
  expect(gatewayInstallErrorHint("win32")).toContain("elevated PowerShell");
  expect(gatewayInstallErrorHint("linux")).toMatch(
    /openclaw( --profile isolated)? gateway install/,
  );
});
