import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { nullChannelDirectorySelf } from "../channels/plugins/directory-adapters.js";
import { createTestConfigSnapshot } from "../commands/test-runtime-config-helpers.js";
import { mockFirstRecordArg } from "../test-utils/mock-call-assertions.js";
import { registerDirectoryCli } from "./directory-cli.js";

const runtimeState = await vi.hoisted(async () => {
  const { createCliRuntimeMock } = await import("./test-runtime-mock.js");
  return createCliRuntimeMock(vi, { exitPrefix: "exit" });
});

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  readConfigFileSnapshot: vi.fn(),
  resolveCommandSecretRefsViaGateway: vi.fn(),
  getScopedChannelsCommandSecretTargets: vi.fn(() => ({
    targetIds: new Set(["channels.slack.botToken"]),
    allowedPaths: new Set(["channels.slack.botToken"]),
  })),
  applyPluginAutoEnable: vi.fn(),
  replaceConfigFile: vi.fn(),
  resolveInstallableChannelPlugin: vi.fn(),
  resolveMessageChannelSelection: vi.fn(),
  resolveChannelDefaultAccountId: vi.fn(),
}));

vi.mock("./command-secret-gateway.js", () => ({
  resolveCommandSecretRefsViaGateway: mocks.resolveCommandSecretRefsViaGateway,
}));

vi.mock("./command-secret-targets.js", () => ({
  getScopedChannelsCommandSecretTargets: mocks.getScopedChannelsCommandSecretTargets,
}));

// mock-isolation: Directory commands read and mutate synthetic channel config, never host config.
vi.mock("../config/config.js", async () => {
  const { createTestConfigReadMocks } = await import("../commands/test-runtime-config-helpers.js");
  return {
    ...createTestConfigReadMocks(mocks, "loadConfig"),
    readConfigFileSnapshot: mocks.readConfigFileSnapshot,
    readConfigFileSnapshotForWrite: async () => {
      const snapshot = await mocks.readConfigFileSnapshot();
      return {
        snapshot: { ...snapshot, sourceConfig: snapshot.sourceConfig ?? snapshot.config },
        writeOptions: {},
      };
    },
    replaceConfigFile: mocks.replaceConfigFile,
  };
});

vi.mock("../config/plugin-auto-enable.js", () => ({
  applyPluginAutoEnable: mocks.applyPluginAutoEnable,
}));

vi.mock("../commands/channel-setup/channel-plugin-resolution.js", () => ({
  resolveInstallableChannelPlugin: mocks.resolveInstallableChannelPlugin,
}));

vi.mock("../infra/outbound/channel-selection.js", () => ({
  resolveMessageChannelSelection: mocks.resolveMessageChannelSelection,
}));

vi.mock("../channels/plugins/helpers.js", () => ({
  resolveChannelDefaultAccountId: mocks.resolveChannelDefaultAccountId,
}));

vi.mock("../runtime.js", () => ({
  defaultRuntime: runtimeState.defaultRuntime,
}));

const firstRecordArg = (mockFn: Parameters<typeof mockFirstRecordArg>[0]) =>
  mockFirstRecordArg(mockFn, "directory");

function configSnapshot(source: Parameters<typeof createTestConfigSnapshot>[0], runtime = source) {
  mocks.loadConfig.mockReturnValue(runtime);
  mocks.readConfigFileSnapshot.mockResolvedValue({
    ...createTestConfigSnapshot(source, runtime),
    hash: "config-1",
  });
}

function secretFixture() {
  const tokenRef = {
    source: "env",
    provider: "default",
    id: "DIRECTORY_TEST_SLACK_TOKEN",
  } as const;
  const sourceConfig = { channels: { slack: { botToken: tokenRef } } };
  const runtimeConfig = { ...sourceConfig, messages: { responsePrefix: "runtime-default" } };
  configSnapshot(sourceConfig, runtimeConfig);
  return { tokenRef, runtimeConfig };
}

function resolveSecrets(config: Parameters<typeof createTestConfigSnapshot>[0]) {
  return {
    resolvedConfig: { ...config, channels: { slack: { botToken: "resolved-directory-token" } } },
    diagnostics: [],
  };
}

function runDirectory(args: string[] | string) {
  const program = new Command().name("openclaw");
  registerDirectoryCli(program);
  return program.parseAsync(["directory", ...(typeof args === "string" ? args.split(" ") : args)], {
    from: "user",
  });
}

function installDirectory(directory: Record<string, unknown>, channelId = "demo-directory") {
  mocks.resolveInstallableChannelPlugin.mockResolvedValue({
    cfg: { channels: { [channelId]: {} } },
    channelId,
    plugin: { id: channelId, directory },
    configChanged: false,
  });
}

describe("registerDirectoryCli", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runtimeState.runtimeLogs.length = 0;
    runtimeState.runtimeErrors.length = 0;
    configSnapshot({ channels: {} });
    mocks.resolveCommandSecretRefsViaGateway.mockImplementation(async ({ config }) => ({
      resolvedConfig: config,
      diagnostics: [],
    }));
    mocks.applyPluginAutoEnable.mockImplementation(({ config }) => ({ config, changes: [] }));
    mocks.replaceConfigFile.mockResolvedValue(undefined);
    mocks.resolveChannelDefaultAccountId.mockReturnValue("default");
    mocks.resolveMessageChannelSelection.mockReset();
    runtimeState.defaultRuntime.exit.mockImplementation((code: number) => {
      throw new Error(`exit:${code}`);
    });
  });

  it("installs an explicit optional directory channel on demand", async () => {
    const { tokenRef, runtimeConfig: initialRuntime } = secretFixture();
    let runtimeConfig = initialRuntime;
    mocks.loadConfig.mockImplementation(() => runtimeConfig);

    mocks.resolveCommandSecretRefsViaGateway.mockImplementation(async ({ config }) =>
      resolveSecrets(config),
    );
    const self = vi.fn().mockResolvedValue({ id: "self-1", name: "Family Phone" });
    mocks.resolveInstallableChannelPlugin.mockImplementation(async ({ cfg }) => ({
      cfg: {
        ...cfg,
        plugins: { entries: { slack: { enabled: true } } },
      },
      channelId: "slack",
      plugin: { id: "slack", directory: { self } },
      configChanged: true,
      pluginInstalled: true,
    }));
    mocks.replaceConfigFile.mockImplementation(async ({ sourceConfig: writtenSource }) => {
      runtimeConfig = {
        ...writtenSource,
        messages: { responsePrefix: "runtime-default" },
      };
    });

    await runDirectory(["self", "--channel", "slack"]);

    expect(mocks.resolveInstallableChannelPlugin).toHaveBeenCalledWith(
      expect.objectContaining({ rawChannel: "slack", allowInstall: true, json: false }),
    );
    expect(mocks.replaceConfigFile).toHaveBeenCalledTimes(1);
    const replaceArgs = firstRecordArg(mocks.replaceConfigFile);
    expect(replaceArgs.sourceConfig).toEqual({
      channels: { slack: { botToken: tokenRef } },
      plugins: { entries: { slack: { enabled: true } } },
    });
    expect(replaceArgs.baseHash).toBe("config-1");
    expect(mocks.resolveCommandSecretRefsViaGateway).toHaveBeenCalledOnce();
    expect(firstRecordArg(mocks.resolveCommandSecretRefsViaGateway)).toMatchObject({
      config: runtimeConfig,
      commandName: "directory",
      targetIds: new Set(["channels.slack.botToken"]),
      allowedPaths: new Set(["channels.slack.botToken"]),
      mode: "read_only_operational",
    });
    expect(self).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        accountId: "default",
        cfg: { ...runtimeConfig, channels: { slack: { botToken: "resolved-directory-token" } } },
      }),
    );
    expect(runtimeState.runtimeLogs.join("\n")).toContain("Family Phone");
    expect(runtimeState.defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(runtimeState.defaultRuntime.error).not.toHaveBeenCalled();
  });

  it.each<[string, string[]]>([
    ["self", ["self", "--channel", "telegram", "--json"]],
    ["peers list", ["peers", "list", "--channel", "telegram", "--json"]],
  ])("keeps %s plugin installation out of JSON output", async (_label, args) => {
    mocks.resolveInstallableChannelPlugin.mockResolvedValue({
      cfg: { channels: {} },
      channelId: "telegram",
      catalogEntry: { id: "telegram" },
      plugin: undefined,
      configChanged: false,
    });
    const message =
      'Channel plugin "telegram" is not installed. Run openclaw channels add --channel telegram first.';

    await expect(runDirectory(args)).rejects.toMatchObject({
      name: "ExpectedCliError",
      message,
    });

    expect(mocks.resolveInstallableChannelPlugin).toHaveBeenCalledWith(
      expect.objectContaining({ rawChannel: "telegram", allowInstall: true, json: true }),
    );
    expect(mocks.replaceConfigFile).not.toHaveBeenCalled();
    expect(runtimeState.defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(runtimeState.defaultRuntime.exit).not.toHaveBeenCalled();
  });

  it("fails cleanly when an explicit channel plugin is missing without a terminal", async () => {
    mocks.resolveInstallableChannelPlugin.mockResolvedValue({
      cfg: { channels: {} },
      channelId: "telegram",
      catalogEntry: { id: "telegram" },
      plugin: undefined,
      configChanged: false,
    });
    const message =
      'Channel plugin "telegram" is not installed. Run openclaw channels add --channel telegram first.';

    await expect(runDirectory(["self", "--channel", "telegram"])).rejects.toThrow("exit:1");

    expect(mocks.resolveInstallableChannelPlugin).toHaveBeenCalledWith(
      expect.objectContaining({ rawChannel: "telegram", json: false }),
    );
    expect(runtimeState.runtimeErrors.join("\n")).toContain(message);
    expect(mocks.replaceConfigFile).not.toHaveBeenCalled();
  });

  it("rejects blank group IDs before setup writes", async () => {
    await expect(
      runDirectory(["groups", "members", "--channel", "slack", "--group-id", "", "--json"]),
    ).rejects.toMatchObject({ name: "ExpectedCliError", message: "Missing --group-id" });
    expect(mocks.replaceConfigFile).not.toHaveBeenCalled();
    expect(mocks.resolveInstallableChannelPlugin).not.toHaveBeenCalled();
    expect(mocks.readConfigFileSnapshot).not.toHaveBeenCalled();
  });

  it("keeps setup writes and trimmed group IDs for valid member lookups", async () => {
    const listGroupMembers = vi.fn().mockResolvedValue([]);
    const enabledConfig = {
      channels: { slack: {} },
      plugins: { entries: { slack: { enabled: true } } },
    };
    mocks.resolveInstallableChannelPlugin.mockResolvedValue({
      cfg: enabledConfig,
      channelId: "slack",
      plugin: { id: "slack", directory: { listGroupMembers } },
      configChanged: true,
    });
    mocks.replaceConfigFile.mockImplementation(async ({ sourceConfig }) => {
      mocks.loadConfig.mockReturnValue(sourceConfig);
    });
    await runDirectory([
      ..."groups members --channel slack --group-id".split(" "),
      " group-1 ",
      ..."--limit 5 --json".split(" "),
    ]);
    expect(mocks.replaceConfigFile).toHaveBeenCalledWith({
      sourceConfig: enabledConfig,
      baseHash: "config-1",
      writeOptions: {
        assertConfigPathForWrite: expect.any(Function),
        beforeCommit: expect.any(Function),
      },
    });
    expect(listGroupMembers).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: "group-1", limit: 5 }),
    );
  });

  it.each([
    ["self", ["self", "--channel", "slack", "--json"]],
    ["peers", ["peers", "list", "--channel", "slack", "--json"]],
  ])("stops %s when canonical config validation exits", async (_label, args) => {
    mocks.readConfigFileSnapshot.mockResolvedValue({
      ...createTestConfigSnapshot({}, {}, "/tmp/invalid-openclaw.json"),
      valid: false,
      issues: [{ path: "channels.slack", message: "invalid Slack config" }],
    });
    runtimeState.defaultRuntime.exit.mockImplementation(() => undefined);
    await runDirectory(args);

    expect(mocks.resolveMessageChannelSelection).not.toHaveBeenCalled();
    expect(mocks.resolveInstallableChannelPlugin).not.toHaveBeenCalled();
    expect(mocks.replaceConfigFile).not.toHaveBeenCalled();
    expect(runtimeState.defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(runtimeState.defaultRuntime.log).not.toHaveBeenCalled();
    expect(runtimeState.runtimeErrors[0]).toContain("OpenClaw config is invalid");
    expect(runtimeState.defaultRuntime.exit).toHaveBeenCalledWith(1);
  });

  it("uses the auto-enabled config snapshot for omitted channel selection", async () => {
    const autoEnabledConfig = { channels: { whatsapp: {} }, plugins: { allow: ["whatsapp"] } };
    const self = vi.fn().mockResolvedValue({ id: "self-2", name: "WhatsApp Bot" });
    mocks.applyPluginAutoEnable.mockReturnValue({
      config: autoEnabledConfig,
      changes: ["whatsapp"],
    });
    mocks.replaceConfigFile.mockImplementationOnce(async () => {
      mocks.loadConfig.mockReturnValue(autoEnabledConfig);
    });
    mocks.resolveMessageChannelSelection.mockResolvedValue({
      channel: "whatsapp",
      plugin: { id: "whatsapp", directory: { self } },
      configured: ["whatsapp"],
      source: "single-configured",
    });

    await runDirectory(["self", "--json"]);

    expect(self).toHaveBeenCalledTimes(1);
    expect(firstRecordArg(self).cfg).toBe(autoEnabledConfig);
    expect(mocks.replaceConfigFile).toHaveBeenCalledWith({
      sourceConfig: autoEnabledConfig,
      baseHash: "config-1",
      writeOptions: {
        assertConfigPathForWrite: expect.any(Function),
        beforeCommit: expect.any(Function),
      },
    });
  });

  it("inspects an implicit channel before resolving only that account's secrets", async () => {
    const { runtimeConfig } = secretFixture();
    const calls: string[] = [];
    const self = vi.fn().mockImplementation(async () => {
      calls.push("directory");
      return { id: "U123", name: "Slack Bot" };
    });

    mocks.resolveMessageChannelSelection.mockImplementation(
      async ({ accountResolution }: { accountResolution?: string }) => {
        calls.push("selection");
        if (accountResolution !== "read_only") {
          throw new Error("unresolved SecretRef");
        }
        return {
          channel: "slack",
          plugin: { id: "slack", directory: { self } },
          configured: ["slack"],
          source: "single-configured",
        };
      },
    );
    mocks.getScopedChannelsCommandSecretTargets.mockImplementationOnce(() => {
      calls.push("scope");
      return {
        targetIds: new Set(["channels.slack.botToken"]),
        allowedPaths: new Set(["channels.slack.botToken"]),
      };
    });
    mocks.resolveCommandSecretRefsViaGateway.mockImplementation(async ({ config }) => {
      calls.push("secrets");
      return resolveSecrets(config);
    });

    await runDirectory(["self", "--json"]);

    expect(mocks.resolveMessageChannelSelection).toHaveBeenCalledWith({
      cfg: runtimeConfig,
      channel: null,
      accountResolution: "read_only",
    });
    expect(mocks.getScopedChannelsCommandSecretTargets).toHaveBeenCalledWith({
      config: runtimeConfig,
      channel: "slack",
      accountId: "default",
    });
    expect(firstRecordArg(self).cfg).toEqual({
      ...runtimeConfig,
      channels: { slack: { botToken: "resolved-directory-token" } },
    });
    expect(calls).toEqual(["selection", "scope", "secrets", "directory"]);
    expect(mocks.resolveInstallableChannelPlugin).not.toHaveBeenCalled();
    expect(mocks.replaceConfigFile).not.toHaveBeenCalled();
  });

  it.each(
    [
      {
        label: "empty",
        self: () => vi.fn().mockResolvedValue(null),
        reason: "plugin-returned-no-self-identity",
        message:
          'No self identity was returned for channel "demo-directory", account "account-1". Verify the account is configured and authenticated, then retry.',
      },
      {
        label: "unsupported",
        self: () => nullChannelDirectorySelf,
        reason: "self-identity-unsupported",
        message: 'Channel "demo-directory" does not expose a self identity.',
      },
    ].flatMap((test) => ["human", "JSON"].map((mode) => ({ test, mode }))),
  )(
    "explains $test.label self lookup in $mode mode",
    async ({ mode, test: { self, reason, message } }) => {
      installDirectory({ self: self() });
      await runDirectory(
        `self --channel demo-directory --account account-1${mode === "JSON" ? " --json" : ""}`,
      );
      if (mode === "JSON") {
        expect(runtimeState.defaultRuntime.writeJson).toHaveBeenCalledWith({
          status: "unavailable",
          channel: "demo-directory",
          accountId: "account-1",
          reason,
        });
      } else {
        expect(runtimeState.runtimeLogs.join("\n")).toBe(message);
      }
      expect(runtimeState.defaultRuntime.exit).not.toHaveBeenCalled();
    },
  );

  it("names the query context for empty peers", async () => {
    installDirectory({
      listPeers: vi.fn().mockResolvedValue([]),
    });

    await runDirectory("peers list --channel demo-directory --account account-1");

    const output = runtimeState.runtimeLogs.join("\n");
    expect(output).toContain("No peers found");
    expect(output).toContain('channel "demo-directory"');
    expect(output).toContain('account "account-1"');
    expect(runtimeState.defaultRuntime.exit).not.toHaveBeenCalled();
  });

  it.each([
    { args: ["self"], method: "self", title: "Self" },
    { args: ["groups", "list"], method: "listGroups", title: "Groups" },
    {
      args: ["groups", "members", "--group-id", "group-1"],
      method: "listGroupMembers",
      title: "Group Members",
    },
  ])("$title sanitizes displayed cells but preserves raw JSON", async ({ args, method, title }) => {
    for (const [name, expectedName] of [
      ["  Alice  ", "Alice"],
      [undefined, ""],
      ["A\u001B[31m\r\nB\tC", "A\\r\\nB\\tC"],
    ] as const) {
      const entry = {
        id: "u\u001B]0;directory-id\u0007🦞\n1",
        ...(name === undefined ? {} : { name }),
      };
      const original = structuredClone(entry);
      const isSelf = method === "self";
      installDirectory({ [method]: vi.fn().mockResolvedValue(isSelf ? entry : [entry]) }, "slack");
      runtimeState.defaultRuntime.log.mockClear();
      runtimeState.defaultRuntime.writeJson.mockClear();
      await runDirectory([...args, "--channel", "slack"]);

      const heading = runtimeState.defaultRuntime.log.mock.calls[0]?.[0];
      const table = runtimeState.defaultRuntime.log.mock.calls[1]?.[0];
      expect(heading).toBe(
        isSelf ? theme.heading(title) : `${theme.heading(title)} ${theme.muted("(1)")}`,
      );
      expect(
        String(table)
          .split("\n")[3]
          ?.split("│")
          .slice(1, -1)
          .map((cell) => cell.trim()),
      ).toEqual(["u🦞\\n1", expectedName]);
      expect(table).not.toContain("\u001b");
      expect(runtimeState.defaultRuntime.writeJson).not.toHaveBeenCalled();
      await runDirectory([...args, "--channel", "slack", "--json"]);
      expect(runtimeState.defaultRuntime.writeJson.mock.calls).toEqual([
        [isSelf ? original : [original]],
      ]);
      expect(entry).toEqual(original);
    }
  });

  it.each([
    ["self", "directory self"],
    ["peers list", "directory peers"],
    ["groups members --group-id group-1", "group members listing"],
  ])("preserves diagnostics for unsupported %s", async (args, operation) => {
    installDirectory({});
    const message = `Channel demo-directory does not support ${operation}`;
    await expect(runDirectory(`${args} --channel demo-directory --json`)).rejects.toMatchObject({
      name: "ExpectedCliError",
      message,
    });
    expect(runtimeState.defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(runtimeState.defaultRuntime.error).not.toHaveBeenCalled();
    await expect(runDirectory(`${args} --channel demo-directory`)).rejects.toThrow("exit:1");
    expect(runtimeState.runtimeErrors.join("\n")).toContain(message);
    expect(mocks.replaceConfigFile).not.toHaveBeenCalled();
  });

  it("preserves the JSON-mode remedy when the selected channel has no plugin", async () => {
    mocks.resolveMessageChannelSelection.mockResolvedValue({ channel: "unavailable" });
    await expect(runDirectory(["self", "--json"])).rejects.toMatchObject({
      name: "ExpectedCliError",
      message: "Unsupported channel: unavailable",
    });
  });

  it("leaves unexpected plugin failures with their original classification", async () => {
    const failure = new Error("unexpected lookup failure");
    installDirectory({ self: vi.fn().mockRejectedValue(failure) });

    await expect(runDirectory("self --channel demo-directory --json")).rejects.toBe(failure);
  });

  it("rejects invalid directory limit", async () => {
    await expect(
      runDirectory(["peers", "list", "--channel", "slack", "--limit", "5x"]),
    ).rejects.toThrow("exit:1");

    expect(runtimeState.runtimeErrors.join("\n")).toContain("--limit must be a positive integer.");
    expect(mocks.resolveInstallableChannelPlugin).not.toHaveBeenCalled();
    expect(mocks.replaceConfigFile).not.toHaveBeenCalled();
  });

  it.each([
    ["directory", "", "  self "],
    ["directory peers", "", "  help [command]"],
    ["directory peers", "help", "  help [command]"],
  ])("prints help for %s %s", async (parent, subcommand, entry) => {
    const previousExitCode = process.exitCode;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const program = new Command()
      .name("openclaw")
      .exitOverride()
      .configureOutput({
        writeOut: (text) => stdout.push(text),
        writeErr: (text) => stderr.push(text),
      });
    registerDirectoryCli(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync([...parent.split(" "), subcommand].filter(Boolean), {
        from: "user",
      });
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain(`Usage: openclaw ${parent} [options] [command]`);
      expect(stdout.join("")).toContain(entry);
      expect(stderr).toEqual([]);
      expect(mocks.resolveInstallableChannelPlugin).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
