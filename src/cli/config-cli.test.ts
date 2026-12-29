import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createPluginPackagingConfigIssues,
  createTestConfigSnapshot,
} from "../commands/test-runtime-config-helpers.js";
import { ConfigMutationConflictError } from "../config/mutation-conflict.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.js";
import {
  createPluginManifestRecordFixture as createPluginManifestRecord,
  createPluginMetadataSnapshotFixture as createPluginMetadataSnapshot,
} from "../plugins/plugin-metadata.test-support.js";
import { expectNoCalls, mockCall } from "../test-utils/mock-call-assertions.js";
import { configCliMutationRejectionCases } from "./config-cli-rejections.test-support.js";
import { registerConfigJsonOutputTests } from "./config-cli.json-output.test-support.js";
import { registerConfigMutationSchemaTests } from "./config-cli.mutation-schema.test-support.js";
import {
  readConfigCliSnapshotWithMetadata,
  replaceConfigCliSnapshot,
  type ConfigCliSnapshotReader,
  type ConfigCliWriter,
} from "./config-cli.snapshot.test-support.js";
import type { ConfigSetDryRunResult } from "./config-set-dryrun.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";
import { getMockCallOutput } from "./test-runtime-capture.js";

const { defaultRuntime, resetRuntimeCapture, mockRuntimeModule } = await vi.hoisted(async () => {
  const runtimeHelpers = await import("./test-runtime-capture.js");
  return {
    ...runtimeHelpers.createCliRuntimeCapture(),
    mockRuntimeModule: runtimeHelpers.mockRuntimeModule,
  };
});

const mockReadConfigFileSnapshot = vi.fn<ConfigCliSnapshotReader>();
const mockWriteConfigFile = vi.fn<ConfigCliWriter>(async () => {});
const mockResolveSecretRefValue = vi.fn();
const mockCheckTouchedTextModelRefs = vi.fn();

// mock-isolation: Process-level ownership is covered by config-state-owner.process.test.ts.
vi.mock("./local-state-owner.js", () => ({
  runWithLocalStateOwner: ({ runLocal }: { runLocal: () => Promise<void> }) => runLocal(),
}));

const mockReadBestEffortRuntimeConfigSchema = vi.fn();
const mockLoadPluginMetadataSnapshot = vi.fn((_configForTest: unknown) =>
  createPluginMetadataSnapshot(),
);
const mockLoadChannelSecretContractApi = vi.hoisted(() =>
  vi.fn(({ channelId }: { channelId: string }) => {
    const fields: Record<string, readonly string[]> = {
      discord: ["token"],
      slack: ["appToken", "botToken"],
      telegram: ["botToken"],
    };
    return {
      secretTargetRegistryEntries: [
        ...(fields[channelId] ?? []).map((field) => {
          const pathPattern = `channels.${channelId}.${field}`;
          return {
            id: pathPattern,
            targetType: pathPattern,
            configFile: "openclaw.json" as const,
            pathPattern,
            secretShape: "secret_input" as const,
            expectedResolvedValue: "string" as const,
            includeInPlan: true,
            includeInConfigure: true,
            includeInAudit: true,
          };
        }),
        ...(channelId === "discord"
          ? [
              {
                id: "channels.discord.accounts[].token",
                targetType: "channels.discord.accounts[].token",
                configFile: "openclaw.json" as const,
                pathPattern: "channels.discord.accounts[].token",
                refPathPattern: "channels.discord.accounts[].tokenRef",
                secretShape: "sibling_ref" as const,
                expectedResolvedValue: "string" as const,
                includeInPlan: true,
                includeInConfigure: true,
                includeInAudit: true,
              },
            ]
          : []),
      ],
    };
  }),
);

// mock-isolation: Exercise CLI mutations against synthetic snapshots without filesystem persistence.
vi.mock("../config/config.js", () => ({
  readConfigFileSnapshot: (...args: Parameters<typeof mockReadConfigFileSnapshot>) =>
    mockReadConfigFileSnapshot(...args),
  readConfigFileSnapshotWithPluginMetadata: async (
    ...args: Parameters<typeof mockReadConfigFileSnapshot>
  ) => readConfigCliSnapshotWithMetadata(mockReadConfigFileSnapshot, ...args),
  readConfigFileSnapshotForWrite: async () => ({
    snapshot: await mockReadConfigFileSnapshot(),
    writeOptions: {},
  }),
  writeConfigFile: (...args: Parameters<ConfigCliWriter>) => mockWriteConfigFile(...args),
  replaceConfigFile: (params: Parameters<typeof replaceConfigCliSnapshot>[1]) =>
    replaceConfigCliSnapshot(mockWriteConfigFile, params),
}));

vi.mock("../secrets/resolve.js", () => ({
  resolveSecretRefValue: (...args: unknown[]) => mockResolveSecretRefValue(...args),
}));

vi.mock("../config/runtime-schema.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/runtime-schema.js")>()),
  readBestEffortRuntimeConfigSchema: (...args: unknown[]) =>
    mockReadBestEffortRuntimeConfigSchema(...args),
}));

vi.mock("./config-model-validation.js", () => ({
  checkTouchedTextModelRefs: (...args: unknown[]) => mockCheckTouchedTextModelRefs(...args),
}));

// mock-isolation: CLI output tests use fixed policy; Gateway reload tests cover policy decisions.
vi.mock("../gateway/config-reload-plan.js", () => ({
  buildGatewayReloadPlan: (changedPaths: string[]) => {
    const hotReasons = changedPaths.filter(
      (changedPath) =>
        changedPath.startsWith("agents.entries.") ||
        changedPath.startsWith("agents.defaults.models.") ||
        changedPath.startsWith("models.") ||
        changedPath === "plugins" ||
        changedPath.startsWith("plugins."),
    );
    const noopPaths = changedPaths.filter(
      (changedPath) =>
        changedPath.startsWith("gateway.reload.") ||
        changedPath.startsWith("gateway.remote.") ||
        changedPath === "ui.seamColor",
    );
    const restartReasons = changedPaths.filter(
      (changedPath) => !hotReasons.includes(changedPath) && !noopPaths.includes(changedPath),
    );
    return {
      changedPaths,
      restartGateway: restartReasons.length > 0,
      restartReasons,
      hotReasons,
      reloadHooks: false,
      restartGmailWatcher: false,
      restartCron: false,
      reloadPlugins: false,
      restartChannels: new Set(),
      disposeMcpRuntimes: false,
      reconcileTailscaleSandbox: false,
      noopPaths,
    };
  },
}));

vi.mock("../plugins/plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-metadata-snapshot.js")>()),
  loadPluginMetadataSnapshot: (config: unknown) => mockLoadPluginMetadataSnapshot(config),
  resolvePluginMetadataSnapshot: (params: { config?: unknown }) =>
    mockLoadPluginMetadataSnapshot(params.config),
}));

vi.mock("../plugins/bundled-plugin-metadata.js", () => ({
  listBundledPluginMetadata: () => [],
}));

vi.mock("../secrets/channel-contract-api.js", () => ({
  loadChannelSecretContractApi: mockLoadChannelSecretContractApi,
  loadChannelSecretContractApiForRecord: () => undefined,
}));

const mockLog = defaultRuntime.log;
const mockWriteStdout = defaultRuntime.writeStdout;
const mockError = defaultRuntime.error;
const mockExit = defaultRuntime.exit;

vi.mock("../runtime.js", async () => {
  return mockRuntimeModule(
    () => vi.importActual<typeof import("../runtime.js")>("../runtime.js"),
    defaultRuntime,
  );
});

function buildSnapshot(params: {
  resolved: OpenClawConfig;
  config: OpenClawConfig;
}): ConfigFileSnapshot {
  return {
    ...createTestConfigSnapshot(params.resolved, params.config),
    raw: JSON.stringify(params.resolved),
    parsed: params.resolved,
  };
}

function setSnapshot(resolved: OpenClawConfig, config: OpenClawConfig = resolved) {
  mockReadConfigFileSnapshot.mockResolvedValue(buildSnapshot({ resolved, config }));
}

function setGatewaySnapshot(secrets?: OpenClawConfig["secrets"]): void {
  const resolved: OpenClawConfig = {
    gateway: { port: 18789 },
    ...(secrets ? { secrets } : {}),
  };
  setSnapshot(resolved);
}

function setSnapshotOnce(snapshot: ConfigFileSnapshot) {
  mockReadConfigFileSnapshot.mockResolvedValueOnce(snapshot);
}

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function writeTempJson5File(prefix: string, value: unknown): string {
  const pathname = path.join(tempDirs.make(prefix), "patch.json5");
  fs.writeFileSync(pathname, JSON.stringify(value), "utf8");
  return pathname;
}

function writeSecurePluginEntrypoint(pathname: string, contents: string): void {
  fs.writeFileSync(pathname, contents, "utf8");
  fs.chmodSync(pathname, 0o644);
}

function withRuntimeDefaults(resolved: OpenClawConfig): OpenClawConfig {
  return {
    ...resolved,
    agents: {
      ...resolved.agents,
      defaults: {
        model: "gpt-5.4",
      } as never,
    } as never,
  };
}

function makeInvalidSnapshot(params: {
  issues: ConfigFileSnapshot["issues"];
  warnings?: ConfigFileSnapshot["warnings"];
}): ConfigFileSnapshot {
  return {
    ...buildSnapshot({ resolved: {}, config: {} }),
    path: "/tmp/custom-openclaw.json",
    valid: false,
    warnings: [],
    ...params,
  };
}

function parseLastLogPayload(): unknown {
  const raw = mockCall(mockLog, -1)[0];
  expect(typeof raw).toBe("string");
  return JSON.parse(String(raw)) as unknown;
}

async function runValidateJsonAndGetPayload() {
  await expect(runConfigCommand(["config", "validate", "--json"])).rejects.toThrow(ExitError);
  const raw = mockCall(mockLog)[0];
  expect(typeof raw).toBe("string");
  return JSON.parse(String(raw)) as {
    valid: boolean;
    path: string;
    issues: Array<{
      path: string;
      message: string;
      allowedValues?: string[];
      allowedValuesHiddenCount?: number;
    }>;
  };
}

function firstWrittenConfig(): OpenClawConfig {
  const written = mockCall(mockWriteConfigFile)[0];
  if (!written) {
    throw new Error("expected written config");
  }
  return written as OpenClawConfig;
}

function firstWriteConfigOptions(): Parameters<ConfigCliWriter>[1] {
  return mockWriteConfigFile.mock.calls[0]?.[1];
}

function requireWriteOptions(): NonNullable<Parameters<ConfigCliWriter>[1]> {
  const options = firstWriteConfigOptions();
  if (!options) {
    throw new Error("expected write options");
  }
  return options;
}

function expectLogIncludes(text: string) {
  expect(getMockCallOutput(mockLog)).toContain(text);
}

function expectLogExcludes(text: string) {
  expect(getMockCallOutput(mockLog)).not.toContain(text);
}

function expectErrorIncludes(text: string) {
  expect(getMockCallOutput(mockError)).toContain(text);
}

const requireRecord = createRequireRecord("record", "expected-label-object");

function requireResolveSecretRefCall(index: number): [unknown, unknown] {
  const call = mockResolveSecretRefValue.mock.calls[index];
  if (!call) {
    throw new Error(`expected SecretRef resolver call ${index}`);
  }
  return call as [unknown, unknown];
}

let registerConfigCli: typeof import("./config-cli.js").registerConfigCli;
let sharedProgram: Command;

async function runConfigCommand(args: string[]) {
  await sharedProgram.parseAsync(args, { from: "user" });
}

function runConfigSet(...args: string[]) {
  return runConfigCommand(["config", "set", ...args]);
}

function runConfigPatch(file: string, ...args: string[]) {
  return runConfigCommand(["config", "patch", "--file", file, ...args]);
}

function runDiscordRef(provider: string, source: string, id: string, ...options: string[]) {
  return runConfigSet(
    "channels.discord.token",
    "--ref-provider",
    provider,
    "--ref-source",
    source,
    "--ref-id",
    id,
    ...options,
  );
}

let ExitError: new (code: number, message?: string) => Error;

describe("config cli", () => {
  beforeAll(async () => {
    ({ registerConfigCli } = await import("./config-cli.js"));
    sharedProgram = new Command();
    sharedProgram.exitOverride();
    registerConfigCli(sharedProgram);
    const actual = await vi.importActual<typeof import("../runtime.js")>("../runtime.js");
    ExitError = actual.ExitError;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadConfigFileSnapshot.mockReset();
    mockReadConfigFileSnapshot.mockResolvedValue(buildSnapshot({ resolved: {}, config: {} }));
    resetRuntimeCapture();
    mockLoadPluginMetadataSnapshot.mockReturnValue(createPluginMetadataSnapshot());
    mockReadBestEffortRuntimeConfigSchema.mockResolvedValue({
      schema: {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        properties: {
          channels: {
            type: "object",
            properties: {
              telegram: {
                type: "object",
                properties: {
                  token: { type: "string" },
                },
              },
            },
          },
          plugins: {
            type: "object",
            properties: {
              entries: {
                type: "object",
              },
            },
          },
        },
      },
      uiHints: {},
      version: "test",
      generatedAt: "2026-03-25T00:00:00.000Z",
    });
    mockExit.mockImplementation((code: number) => {
      const errorMessages = mockError.mock.calls.map((call) => call.join(" ")).join("; ");
      throw new ExitError(code, errorMessages || undefined);
    });
    mockResolveSecretRefValue.mockResolvedValue("resolved-secret");
    mockCheckTouchedTextModelRefs.mockResolvedValue({ refsChecked: 0, refsTotal: 0, errors: [] });
  });

  registerConfigMutationSchemaTests({
    runConfigCommand,
    runConfigSet,
    setSnapshot,
    firstWrittenConfig,
    writeTempJson5File,
    mockReadBestEffortRuntimeConfigSchema,
    mockWriteConfigFile,
  });

  describe("config mutations", () => {
    it.each([
      {
        name: "plugin install records",
        args: [
          "set",
          'plugins.installs["openclaw-web-search"].spec',
          '"@ollama/openclaw-web-search@0.2.2"',
          "--strict-json",
          "--dry-run",
        ],
        messages: ["openclaw plugins install <spec>", "openclaw plugins update <plugin-id>"],
      },
      {
        name: "direct managed metadata (#80849)",
        args: ["set", "meta.lastTouchedVersion", "BOGUS-NOT-A-VERSION", "--dry-run"],
        messages: ["meta.lastTouchedVersion", "auto-managed"],
      },
      {
        name: "merged managed metadata (#80849)",
        args: [
          "set",
          "meta",
          '{"lastTouchedVersion":"BOGUS-NOT-A-VERSION"}',
          "--strict-json",
          "--merge",
          "--dry-run",
        ],
        messages: ["meta.lastTouchedVersion", "auto-managed"],
      },
    ])("rejects mutations of $name", async ({ args, messages }) => {
      await expect(runConfigCommand(["config", ...args])).rejects.toThrow(ExitError);
      expect(mockWriteConfigFile).not.toHaveBeenCalled();
      messages.forEach(expectErrorIncludes);
    });

    it("does not auto-managed-reject parent meta merges that leave the managed children alone (#80849)", async () => {
      setSnapshot({}, {});
      try {
        await runConfigSet("meta", '{"unrelated":"x"}', "--strict-json", "--merge", "--dry-run");
      } catch {}
      const errorMessages = getMockCallOutput(mockError);
      expect(errorMessages).not.toContain("auto-managed");
    });

    it.each([
      {
        name: "a mode assignment",
        before: { mode: "token", token: "token-drop", password: "password-keep" }, // pragma: allowlist secret
        args: ["gateway.auth.mode", "password"],
        after: { mode: "password", password: "password-keep" }, // pragma: allowlist secret
        removed: "token",
      },
      {
        name: "the final batch result",
        before: { mode: "password", token: "token-keep", password: "password-drop" }, // pragma: allowlist secret
        args: [
          "--batch-json",
          '[{"path":"gateway.auth.password","value":"password-updated"},{"path":"gateway.auth.mode","value":"token"}]',
        ],
        after: { mode: "token", token: "token-keep" },
        removed: "password",
      },
    ] as const)(
      "cleans up inactive gateway credentials from $name",
      async ({ before, args, after, removed }) => {
        const resolved: OpenClawConfig = {
          gateway: { auth: before },
        };
        setSnapshot(resolved);
        await runConfigSet(...args);
        expect(mockWriteConfigFile).toHaveBeenCalledTimes(1);
        expect(firstWrittenConfig().gateway?.auth).toEqual(after);
        expectLogIncludes(
          `Removed inactive gateway.auth.${removed} for gateway.auth.mode=${after.mode}`,
        );
      },
    );

    it("rejects protected model map replacement unless explicitly requested", async () => {
      const resolved: OpenClawConfig = {
        agents: {
          defaults: {
            models: {
              "openai/gpt-5.4": { alias: "GPT" },
              "anthropic/claude-sonnet-4-6": { alias: "Sonnet" },
            },
          },
        },
      };
      setSnapshot(resolved);

      await expect(
        runConfigSet("agents.defaults.models", '{"openai/gpt-5.4":{}}', "--strict-json"),
      ).rejects.toThrow(ExitError);
      expectErrorIncludes("Refusing to replace agents.defaults.models");
      expectErrorIncludes(
        "Use --merge to merge object values or --replace to replace intentionally.",
      );
      expect(mockWriteConfigFile).not.toHaveBeenCalled();
    });

    it("rejects an absent expectation when a SecretRef redirects away from the caller path", async () => {
      const existingValue = "caller-value-present";
      const refId = "REDIRECTED_REF_ID";
      const resolved = {
        channels: { discord: { accounts: [{ token: existingValue }] } },
      } as unknown as OpenClawConfig;
      setSnapshot(resolved);

      await expect(
        runConfigSet(
          "channels.discord.accounts[0].token",
          "--ref-provider",
          "default",
          "--ref-source",
          "env",
          "--ref-id",
          refId,
          "--expect-current-absent",
        ),
      ).rejects.toMatchObject({ name: "ExitError", code: 1 });

      expect(mockWriteConfigFile).not.toHaveBeenCalled();
      expectErrorIncludes("conditional config set requires a direct, non-redirected config path");
      const output = JSON.stringify([...mockLog.mock.calls, ...mockError.mock.calls]);
      expect(output).not.toContain(existingValue);
      expect(output).not.toContain(refId);
    });
  });

  describe("config get", () => {
    it.each([
      {
        path: "gateway.__proto__.token",
        error: "Invalid path segment: __proto__",
        invalidConfig: false,
      },
      {
        path: "gateway.port",
        error: "OpenClaw config is invalid",
        invalidConfig: true,
      },
    ])(
      "returns a JSON error for $path (invalid config=$invalidConfig)",
      async ({ path: configPath, error, invalidConfig }) => {
        const issues = [{ path: "gateway.bind", message: "Invalid enum value" }];
        if (invalidConfig) {
          setSnapshotOnce(makeInvalidSnapshot({ issues }));
        }
        await expect(runConfigCommand(["config", "get", configPath, "--json"])).rejects.toThrow(
          ExitError,
        );

        if (invalidConfig) {
          expect(mockReadConfigFileSnapshot.mock.calls.at(-1)?.[0]?.observe).toBe(false);
        } else {
          expect(mockReadConfigFileSnapshot).not.toHaveBeenCalled();
        }
        expectNoCalls(mockWriteStdout, mockError);
        expect(parseLastLogPayload()).toMatchObject({
          ok: false,
          error: {
            type: "cli_error",
            message: expect.stringContaining(error),
          },
          ...(invalidConfig ? { issues } : {}),
        });
      },
    );
  });

  describe("config validate", () => {
    it("lists and counts unknown settings without splitting a grouped issue", async () => {
      const gateway = { port: 18789, "a,b": true, 'say"hi': false, "old.mode": 1 };
      const config = { gateway, oldSetting: 1 };
      setSnapshot(config);
      await expect(runConfigCommand(["config", "validate"])).rejects.toThrow(ExitError);
      expectErrorIncludes(
        '  openclaw.json:1 — gateway: 3 unknown settings\n    "a,b"\n    "say\\"hi"\n    "old.mode"',
      );
      expectErrorIncludes('  Top level: 1 unknown setting\n    "oldSetting"');

      expect(await runValidateJsonAndGetPayload()).toMatchObject({
        valid: false,
        issues: [
          {
            path: "gateway",
            message: expect.stringContaining("Unrecognized keys"),
            code: "unrecognized_keys",
            keys: ["a,b", 'say"hi', "old.mode"],
            file: "/tmp/openclaw.json",
            line: 1,
          },
          { path: "<root>", code: "unrecognized_keys", keys: ["oldSetting"] },
        ],
      });
    });

    it.each([
      ["default", "", "openclaw --profile default"],
      ["alt", "", "openclaw --profile alt"],
      ["dev", "", "openclaw --profile dev"],
      ["default", "demo", "openclaw --container demo"],
      ["", "", "openclaw"],
    ])(
      "scopes all text and JSON repair commands to profile %s and container %s",
      async (profile, container, cli) => {
        vi.stubEnv("OPENCLAW_PROFILE", profile);
        vi.stubEnv("OPENCLAW_CONTAINER_HINT", container);
        try {
          setSnapshot({
            tools: { exec: { mode: "allowlist", ask: "on-miss" } },
            mcp: { servers: { docs: { command: "echo", disabled: true } } },
          });
          await expect(runConfigCommand(["config", "validate"])).rejects.toThrow(ExitError);
          const payload = await runValidateJsonAndGetPayload();
          const repair = `${cli} doctor --fix`;
          for (const output of [getMockCallOutput(mockError), JSON.stringify(payload)]) {
            expect(output).toContain("tools.exec.mode");
            expect(output).toContain("mcp.servers.docs.disabled");
            expect(output.match(/openclaw [^"`\n]*?doctor --fix/gu)).toEqual([
              repair,
              repair,
              repair,
            ]);
          }
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    it.each([
      ["--profile default", "openclaw --profile default", ".openclaw"],
      ["--profile work", "openclaw --profile work", ".openclaw-work"],
      ["--dev", "openclaw --profile dev", ".openclaw-dev"],
    ])(
      "keeps the selected profile in repair and rerun hints (%s) and reruns the same profile when copied",
      async (profileFlag, cli, stateDirName) => {
        const home = tempDirs.make("openclaw-validate-profile-rerun-");
        setSnapshotOnce(
          makeInvalidSnapshot({ issues: [{ path: "gateway.mode", message: "Invalid" }] }),
        );
        vi.stubEnv("HOME", home);
        vi.stubEnv("OPENCLAW_HOME", home);
        vi.stubEnv("OPENCLAW_PROFILE", "work");
        vi.stubEnv("OPENCLAW_STATE_DIR", "");
        vi.stubEnv("OPENCLAW_CONFIG_PATH", "");
        vi.stubEnv("OPENCLAW_CONTAINER_HINT", "");
        vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
        let output = "";
        try {
          const initial = parseCliProfileArgs(["node", "openclaw", ...profileFlag.split(" ")]);
          if (!initial.ok || !initial.profile) {
            throw new Error("expected initial profile selector");
          }
          applyCliProfileEnv({ profile: initial.profile });
          await expect(runConfigCommand(["config", "validate"])).rejects.toThrow(ExitError);
          expectErrorIncludes(
            `Run \`${cli} doctor --fix\` to repair, or fix the keys above manually.`,
          );
          expectErrorIncludes(
            `Run ${cli} config schema to inspect supported settings and values, then rerun ${cli} config validate.`,
          );
          output = getMockCallOutput(mockError);
        } finally {
          vi.unstubAllEnvs();
        }

        const rerun =
          output
            .split("then rerun ")[1]
            ?.replace(/\.$/u, "")
            .replace(/^openclaw\s+/u, "")
            .split(/\s+/) ?? [];
        const parsed = parseCliProfileArgs(["node", "openclaw", ...rerun]);
        if (!parsed.ok || !parsed.profile) {
          throw new Error("expected rerun profile selector");
        }
        vi.stubEnv("HOME", home);
        vi.stubEnv("OPENCLAW_PROFILE", "work");
        vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw-work"));
        vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(home, ".openclaw-work", "openclaw.json"));
        vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
        try {
          applyCliProfileEnv({ profile: parsed.profile });
          expect(process.env.OPENCLAW_STATE_DIR).toBe(path.join(home, stateDirName));
          expect(process.env.OPENCLAW_CONFIG_PATH).toBe(
            path.join(home, stateDirName, "openclaw.json"),
          );
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    it("prints warnings while still reporting a valid config", async () => {
      setSnapshotOnce({
        ...buildSnapshot({ resolved: {}, config: {} }),
        warnings: [
          {
            path: "channels.mattermost.allowFrom",
            message:
              'channels.mattermost.dmPolicy="open" but channels.mattermost.allowFrom does not include "*"; all DMs will be dropped.',
          },
        ],
      });

      await runConfigCommand(["config", "validate"]);

      expectNoCalls(mockExit, mockError);
      expectLogIncludes("Config valid:");
      expectLogIncludes("channels.mattermost.allowFrom");
      expectLogIncludes("all DMs will be dropped");
    });

    it.each([
      {
        name: "plugin packaging compiled-output failures",
        snapshot: () => makeInvalidSnapshot(createPluginPackagingConfigIssues()),
        messages: [
          "plugin not found: source-only-pack",
          "This is a plugin packaging issue, not a local config problem.",
          "disable/uninstall the plugin",
        ],
        excludes: ["openclaw doctor --fix"],
      },
      {
        name: "a missing config file",
        snapshot: () => ({
          ...buildSnapshot({ resolved: {}, config: {} }),
          exists: false,
          raw: null,
        }),
        messages: ["Config file not found:"],
        excludes: [],
      },
    ])(
      "reports actionable validation errors for $name",
      async ({ snapshot, messages, excludes }) => {
        setSnapshotOnce(snapshot());

        await expect(runConfigCommand(["config", "validate"])).rejects.toThrow(ExitError);
        messages.forEach(expectErrorIncludes);
        for (const text of excludes) {
          expect(getMockCallOutput(mockError)).not.toContain(text);
        }
        expect(mockLog).not.toHaveBeenCalled();
      },
    );

    it.skipIf(process.platform === "win32")(
      "reports exec provider command-path errors in --json validate output",
      async () => {
        const root = tempDirs.make("openclaw-config-validate-json-link-");
        const symlinkPath = path.join(root, "node-link");
        fs.symlinkSync(process.execPath, symlinkPath);
        setGatewaySnapshot({
          providers: {
            execmain: {
              source: "exec",
              command: symlinkPath,
            },
          },
        });

        const payload = await runValidateJsonAndGetPayload();
        expect(payload).toMatchObject({
          ok: false,
          error: {
            type: "cli_error",
            message: expect.stringContaining("OpenClaw config is invalid"),
          },
          valid: false,
          path: "/tmp/openclaw.json",
          issues: [
            {
              path: "secrets.providers.execmain.command",
              message: expect.stringContaining("must not be a symlink"),
            },
          ],
        });
        expect(mockError).not.toHaveBeenCalled();
      },
    );
  });

  describe("config schema", () => {
    it("prints the supplied schema with the config schema marker", async () => {
      const schema = { type: "object", properties: { fixture: { type: "string" } } };
      mockReadBestEffortRuntimeConfigSchema.mockResolvedValueOnce({ schema });
      await runConfigCommand(["config", "schema", "--json"]);
      expect(defaultRuntime.writeJson).toHaveBeenCalledTimes(1);
      expect(parseLastLogPayload()).toEqual({
        type: "object",
        properties: {
          $schema: { type: "string" },
          fixture: { type: "string" },
        },
      });
      expect(schema.properties).not.toHaveProperty("$schema");
      expectNoCalls(mockExit, mockError);
    });
  });

  registerConfigJsonOutputTests(() => ({
    runConfigCommand,
    mockReadConfigFileSnapshot,
    mockWriteConfigFile,
    mockLog,
    parseLastLogPayload,
    expectErrorIncludes,
    ExitError,
  }));

  describe("config set builders and dry-run", () => {
    it("writes array-indexed sibling SecretRefs to their registered ref path in batch mode", async () => {
      const resolved = {
        channels: { discord: { accounts: [{ token: "existing-token" }] } },
      } as unknown as OpenClawConfig;
      const ref = { source: "env", provider: "default", id: "DISCORD_ACCOUNT_TOKEN" };
      const configPath = "channels.discord.accounts[0].token";
      setSnapshot(resolved);

      await runConfigSet("--batch-json", JSON.stringify([{ path: configPath, value: ref }]));

      expect(mockWriteConfigFile).toHaveBeenCalledTimes(1);
      const written = firstWrittenConfig() as {
        channels?: { discord?: { accounts?: Array<{ token?: unknown; tokenRef?: unknown }> } };
      };
      expect(written.channels?.discord?.accounts?.[0]).toEqual({
        token: "existing-token",
        tokenRef: ref,
      });
      expect(requireWriteOptions().explicitSetPaths).toEqual([
        ["channels", "discord", "accounts", "0", "tokenRef"],
      ]);
    });

    it("keeps a quoted numeric record key distinct from an array-indexed secret target", async () => {
      const resolved = {
        channels: { discord: { accounts: { "0": { token: "existing-token" } } } },
      } as unknown as OpenClawConfig;
      const ref = { source: "env", provider: "default", id: "DISCORD_ACCOUNT_TOKEN" };
      setSnapshot(resolved);

      await runConfigSet(
        'channels.discord.accounts["0"].token',
        "--ref-provider",
        ref.provider,
        "--ref-source",
        ref.source,
        "--ref-id",
        ref.id,
      );

      const written = firstWrittenConfig() as {
        channels?: { discord?: { accounts?: Record<string, { token?: unknown }> } };
      };
      expect(written.channels?.discord?.accounts?.["0"]).toEqual({ token: ref });
      expect(requireWriteOptions().explicitSetPaths).toEqual([
        ["channels", "discord", "accounts", "0", "token"],
      ]);
    });

    it("rejects unsupported parent-object SecretRefs", async () => {
      setGatewaySnapshot();
      await expect(
        runConfigSet(
          "hooks",
          '{"token":{"source":"env","provider":"default","id":"HOOK_TOKEN"}}',
          "--strict-json",
        ),
      ).rejects.toThrow(ExitError);
      expectErrorIncludes("Config policy validation failed: unsupported SecretRef usage");
      expectErrorIncludes("hooks.token");
      expect(mockWriteConfigFile).not.toHaveBeenCalled();
    });

    it("supports provider builder mode under secrets.providers.<alias>", async () => {
      setGatewaySnapshot();

      await runConfigSet(
        "secrets.providers.vaultfile",
        "--provider-source",
        "file",
        "--provider-path",
        "/tmp/vault.json",
        "--provider-mode",
        "json",
      );

      expect(mockWriteConfigFile).toHaveBeenCalledTimes(1);
      const written = firstWrittenConfig();
      expect(written.secrets?.providers?.vaultfile).toEqual({
        source: "file",
        path: "/tmp/vault.json",
        mode: "json",
      });
    });

    it("preserves normal provider env keys and literal values", async () => {
      setGatewaySnapshot();
      const command = path.join(tempDirs.make("openclaw-config-provider-env-"), "resolver");
      writeSecurePluginEntrypoint(command, "// Fixture command; never executed.\n");
      await runConfigSet(
        "secrets.providers.runner",
        "--provider-source",
        "exec",
        "--provider-command",
        command,
        "--provider-env",
        " NORMAL_KEY =one=two",
        "--provider-env",
        "EMPTY=",
      );
      expect(firstWrittenConfig().secrets?.providers?.runner).toEqual({
        source: "exec",
        command,
        env: { NORMAL_KEY: "one=two", EMPTY: "" },
      });
    });

    it.each([
      [
        "leading equals",
        "=SYNTHETIC_PROVIDER_ENV_SECRET",
        "--provider-env entries must use NAME=VALUE.",
      ],
      [
        "whitespace key",
        "   =SYNTHETIC_PROVIDER_ENV_SECRET",
        "--provider-env entries must use a non-empty key.",
      ],
      ...["__proto__", "constructor", "prototype"].map((key) => [
        `reserved ${key}`,
        ` ${key} =SYNTHETIC_PROVIDER_ENV_SECRET`,
        `--provider-env key "${key}" is reserved; use a different key name.`,
      ]),
    ])("does not disclose provider env values for a %s entry", async (_name, entry, message) => {
      const secret = "SYNTHETIC_PROVIDER_ENV_SECRET";
      const command = path.join(tempDirs.make("openclaw-config-provider-key-"), "resolver");
      writeSecurePluginEntrypoint(command, "// Fixture command; never executed.\n");

      await expect(
        runConfigSet(
          "secrets.providers.runner",
          "--provider-source",
          "exec",
          "--provider-command",
          command,
          "--provider-env",
          entry,
          "--dry-run",
        ),
      ).rejects.toThrow(ExitError);

      expectNoCalls(mockReadConfigFileSnapshot, mockWriteConfigFile);
      expect(JSON.stringify(mockLog.mock.calls)).not.toContain(secret);
      expect(JSON.stringify(mockWriteStdout.mock.calls)).not.toContain(secret);
      expect(JSON.stringify(mockError.mock.calls)).not.toContain(secret);
      expectErrorIncludes(message);
    });

    it.skipIf(process.platform === "win32")(
      "rejects an unsafe exec provider command before writing",
      async () => {
        const root = tempDirs.make("openclaw-config-set-link-");
        const symlinkPath = path.join(root, "node-link");
        fs.symlinkSync(process.execPath, symlinkPath);
        setGatewaySnapshot({
          providers: {
            execmain: { source: "exec", command: process.execPath, trustedDirs: [root] },
          },
        });
        await expect(
          runConfigSet("secrets.providers.execmain.command", symlinkPath),
        ).rejects.toThrow(ExitError);
        expectNoCalls(mockWriteConfigFile, mockResolveSecretRefValue);
        expectErrorIncludes("must not be a symlink");
        expectErrorIncludes("SecretRef provider configuration is invalid");
      },
    );

    it("fails dry-run when skipped exec refs use an unconfigured provider", async () => {
      const resolved: OpenClawConfig = {
        gateway: { port: 18789 },
        secrets: {
          providers: {},
        },
      };
      setSnapshot(resolved);

      await expect(runDiscordRef("runner", "exec", "openai", "--dry-run")).rejects.toThrow(
        ExitError,
      );

      expect(mockResolveSecretRefValue).not.toHaveBeenCalled();
      expectErrorIncludes('Secret provider "runner" is not configured');
    });

    it.each(configCliMutationRejectionCases)(
      "rejects config mutations with $name before loading config",
      async ({ command, args, message }) => {
        await expect(runConfigCommand(["config", command ?? "set", ...args])).rejects.toThrow(
          ExitError,
        );
        expectNoCalls(mockReadConfigFileSnapshot, mockWriteConfigFile, mockResolveSecretRefValue);
        if (message) {
          expectErrorIncludes(message);
        }
      },
    );

    it("checks a conditional expectation before reporting No change", async () => {
      setGatewaySnapshot();

      await expect(
        runConfigSet("gateway.port", "18789", "--strict-json", "--expect-current-json", "19001"),
      ).rejects.toMatchObject({ name: "ExitError", code: 1 });

      expect(mockWriteConfigFile).not.toHaveBeenCalled();
      expectLogExcludes("No change");
    });

    it("retains an existing object for an empty-object config patch", async () => {
      const slack = { enabled: true, mode: "socket" as const };
      setSnapshot({ channels: { slack } });
      const pathname = writeTempJson5File("openclaw-config-patch-empty", {
        channels: { slack: {} },
      });
      await runConfigPatch(pathname);
      expect(firstWrittenConfig().channels?.slack).toEqual({ enabled: true, mode: "socket" });
    });

    it.each(["declared", "undeclared", "referenced"] as const)(
      "validates a %s pluginIntegration in a config patch",
      async (mode) => {
        const pluginId = "secret-provider-proof";
        const provider = {
          source: "exec",
          pluginIntegration: {
            pluginId,
            integrationId: mode === "undeclared" ? "missing" : "vault",
          },
        };
        if (mode !== "referenced") {
          const rootDir = tempDirs.make("openclaw-config-plugin-provider-");
          writeSecurePluginEntrypoint(path.join(rootDir, "index.js"), "export default {};\n");
          writeSecurePluginEntrypoint(
            path.join(rootDir, "resolve.mjs"),
            "process.stdin.resume();\n",
          );
          mockLoadPluginMetadataSnapshot.mockReturnValue(
            createPluginMetadataSnapshot({
              plugins: [
                createPluginManifestRecord({
                  id: pluginId,
                  enabledByDefault: true,
                  origin: "bundled",
                  rootDir,
                  source: path.join(rootDir, "index.js"),
                  manifestPath: path.join(rootDir, "openclaw.plugin.json"),
                  secretProviderIntegrations: {
                    vault: { source: "exec", command: "${node}", args: ["./resolve.mjs"] },
                  },
                }),
              ],
              diagnostics: [],
            }),
          );
        }
        setSnapshot(
          (mode === "referenced"
            ? {
                gateway: { auth: { mode: "token" } },
                secrets: { providers: { team: provider } },
              }
            : { secrets: { providers: {} } }) as unknown as OpenClawConfig,
        );
        const patch = writeTempJson5File(
          "openclaw-config-plugin-provider",
          mode === "referenced"
            ? {
                gateway: {
                  auth: { token: { source: "exec", provider: "team", id: "gateway/token" } },
                },
              }
            : { secrets: { providers: { team: provider } } },
        );
        const run = runConfigPatch(
          patch,
          "--dry-run",
          "--json",
          ...(mode === "referenced" ? [] : ["--allow-exec"]),
        );
        if (mode === "declared") {
          await run;
        } else {
          await expect(run).rejects.toThrow(ExitError);
          const payload = mockCall(defaultRuntime.writeJson, -1)[0] as ConfigSetDryRunResult;
          const messages = payload.errors?.map((error) => error.message) ?? [];
          expect(messages).toEqual(
            expect.arrayContaining([
              expect.stringContaining("secrets.providers.team"),
              expect.stringContaining(
                mode === "undeclared"
                  ? 'does not declare secret provider integration "missing"'
                  : `plugin "${pluginId}"`,
              ),
            ]),
          );
          if (mode === "undeclared") {
            expect(payload).toMatchObject({ ok: false, checks: { schema: true } });
          }
        }
        expect(mockWriteConfigFile).not.toHaveBeenCalled();
      },
    );

    it("reports schema errors for deeply nested replacement values without an engine failure", async () => {
      const resolved = {} as unknown as OpenClawConfig;
      setSnapshot(resolved);
      const pathname = path.join(tempDirs.make("openclaw-config-deep-replacement-"), "patch.json5");
      const nestedArray = "[".repeat(20_000) + "0" + "]".repeat(20_000);
      fs.writeFileSync(pathname, `{agents:{defaults:{params:${nestedArray}}}}`, "utf8");
      await expect(
        runConfigPatch(pathname, "--replace-path", "agents.defaults.params", "--dry-run"),
      ).rejects.toThrow(ExitError);

      const errors = mockError.mock.calls.flat().join("\n");
      expect(errors).toContain("Dry run failed: config schema validation failed.");
      expect(errors).not.toContain("Maximum call stack size exceeded");
    });

    it("reports config mutation conflicts accurately in dry-run JSON", async () => {
      mockReadConfigFileSnapshot.mockRejectedValueOnce(
        new ConfigMutationConflictError("config changed since last load"),
      );

      await expect(
        runConfigSet("gateway.port", "19000", "--dry-run", "--json"),
      ).rejects.toMatchObject({ name: "ExitError", code: 1 });
      expect(parseLastLogPayload()).toMatchObject({
        ok: false,
        errors: [
          {
            kind: "conflict",
            message:
              "The config file changed while this command was writing (config changed since last load), so nothing was changed. Re-run the same command to pick up the new file and try again.",
          },
        ],
      });
    });

    it("emits structured JSON and actionable stderr for a missing patch file", async () => {
      const file = "/nonexistent/openclaw-config-json-patch.json5";
      const message = `--file not found: ${file}. Check the path and try again.`;
      await expect(runConfigPatch(file, "--dry-run", "--json")).rejects.toThrow(ExitError);

      expectNoCalls(mockReadConfigFileSnapshot, mockWriteConfigFile);
      expect(parseLastLogPayload()).toMatchObject({
        ok: false,
        operations: 0,
        inputModes: [],
        checks: {
          schema: false,
          resolvability: false,
          resolvabilityComplete: false,
        },
        refsChecked: 0,
        skippedExecRefs: 0,
        errors: [{ kind: "schema", message }],
      });
      expectErrorIncludes(message);
      expect(getMockCallOutput(mockError)).not.toContain("ENOENT");
    });

    it("keeps distinct resolvability failures when messages are identical but refs differ", async () => {
      setGatewaySnapshot({ providers: { default: { source: "env" } } });

      await expect(
        runConfigSet(
          "--batch-json",
          '[{"path":"channels.discord.token","ref":{"source":"exec","provider":"default","id":"DISCORD_BOT_TOKEN"}},{"path":"channels.telegram.botToken","ref":{"source":"exec","provider":"default","id":"TELEGRAM_BOT_TOKEN"}}]',
          "--dry-run",
          "--json",
        ),
      ).rejects.toThrow(ExitError);

      const payload = parseLastLogPayload() as ConfigSetDryRunResult;
      expect(payload.ok).toBe(false);
      const resolvabilityErrors =
        payload.errors?.filter((entry) => entry.kind === "resolvability") ?? [];
      expect(resolvabilityErrors).toHaveLength(2);
      expect(
        resolvabilityErrors.some((entry) => entry.ref === "exec:default:DISCORD_BOT_TOKEN"),
      ).toBe(true);
      expect(
        resolvabilityErrors.some((entry) => entry.ref === "exec:default:TELEGRAM_BOT_TOKEN"),
      ).toBe(true);
    });

    it("aggregates schema and resolvability failures in --dry-run --json mode", async () => {
      setGatewaySnapshot({ providers: { default: { source: "env" } } });
      const secret = "sk-abcdefghijklmnopqrstuv";
      const error = new Error(`missing env var: Authorization: Bearer ${secret}`);
      error.name = "SecretResolutionError";
      mockResolveSecretRefValue.mockRejectedValue(error);

      await expect(
        runConfigSet(
          "--batch-json",
          '[{"path":"gateway.port","value":"not-a-number"},{"path":"channels.discord.token","ref":{"source":"env","provider":"default","id":"DISCORD_BOT_TOKEN"}}]',
          "--dry-run",
          "--json",
        ),
      ).rejects.toThrow(ExitError);

      const payload = parseLastLogPayload() as ConfigSetDryRunResult;
      expect(payload.ok).toBe(false);
      const errorKinds = (payload.errors ?? []).map((entry) => entry.kind);
      expect(errorKinds).toContain("schema");
      expect(errorKinds).toContain("resolvability");
      const errorRefs = (payload.errors ?? []).map((entry) => entry.ref ?? "");
      expect(errorRefs).toContain("env:default:DISCORD_BOT_TOKEN");
      expect(JSON.stringify(payload)).not.toContain(error.name);
      expect(JSON.stringify(payload)).not.toContain(secret);
    });

    it.each([
      {
        name: "provider replacement",
        args: ["set", "secrets.providers.vaultfile", "--provider-source", "env", "--dry-run"],
        message: "provider mismatch",
      },
      {
        name: "removing all providers",
        args: ["unset", "secrets.providers", "--dry-run"],
        message: "provider removed",
      },
    ])("fails dry-run when $name breaks an existing ref", async ({ args, message }) => {
      const resolved: OpenClawConfig = {
        gateway: {
          port: 18789,
          auth: {
            mode: "token",
            token: {
              source: "file",
              provider: "vaultfile",
              id: "/providers/search/apiKey",
            },
          },
        },
        secrets: {
          providers: {
            vaultfile: { source: "file", path: "/tmp/secrets.json", mode: "json" },
          },
        },
      };
      setSnapshot(resolved);
      mockResolveSecretRefValue.mockRejectedValueOnce(new Error(message));
      await expect(runConfigCommand(["config", ...args])).rejects.toThrow(ExitError);
      expect(mockWriteConfigFile).not.toHaveBeenCalled();
      const [secretRef, resolveOptions] = requireResolveSecretRefCall(0);
      const secretRefRecord = requireRecord(secretRef, "existing SecretRef");
      expect(secretRefRecord.provider).toBe("vaultfile");
      expect(secretRefRecord.id).toBe("/providers/search/apiKey");
      expect(resolveOptions).toBeTypeOf("object");
      expectErrorIncludes("Dry run failed: 1 SecretRef assignment(s) could not be resolved.");
      expectErrorIncludes(message);
    });
  });

  describe("path hardening", () => {
    it.each([
      ["get", ["."]],
      ["unset", ["."]],
      ["set", [".", "{}"]],
    ])("names the key path fix when config %s gets the root path", async (command, args) => {
      setSnapshot({ gateway: { port: 18789 } });
      await expect(runConfigCommand(["config", command, ...args])).rejects.toThrow(ExitError);
      expectErrorIncludes(
        'Invalid path ".": a config path names a setting such as gateway.port, not the whole config.',
      );
      expect(mockWriteConfigFile).not.toHaveBeenCalled();
    });

    it("rejects impractical array indexes for config set", async () => {
      setSnapshot({ agents: { entries: {} } });
      await expect(runConfigSet("agents.list.4294967294.id", '"main"')).rejects.toThrow(ExitError);
      expectErrorIncludes('Expected numeric index for array segment "4294967294"');
      expect(mockWriteConfigFile).not.toHaveBeenCalled();
    });
  });

  describe("config unset", () => {
    it("prints unset dry-run JSON for an absent path", async () => {
      const resolved: OpenClawConfig = {
        gateway: { port: 18789 },
        tools: {
          profile: "coding",
        },
      };
      setSnapshot(resolved);
      const run = runConfigCommand(["config", "unset", "tools.alsoAllow", "--dry-run", "--json"]);
      await expect(run).rejects.toThrow(ExitError);
      expect(mockError).not.toHaveBeenCalled();
      const payload = parseLastLogPayload() as ConfigSetDryRunResult;
      expect(payload.ok).toBe(false);
      expect(payload.inputModes).toEqual(["unset"]);
      expect(payload.checks).toEqual({
        schema: false,
        resolvability: false,
        resolvabilityComplete: false,
      });
      expect(payload.errors).toEqual([
        {
          kind: "missing-path",
          message: "Config path not found: tools.alsoAllow. Nothing was changed.",
        },
      ]);
      expect(mockWriteConfigFile).not.toHaveBeenCalled();
    });

    it("reports No change when removing a normalized duplicate leaves config unchanged", async () => {
      const retired = "google/gemini-3-pro-preview";
      const canonical = "google/gemini-3.1-pro-preview";
      const resolved: OpenClawConfig = {
        agents: {
          defaults: {
            models: {
              [retired]: { alias: "gemini" },
              [canonical]: { alias: "gemini" },
            },
          },
        },
      };
      setSnapshot(resolved);

      await runConfigCommand(["config", "unset", `agents.defaults.models["${retired}"]`]);

      expectNoCalls(mockWriteConfigFile, mockError);
      expectLogIncludes("No change");
    });

    it("validates existing refs when unset dry-run removes secret defaults", async () => {
      const resolved: OpenClawConfig = {
        gateway: {
          port: 18789,
          auth: { mode: "token", token: "${WEB_SEARCH_API_KEY}" },
        },
        secrets: {
          defaults: {
            env: "vaultenv",
          },
          providers: {
            default: { source: "env" },
            vaultenv: { source: "env" },
          },
        },
      } as OpenClawConfig;
      setSnapshot(resolved);

      await runConfigCommand(["config", "unset", "secrets.defaults", "--dry-run"]);

      expect(mockWriteConfigFile).not.toHaveBeenCalled();
      const [secretRef] = requireResolveSecretRefCall(0);
      const secretRefRecord = requireRecord(secretRef, "defaulted SecretRef");
      expect(secretRefRecord).toMatchObject({
        source: "env",
        provider: "default",
        id: "WEB_SEARCH_API_KEY",
      });
      expectLogIncludes("Dry run successful: 1 update(s) validated against /tmp/openclaw.json.");
    });

    it("rejects unset when the value exists only in runtime defaults", async () => {
      const resolved = {
        agents: {
          defaults: {
            models: {
              "openai/gpt-5.4": {},
            },
          },
        },
      } as OpenClawConfig;
      const runtimeMerged = {
        agents: {
          defaults: {
            models: {
              "openai/gpt-5.4": { alias: "gpt" },
            },
          },
        },
      } as OpenClawConfig;
      const aliasPath = 'agents.defaults.models["openai/gpt-5.4"].alias';
      setSnapshot(resolved, runtimeMerged);

      await expect(runConfigCommand(["config", "unset", aliasPath])).rejects.toThrow(ExitError);

      expectLogExcludes("No change");
      expectErrorIncludes(
        `Config path not found in authored config: ${aliasPath}. It only exists after runtime defaults are applied, so there is nothing for config unset to remove. Use openclaw config set <path> <value> to override the inherited value.`,
      );
      expect(mockWriteConfigFile).not.toHaveBeenCalled();

      setSnapshot(resolved, runtimeMerged);
      await expect(
        runConfigCommand(["config", "unset", aliasPath, "--dry-run", "--json"]),
      ).rejects.toThrow(ExitError);

      expect(parseLastLogPayload()).toMatchObject({
        ok: false,
        errors: [
          {
            kind: "missing-path",
            message: expect.stringContaining(
              `Config path not found in authored config: ${aliasPath}.`,
            ),
          },
        ],
      });
      expect(mockWriteConfigFile).not.toHaveBeenCalled();
    });
  });

  describe("config apply hints - issue #80722", () => {
    const serviceHint = (port: number, cli = "openclaw") =>
      `For an OpenClaw-installed service, preserve its credentials and run \`${cli} gateway install --force --port ${port}\` instead with the service's environment.`;

    const overrideHint = (active: number, port: number) =>
      ` OPENCLAW_GATEWAY_PORT currently selects port ${active}; set it to ${port} for the CLI and Gateway, inside any target container.`;

    it.each([
      {
        name: "a display change with reload disabled",
        config: { gateway: { reload: { mode: "off" as const } } },
        args: ["set", "ui.seamColor", "#334455"],
        includes: ["Updated ui.seamColor. Automatic reload is off.", "Restart the gateway"],
        excludes: ["No gateway restart needed."],
      },
      {
        name: "clearing a display change with reload disabled",
        config: { gateway: { reload: { mode: "off" as const } }, ui: { seamColor: "#334455" } },
        args: ["unset", "ui.seamColor"],
        includes: ["Removed ui.seamColor. Automatic reload is off."],
        excludes: ["No gateway restart needed."],
      },
      {
        name: "a client setting with reload disabled",
        config: { gateway: { reload: { mode: "off" as const } } },
        args: ["set", "gateway.remote.sshIdentity", "work-key"],
        includes: ["Restart the gateway if it uses the changed settings."],
        excludes: ["Restart the gateway to use the saved settings."],
      },
      {
        name: "a display change with automatic reload",
        config: {},
        args: ["set", "ui.seamColor", "#334455"],
        includes: ["Updated ui.seamColor. No gateway restart needed."],
        excludes: ["Automatic reload is off."],
      },
      {
        name: "hot path with reload disabled",
        config: {
          agents: { entries: { main: { model: { primary: "openai/gpt-5.4" } } } },
          gateway: { reload: { mode: "off" as const } },
          plugins: { entries: { canvas: { enabled: true } } },
        },
        args: ["set", "agents.list[0].model.primary", '"openai/gpt-5.5"', "--strict-json"],
        runtimeDefaults: true,
        includes: ["Updated agents.list[0].model.primary", "Restart the gateway to apply."],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "broad plugin removal",
        config: {
          plugins: {
            load: { paths: ["/tmp/openclaw-plugins-a"] },
            entries: { canvas: { enabled: true } },
          },
        },
        args: ["unset", "plugins"],
        includes: ["Removed plugins. Change will apply without restarting the gateway."],
        excludes: ["Restart the gateway to apply."],
      },
      {
        name: "mixed hot/restart batch",
        config: {
          agents: { entries: { main: { model: { primary: "openai/gpt-5.4" } } } },
          gateway: { port: 18789 },
        },
        args: [
          "set",
          "--batch-json",
          '[{"path":"agents.list[0].model.primary","value":"openai/gpt-5.5"},{"path":"gateway.auth.mode","value":"token"}]',
        ],
        runtimeDefaults: true,
        includes: ["Updated 2 config paths. Restart the gateway to apply."],
        excludes: ["Change will apply without restarting the gateway.", "gateway install --force"],
      },
      {
        name: "setting gateway.port",
        config: { gateway: { port: 18789 } },
        args: ["set", "gateway.port", "19001"],
        includes: [`Updated gateway.port. Restart the gateway to apply. ${serviceHint(19001)}`],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "unsetting gateway.port",
        config: { gateway: { port: 19001 } },
        args: ["unset", "gateway.port"],
        includes: [`Removed gateway.port. Restart the gateway to apply. ${serviceHint(18789)}`],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "batch including gateway.port",
        config: { gateway: { port: 18789 } },
        args: [
          "set",
          "--batch-json",
          '[{"path":"gateway.port","value":19001},{"path":"gateway.auth.mode","value":"token"}]',
        ],
        includes: [`Updated 2 config paths. Restart the gateway to apply. ${serviceHint(19001)}`],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "batch creating the gateway block",
        config: {},
        args: [
          "set",
          "--batch-json",
          '[{"path":"gateway","value":{"port":19002}},{"path":"gateway.mode","value":"local"}]',
        ],
        includes: [`Updated 2 config paths. Restart the gateway to apply. ${serviceHint(19002)}`],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "batch creating the gateway block with a setting that needs no restart",
        config: {},
        args: [
          "set",
          "--batch-json",
          '[{"path":"gateway","value":{"port":19002}},{"path":"gateway.reload.mode","value":"hybrid"}]',
        ],
        includes: [`Updated 2 config paths. Restart the gateway to apply. ${serviceHint(19002)}`],
        excludes: ["No gateway restart needed."],
      },
      {
        name: "saving the default gateway.port",
        config: { gateway: { mode: "local" as const } },
        args: ["set", "gateway.port", "18789"],
        includes: [`Updated gateway.port. Restart the gateway to apply. ${serviceHint(18789)}`],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "unsetting a gateway.port that matches the default",
        config: { gateway: { port: 18789 } },
        args: ["unset", "gateway.port"],
        includes: [`Removed gateway.port. Restart the gateway to apply. ${serviceHint(18789)}`],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "replacing the gateway block without changing its port",
        config: { gateway: { mode: "local" as const, port: 19002 } },
        args: [
          "set",
          "gateway",
          '{"mode":"local","port":19002,"bind":"loopback"}',
          "--strict-json",
          "--replace",
        ],
        includes: ["Updated gateway. Restart the gateway to apply."],
        excludes: ["Change will apply without restarting the gateway.", "gateway install --force"],
      },
      {
        name: "setting gateway.port with the work profile",
        config: { gateway: { port: 18789 } },
        args: ["set", "gateway.port", "19001"],
        profile: "work",
        includes: [
          `Updated gateway.port. Restart the gateway to apply. ${serviceHint(19001, "openclaw --profile work")}`,
        ],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "unsetting gateway.port with the work profile",
        config: { gateway: { port: 19001 } },
        args: ["unset", "gateway.port"],
        profile: "work",
        includes: [
          `Removed gateway.port. Restart the gateway to apply. ${serviceHint(41984, "openclaw --profile work")}`,
        ],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "setting gateway.port while the dev profile overrides it",
        config: { gateway: { port: 19001 } },
        args: ["set", "gateway.port", "19002"],
        profile: "dev",
        envPort: "19001",
        includes: [
          `Updated gateway.port. Restart the gateway to apply. ${serviceHint(19002, "openclaw --profile dev")}${overrideHint(19001, 19002)}`,
        ],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "setting gateway.port while the environment overrides it",
        config: { gateway: { port: 18789 } },
        args: ["set", "gateway.port", "19002"],
        envPort: "19005",
        includes: [
          `Updated gateway.port. Restart the gateway to apply. ${serviceHint(19002)}${overrideHint(19005, 19002)}`,
        ],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "setting gateway.port while a container's environment overrides it",
        config: { gateway: { port: 18789 } },
        args: ["set", "gateway.port", "19002"],
        container: "demo",
        envPort: "18789",
        includes: [
          `Updated gateway.port. Restart the gateway to apply. ${serviceHint(19002, "openclaw --container demo")}${overrideHint(18789, 19002)}`,
        ],
        excludes: ["Change will apply without restarting the gateway."],
      },
      {
        name: "setting gateway.port to the port the environment already uses",
        config: { gateway: { port: 18789 } },
        args: ["set", "gateway.port", "19002"],
        envPort: "19002",
        includes: [`Updated gateway.port. Restart the gateway to apply. ${serviceHint(19002)}`],
        excludes: ["OPENCLAW_GATEWAY_PORT currently selects"],
      },
    ])(
      "prints the apply hint for $name",
      async ({
        config,
        args,
        runtimeDefaults,
        includes,
        excludes,
        profile,
        container,
        envPort,
      }) => {
        setSnapshot(config, runtimeDefaults ? withRuntimeDefaults(config) : config);
        vi.stubEnv("OPENCLAW_PROFILE", profile ?? "");
        vi.stubEnv("OPENCLAW_CONTAINER_HINT", container ?? "");
        vi.stubEnv("OPENCLAW_GATEWAY_PORT", envPort ?? "");
        try {
          await runConfigCommand(["config", ...args]);
        } finally {
          vi.unstubAllEnvs();
        }
        expect(mockWriteConfigFile).toHaveBeenCalledTimes(1);
        includes.forEach(expectLogIncludes);
        excludes.forEach(expectLogExcludes);
      },
    );
  });

  describe("config file", () => {
    it.each([false, true])(
      "resolves the active path without initializing state (json=%s)",
      async (json) => {
        const home = tempDirs.make("openclaw-config-file-");
        const profile = "configfile-probe";
        const stateDir = path.join(home, `.openclaw-${profile}`);
        const configPath = json
          ? path.join(os.tmpdir(), "openclaw-json-config", "openclaw.json")
          : path.join(stateDir, "openclaw.json");
        vi.stubEnv("OPENCLAW_HOME", home);
        vi.stubEnv("OPENCLAW_CONFIG_PATH", "");
        vi.stubEnv("OPENCLAW_PROFILE", "");
        vi.stubEnv("OPENCLAW_STATE_DIR", "");
        vi.stubEnv("OPENCLAW_TEST_FAST", "1");
        applyCliProfileEnv({ profile });
        if (json) {
          vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
        }
        mockReadConfigFileSnapshot.mockImplementationOnce(async () => {
          fs.mkdirSync(path.join(stateDir, "state"), { recursive: true });
          fs.writeFileSync(path.join(stateDir, "state", "openclaw.sqlite"), "initialized");
          const snapshot = buildSnapshot({ resolved: {}, config: {} });
          snapshot.path = configPath;
          return snapshot;
        });

        try {
          await runConfigCommand(["config", "file", ...(json ? ["--json"] : [])]);
          if (json) {
            expect(defaultRuntime.writeJson).toHaveBeenCalledWith({ path: configPath }, 2);
          } else {
            expect(mockWriteStdout).toHaveBeenCalledWith(`${configPath}\n`);
          }
          expect(mockReadConfigFileSnapshot).not.toHaveBeenCalled();
          expect(fs.existsSync(stateDir)).toBe(false);
        } finally {
          vi.unstubAllEnvs();
          fs.rmSync(home, { recursive: true, force: true });
        }
      },
    );
  });
});
