import { Command } from "commander";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { addTestHook, createMockPluginRegistry } from "../../../plugins/hooks.test-helpers.js";
import { ExpectedCliError } from "../../expected-cli-error.js";
import {
  applyResolvedCommandOutputMode,
  withConsoleLogsRoutedToStderrForJson,
} from "../../json-output-mode.js";
import type { OwnerRequest, runWithLocalStateOwner } from "../../local-state-owner.js";

const messageCommandMock = vi.fn(
  async (
    _options: Record<string, unknown>,
    _deps?: unknown,
    _runtime?: unknown,
    _owner?: { requestOwner?: OwnerRequest },
  ): Promise<unknown> => undefined,
);
// mock-isolation: Parser fixtures capture dispatch without executing channel sends.
vi.mock("../../../commands/message.js", () => ({ messageCommand: messageCommandMock }));

const ensureConfigReadyMock = vi.fn(async () => {});
vi.mock("../config-guard.js", () => ({ ensureConfigReady: ensureConfigReadyMock }));

const getChannelPluginMock = vi.fn();
// mock-isolation: Action support comes from synthetic plugins, not the runtime registry.
vi.mock("../../../channels/plugins/index.js", () => ({ getChannelPlugin: getChannelPluginMock }));

const offlineOwner = {
  config: {},
  env: {},
  signal: new AbortController().signal,
  assertCurrent: () => {},
  localGatewayAbsent: true as const,
};
type StateOwnerOptions = Parameters<typeof runWithLocalStateOwner>[0];
const stateOwnerMock = vi.fn(async (options: StateOwnerOptions) => options.runLocal(offlineOwner));
const readGatewayDispatchConfigMock = vi.fn<() => { gateway?: { mode: "remote" } }>(() => ({}));
// mock-isolation: Parser fixtures never inspect or acquire the operator state owner.
vi.mock("../../local-state-owner.js", () => ({ runWithLocalStateOwner: stateOwnerMock }));
// mock-isolation: Connection selection uses test config without reading operator files.
vi.mock("../../../config/gateway-dispatch-config.js", () => ({
  readGatewayDispatchConfig: readGatewayDispatchConfigMock,
}));
const readCommandConfigSnapshot = vi.fn(async () => ({ snapshot: { config: {} } }));
const requestGateway = vi.fn();
// mock-isolation: Exercise explicit Gateway selection without opening a connection.
vi.mock("../../../infra/outbound/message.js", () => ({ callMessageGateway: requestGateway }));
// mock-isolation: Parser fixtures do not load operator config or publish plugin metadata.
vi.mock("../../command-config-snapshot.js", () => ({
  readCommandConfigSnapshot,
}));

// mock-isolation: Terminal styling and verbose state must not affect parser output assertions.
vi.mock("../../../globals.js", () => ({ danger: (s: string) => s, setVerbose: vi.fn() }));

const pluginRegistry = createMockPluginRegistry([]);
const loadPluginRegistryHandleMock = vi.fn(() => pluginRegistry);
const releasePluginInspectionMock = vi.fn(async () => {});
const acquirePluginRegistryForInspectionMock = vi.fn(async () => ({
  registry: pluginRegistry,
  release: releasePluginInspectionMock,
}));
const resolveMessageChannelSelectionMock = vi.fn(async ({ channel }: { channel: string }) => ({
  channel,
  plugin: getChannelPluginMock(channel),
}));
class NoConfiguredMessageChannelError extends Error {}
// mock-isolation: Parser fixtures select only synthetic channel registrations.
vi.mock("../../../infra/outbound/channel-selection.js", () => ({
  NoConfiguredMessageChannelError,
  resolveMessageChannelSelection: resolveMessageChannelSelectionMock,
}));
const readRuntimeConfig = vi.fn(async () => ({}));
// mock-isolation: Message helper fixtures use synthetic config without reading operator state.
vi.mock("../../../config/config.js", () => ({
  getRuntimeConfig: () => ({}),
  loadConfig: () => ({}),
  captureRuntimeConfigAsyncReader: () => readRuntimeConfig,
}));
vi.mock("../../../plugins/channel-plugin-ids.js", () => ({
  resolveConfiguredChannelPluginIds: () => ["configured-channel"],
  resolveDiscoverableScopedChannelPluginIds: (params: { channelIds: string[] }) =>
    params.channelIds,
}));
// mock-isolation: Parser fixtures exercise the owner order without importing installed plugins.
vi.mock("../../../plugins/loader.js", () => ({
  acquirePluginRegistryForInspection: acquirePluginRegistryForInspectionMock,
  loadPluginRegistryHandle: loadPluginRegistryHandleMock,
}));

const runGatewayStopMock = vi.fn(
  async (_eventValue: { reason?: string }, _ctx: Record<string, unknown>) => {},
);
const hookErrorMock = vi.hoisted(() => vi.fn());
// mock-isolation: Hook failures are captured without configuring process-global log sinks.
vi.mock("../../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), warn: hookErrorMock, error: hookErrorMock }),
}));

function registerStopHook() {
  addTestHook({
    registry: pluginRegistry,
    pluginId: "test-plugin",
    hookName: "gateway_stop",
    handler: runGatewayStopMock,
  });
}

const exitMock = vi.fn((_code: number): never => {
  throw new Error("exit");
});
const errorMock = vi.fn();
const runtimeMock = { log: vi.fn(), error: errorMock, exit: exitMock };
vi.mock("../../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../runtime.js")>()),
  defaultRuntime: runtimeMock,
}));

vi.mock("../../one-shot-exit.js", () => ({
  requestExitAfterOneShotOutput: (runtime: { exit: (code: number) => never }, exitCode = 0) => {
    runtime.exit(exitCode);
    return true;
  },
}));

// mock-isolation: Captured command dispatch does not need installed runtime providers.
vi.mock("../../deps.js", () => ({ createDefaultDeps: () => ({}) }));

const { registerMessageCommands } = await import("../register.message.js");
const { formatCliJsonFailure, ReportedCliCommandError } = await import("../../failure-output.js");
const { initializeGlobalHookRunner, resetGlobalHookRunner } =
  await import("../../../plugins/hook-runner-global.js");
afterEach(resetGlobalHookRunner);

const baseSendOptions = { channel: "discord", target: "123", message: "hi" };

async function parseAction(action: string, opts: Record<string, unknown>) {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined });
  registerMessageCommands(program, {
    programVersion: "test",
    messageChannelOptions: "discord|telegram",
    agentChannelOptions: "last|discord|telegram",
  });
  const commandPath = action === "list-pins" ? ["pins"] : action.split("-");
  let command = program.commands.find((candidate) => candidate.name() === "message");
  for (const name of commandPath) {
    command = command?.commands.find((candidate) => candidate.name() === name);
  }
  if (!command) {
    throw new Error(`unknown message fixture action: ${action}`);
  }
  const defaults: Record<string, unknown> = {
    pollQuestion: "Ship it?",
    pollOption: ["Yes", "No"],
    threadName: "ops",
  };
  const argv = ["message", ...commandPath];
  for (const [key, value] of Object.entries({ ...defaults, ...opts })) {
    const option = command.options.find((candidate) => candidate.attributeName() === key);
    if (!option || value === undefined) {
      continue;
    }
    const flag = option.long;
    if (!flag) {
      throw new Error(`missing fixture option flag: ${key}`);
    }
    if (value === true) {
      argv.push(flag);
    } else if (typeof value === "string" || Array.isArray(value)) {
      const values = typeof value === "string" ? [value] : value;
      if (option.variadic) {
        argv.push(flag, ...values);
      } else {
        argv.push(...values.map((item) => `${flag}=${item}`));
      }
    } else if (value !== false) {
      command.setOptionValue(key, value);
    }
  }
  return program.parseAsync(argv, { from: "user" });
}

async function runSendAction(opts: Record<string, unknown> = {}) {
  await runAction("send", { ...baseSendOptions, ...opts });
}

async function runAction(action: string, opts: Record<string, unknown>) {
  await expect(parseAction(action, opts)).rejects.toThrow("exit");
}

function registerRootStopHook() {
  const rootStop = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      { hookName: "gateway_stop", handler: rootStop, pluginId: "process-root" },
    ]),
  );
  return rootStop;
}

function mockChannelExecutionModes(modes: Record<string, "gateway" | "local">) {
  getChannelPluginMock.mockImplementation((id: string) => ({
    actions: { resolveExecutionMode: () => modes[id] ?? "local" },
  }));
}

function expectMessageCommandOptions(expected: Record<string, unknown>): void {
  expect(messageCommandMock).toHaveBeenCalledWith(
    expect.objectContaining(expected),
    expect.anything(),
    expect.anything(),
    ...(expected.action === "send" ? [offlineOwner] : []),
  );
  expect(messageCommandMock.mock.calls[0]?.[0]).not.toHaveProperty("account");
}

function expectRegistryLoad(pluginIds: string[]): void {
  expect(loadPluginRegistryHandleMock).toHaveBeenCalledWith(
    expect.objectContaining({ onlyPluginIds: pluginIds, throwOnLoadError: true }),
  );
  expect(ensureConfigReadyMock).toHaveBeenCalledBefore(loadPluginRegistryHandleMock);
}

function expectConfigReady(action: string, validateConfigOnly: boolean, json = false): void {
  expect(ensureConfigReadyMock).toHaveBeenCalledExactlyOnceWith({
    runtime: runtimeMock,
    commandPath: ["message", action],
    measure: expect.any(Function),
    suppressDoctorStdout: json,
    validateConfigOnly,
  });
  if (!json) {
    expect(ensureConfigReadyMock).toHaveBeenCalledBefore(messageCommandMock);
  }
}

async function expectRejectedBeforeDispatch(run: Promise<unknown>, error: string): Promise<void> {
  await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
  await expect(run).rejects.toThrow(error);
  expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
  expect(messageCommandMock).not.toHaveBeenCalled();
}

function mockResult(action: string, payload: unknown, extra: Record<string, unknown> = {}) {
  messageCommandMock.mockResolvedValueOnce({
    kind: ["send", "broadcast"].includes(action) ? action : "action",
    channel: "telegram",
    action,
    to: "123",
    handledBy: "core",
    payload,
    dryRun: false,
    ...extra,
  });
}

describe("message actions through the CLI parser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getChannelPluginMock.mockReset();
    mockChannelExecutionModes({ telegram: "gateway" });
    ensureConfigReadyMock.mockReset().mockResolvedValue(undefined);
    stateOwnerMock
      .mockReset()
      .mockImplementation(async (options) => options.runLocal(offlineOwner));
    readGatewayDispatchConfigMock.mockReset().mockReturnValue({});
    readRuntimeConfig.mockReset();
    resolveMessageChannelSelectionMock.mockReset();
    readCommandConfigSnapshot.mockReset();
    messageCommandMock.mockResolvedValue(undefined);
    pluginRegistry.typedHooks.length = 0;
    resetGlobalHookRunner();
    runGatewayStopMock.mockResolvedValue(undefined);
  });

  it("selects the live state owner before loading a channel plugin", async () => {
    const requestOwner = vi.fn();
    stateOwnerMock.mockImplementationOnce(async (options) => {
      expect(options.scopes).toEqual(["operator.write"]);
      const visit = options.onForeignOwner;
      assert(typeof visit === "function");
      return await visit({ ...offlineOwner, requestOwner });
    });
    await runSendAction({ channel: "matrix" });
    expect(stateOwnerMock).toHaveBeenCalledOnce();
    expectConfigReady("send", true);
    expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
    expect(messageCommandMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channel: "matrix", action: "send" }),
      expect.anything(),
      expect.anything(),
      { config: {}, requestOwner },
    );
  });

  it("leaves a delegated send on its explicitly configured Gateway connection", async () => {
    readGatewayDispatchConfigMock.mockReturnValue({ gateway: { mode: "remote" } });
    await runSendAction({ channel: "telegram" });
    expect(stateOwnerMock).not.toHaveBeenCalled();
    expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
    expect(releasePluginInspectionMock).toHaveBeenCalledBefore(messageCommandMock);
    expect(messageCommandMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: "send", channel: "telegram" }),
      expect.anything(),
      expect.anything(),
    );
  });

  it("restores CLI account selection after re-enabling a delegated channel", async () => {
    readGatewayDispatchConfigMock.mockReturnValue({ gateway: { mode: "remote" } });
    const opts = { channel: "telegram", account: "secondary" };
    for (const enabled of [false, true]) {
      readCommandConfigSnapshot.mockResolvedValueOnce({
        snapshot: { config: { gateway: { mode: "remote" }, channels: { telegram: { enabled } } } },
      });
      await runSendAction(opts);
    }
    const args = expect.objectContaining({ accountId: "secondary", channel: "telegram" });
    expect(messageCommandMock).toHaveBeenNthCalledWith(
      1,
      args,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ requestOwner: expect.any(Function) }),
    );
    expect(messageCommandMock).toHaveBeenNthCalledWith(
      2,
      args,
      expect.anything(),
      expect.anything(),
    );
    expect(stateOwnerMock).not.toHaveBeenCalled();
    expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid", undefined, false],
    ["18789", undefined, true],
    ["invalid", "wss://gateway.example", true],
  ] as const)(
    "checks the selected Gateway before delegating a disabled send (port=%s, url=%s)",
    async (port, url, delegated) => {
      vi.stubEnv("OPENCLAW_GATEWAY_PORT", port);
      vi.stubEnv("OPENCLAW_GATEWAY_URL", url);
      try {
        readCommandConfigSnapshot.mockResolvedValueOnce({
          snapshot: { config: { channels: { telegram: { enabled: false } } } },
        });
        await runSendAction({ channel: "telegram" });
        if (delegated) {
          expect(messageCommandMock).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            expect.anything(),
            expect.anything(),
            expect.objectContaining({ requestOwner: expect.any(Function) }),
          );
        } else {
          expect(errorMock).toHaveBeenCalledWith(
            expect.stringContaining("Channel telegram is disabled"),
          );
          expect(messageCommandMock).not.toHaveBeenCalled();
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(["gateway", "local"] as const)(
    "checks the disabled channel at the %s send owner",
    async (mode) => {
      readGatewayDispatchConfigMock.mockReturnValue({ gateway: { mode: "remote" } });
      readCommandConfigSnapshot.mockResolvedValueOnce({
        snapshot: {
          config: { gateway: { mode: "remote" }, channels: { telegram: { enabled: false } } },
        },
      });
      mockChannelExecutionModes({ telegram: mode });
      if (mode === "gateway") {
        messageCommandMock.mockImplementationOnce(async (opts, _deps, _runtime, owner) =>
          owner?.requestOwner?.("message.action", opts),
        );
      }
      await runSendAction({ channel: "telegram" });
      expect(stateOwnerMock).not.toHaveBeenCalled();
      expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
      if (mode === "gateway") {
        expect(requestGateway).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            method: "message.action",
            params: expect.objectContaining({ channel: "telegram", action: "send" }),
          }),
        );
      } else {
        expect(messageCommandMock).not.toHaveBeenCalled();
        expect(requestGateway).not.toHaveBeenCalled();
        expect(errorMock).toHaveBeenCalledWith(
          expect.stringContaining("Channel telegram is disabled"),
        );
      }
    },
  );

  it.each(["single", "multiple", "mixed"] as const)(
    "leaves omitted channel selection to the Gateway only for delegated adapters (%s)",
    async (scenario) => {
      readGatewayDispatchConfigMock.mockReturnValue({ gateway: { mode: "remote" } });
      mockChannelExecutionModes({
        telegram: "gateway",
        discord: scenario === "mixed" ? "local" : "gateway",
      });
      readCommandConfigSnapshot.mockResolvedValueOnce({
        snapshot: {
          config: {
            gateway: { mode: "remote" },
            channels: {
              telegram: { enabled: false },
              ...(scenario === "single" ? {} : { discord: { enabled: false } }),
            },
          },
        },
      });
      resolveMessageChannelSelectionMock.mockRejectedValueOnce(
        new NoConfiguredMessageChannelError("No local channel"),
      );
      await runSendAction({ channel: undefined });
      expect(stateOwnerMock).not.toHaveBeenCalled();
      expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
      if (scenario === "mixed") {
        expect(messageCommandMock).not.toHaveBeenCalled();
        expect(errorMock).toHaveBeenCalledWith("No local channel");
        return;
      }
      expect(messageCommandMock).toHaveBeenCalledExactlyOnceWith(
        expect.not.objectContaining({ channel: expect.any(String) }),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          requestOwner: expect.any(Function),
          allowedChannels: scenario === "single" ? ["telegram"] : ["telegram", "discord"],
        }),
      );
    },
  );

  it.each(["single", "ambiguous", "local", "dry"] as const)(
    "uses the explicit Gateway for a delegated thread reply with no enabled channel (%s)",
    async (scenario) => {
      const config = {
        gateway: { mode: "remote" },
        channels: {
          telegram: { enabled: false },
          ...(scenario === "ambiguous" ? { discord: { enabled: false } } : {}),
        },
      };
      readGatewayDispatchConfigMock.mockReturnValue({ gateway: { mode: "remote" } });
      readRuntimeConfig.mockResolvedValue(config);
      readCommandConfigSnapshot.mockResolvedValue({ snapshot: { config } });
      getChannelPluginMock.mockImplementation((id: string) => ({
        id,
        actions: {
          resolveCliActionRequest: ({ args }: { args: Record<string, unknown> }) => ({
            action: "send",
            args,
          }),
          resolveExecutionMode: () => (scenario === "local" ? "local" : "gateway"),
        },
      }));
      resolveMessageChannelSelectionMock.mockRejectedValue(
        new NoConfiguredMessageChannelError("No local channel"),
      );
      const target = "-1001:topic:23";
      await runAction("thread-reply", { target, message: "hello", dryRun: scenario === "dry" });
      expect(stateOwnerMock).not.toHaveBeenCalled();
      expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
      if (scenario === "single") {
        expect(messageCommandMock.mock.calls[0]?.[0]).not.toHaveProperty("channel");
        expect(messageCommandMock).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ action: "send", target }),
          expect.anything(),
          expect.anything(),
          expect.objectContaining({
            requestOwner: expect.any(Function),
            allowedChannels: ["telegram"],
          }),
        );
      } else {
        expect(messageCommandMock).not.toHaveBeenCalled();
        expect(errorMock).toHaveBeenCalledOnce();
      }
    },
  );

  it("uses the send arguments to classify explicit Gateway delegation", async () => {
    readGatewayDispatchConfigMock.mockReturnValue({ gateway: { mode: "remote" } });
    const resolveExecutionMode = vi.fn(({ args }: { args: Record<string, unknown> }) =>
      Array.isArray(args.mediaUrls) ? "gateway" : "local",
    );
    getChannelPluginMock.mockReturnValue({ actions: { resolveExecutionMode } });
    await runSendAction({ channel: "line", media: "./diagram.png" });
    expect(resolveExecutionMode).toHaveBeenCalledWith({
      action: "send",
      args: expect.objectContaining({ mediaUrls: ["./diagram.png"] }),
    });
    expect(stateOwnerMock).not.toHaveBeenCalled();
    expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
  });

  it("recognizes a Gateway-owned outbound adapter without an action resolver", async () => {
    readGatewayDispatchConfigMock.mockReturnValue({ gateway: { mode: "remote" } });
    getChannelPluginMock.mockReturnValue({ outbound: { deliveryMode: "gateway" } });
    await runSendAction({ channel: "sms" });
    expect(stateOwnerMock).not.toHaveBeenCalled();
    expect(messageCommandMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channel: "sms", action: "send" }),
      expect.anything(),
      expect.anything(),
    );
  });

  it.each([false, true])(
    "holds offline custody through explicit-endpoint direct send and shutdown (sendFails=%s)",
    async (sendFails) => {
      readGatewayDispatchConfigMock.mockReturnValue({ gateway: { mode: "remote" } });
      registerStopHook();
      const ownerReleased = vi.fn();
      stateOwnerMock.mockImplementationOnce(async (options) => {
        try {
          return await options.runLocal(offlineOwner);
        } finally {
          ownerReleased();
        }
      });
      if (sendFails) {
        messageCommandMock.mockRejectedValueOnce(new Error("send failed"));
      }
      await runSendAction({ channel: "matrix" });
      expect(resolveMessageChannelSelectionMock).toHaveBeenCalledExactlyOnceWith({
        cfg: {},
        channel: "matrix",
        accountResolution: "read_only",
        allowBootstrap: false,
      });
      expect(releasePluginInspectionMock).toHaveBeenCalledBefore(stateOwnerMock);
      expect(stateOwnerMock).toHaveBeenCalledBefore(loadPluginRegistryHandleMock);
      expect(loadPluginRegistryHandleMock).toHaveBeenCalledBefore(messageCommandMock);
      expect(messageCommandMock).toHaveBeenCalledBefore(runGatewayStopMock);
      expect(runGatewayStopMock).toHaveBeenCalledBefore(ownerReleased);
      expect(exitMock).toHaveBeenCalledExactlyOnceWith(sendFails ? 1 : 0);
    },
  );

  it("uses the live owner for an explicit-endpoint direct send without command plugin hooks", async () => {
    readGatewayDispatchConfigMock.mockReturnValue({ gateway: { mode: "remote" } });
    registerStopHook();
    const requestOwner = vi.fn();
    stateOwnerMock.mockImplementationOnce(async (options) => {
      const visit = options.onForeignOwner;
      assert(typeof visit === "function");
      return await visit({ ...offlineOwner, requestOwner });
    });
    await runSendAction({ channel: "matrix" });
    expect(releasePluginInspectionMock).toHaveBeenCalledBefore(stateOwnerMock);
    expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
    expect(runGatewayStopMock).not.toHaveBeenCalled();
    expect(messageCommandMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channel: "matrix", action: "send" }),
      expect.anything(),
      expect.anything(),
      { config: {}, requestOwner },
    );
  });

  it.each([
    { name: "sent", status: "sent" as const, exitCode: 0 },
    { name: "suppressed", status: "suppressed" as const, exitCode: 1 },
    { name: "failed", status: "failed" as const, exitCode: 1 },
    { name: "partial_failed", status: "partial_failed" as const, exitCode: 1 },
    { name: "dry-run", status: undefined, dryRun: true, exitCode: 0 },
  ])("propagates $name send outcomes", async ({ status, dryRun, exitCode }) => {
    const sendResult = {
      channel: "discord",
      to: "channel:123",
      via: "direct" as const,
      mediaUrl: null,
      deliveryStatus: status,
    };
    mockResult("send", sendResult, {
      channel: "discord",
      to: "channel:123",
      sendResult,
      dryRun: Boolean(dryRun),
    });
    await runSendAction({ target: "channel:123", dryRun });
    expect(exitMock).toHaveBeenCalledWith(exitCode);
  });

  it.each(["", "   "])("rejects blank channel %j before startup", async (channel) => {
    await expect(
      parseAction("send", { ...baseSendOptions, channel, target: "channel:123" }),
    ).rejects.toThrow("--channel must not be blank");
    expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
    expect(messageCommandMock).not.toHaveBeenCalled();
  });

  it.each([
    ["disabled reaction", "react", { ok: false, hint: "Reactions are disabled." }, 1],
    ["rejected added reaction", "react", { ok: false, warning: "Unavailable", added: "✅" }, 1],
    ["rejected delete", "delete", { ok: false, deleted: false, warning: "Not deleted" }, 1],
    ["rejected send", "send", { ok: false, error: "Message rejected" }, 1],
    ["successful reaction", "react", { ok: true, added: "✅" }, 0],
    ["legacy reaction", "react", { added: "✅" }, 0],
    ["non-boolean outcome", "react", { ok: "false", added: "✅" }, 0],
    ["dry-run", "react", { ok: false, error: "Not executed" }, 0],
  ] as const)("propagates %s", async (name, action, payload, exitCode) => {
    const dryRun = name === "dry-run";
    mockResult(action, payload, { handledBy: "plugin", dryRun });
    const opts = {
      react: { messageId: "456", emoji: "✅" },
      delete: { messageId: "456" },
      send: { message: "hello" },
    }[action];
    await runAction(action, { channel: "telegram", target: "123", ...opts, dryRun });
    expect(exitMock).toHaveBeenCalledWith(exitCode);
  });

  it.each([
    ["123", "configured-channel"],
    ["discord:channel:12345", "discord"],
  ])("scopes plugin loading for target %s", async (target, pluginId) => {
    await runSendAction({ channel: undefined, target });
    expectRegistryLoad([pluginId]);
  });

  it("keeps unknown actions on the local preload path", async () => {
    getChannelPluginMock.mockReturnValue({
      id: "discord",
      actions: {
        resolveExecutionMode: () => "gateway",
        resolveCliActionRequest: ({ args }: { args: Record<string, unknown> }) => ({
          action: "custom-action",
          args,
        }),
      },
    });
    await runAction("thread-create", { ...baseSendOptions, target: "channel:12345" });
    expectRegistryLoad(["discord"]);
    expectMessageCommandOptions({ action: "custom-action" });
  });

  it("preloads when the scoped channel plugin is not cheaply available", async () => {
    getChannelPluginMock.mockReturnValue(undefined);
    await runSendAction({ target: "channel:12345" });
    expectRegistryLoad(["discord"]);
  });

  it.each([
    { channel: "discord", target: "channel:12345" },
    { channel: undefined, target: "telegram:12345" },
    {
      channel: "telegram",
      account: "default",
      target: "@ops",
      media: "./diagram.png",
      presentation: '{"blocks":[{"type":"buttons","buttons":[{"label":"OK","value":"ok"}]}]}',
      delivery: '{"pin":true}',
      forceDocument: true,
    },
  ])("skips local preload for gateway-owned send to $target", async (options) => {
    const rootStop = registerRootStopHook();
    mockChannelExecutionModes({ discord: "gateway", telegram: "gateway" });
    const { account, media, ...opts } = { account: undefined, media: undefined, ...options };
    await runSendAction({ account, media, ...opts });
    expectConfigReady("send", true);
    expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
    const { channel, ...expectedOpts } = opts;
    expectMessageCommandOptions({
      action: "send",
      ...expectedOpts,
      ...(channel === undefined ? {} : { channel }),
      accountId: account,
      message: "hi",
      mediaUrls: media ? [media] : undefined,
    });
    expect(rootStop).not.toHaveBeenCalled();
    expect(exitMock).toHaveBeenCalledWith(0);
  });

  it("keeps Telegram dry-runs on the local preload path for local validation", async () => {
    await runSendAction({ channel: "telegram", target: "@ops", dryRun: true });
    expectConfigReady("send", false);
    expectRegistryLoad(["telegram"]);
    expect(messageCommandMock).toHaveBeenCalledTimes(1);
    expect(stateOwnerMock).not.toHaveBeenCalled();
  });

  it("exits with failure when plugin registry loading fails before dispatch", async () => {
    loadPluginRegistryHandleMock.mockImplementationOnce(() => {
      throw new Error("plugin load failed");
    });
    await runSendAction();
    expect(messageCommandMock).not.toHaveBeenCalled();
    expect(errorMock).toHaveBeenCalledWith("plugin load failed");
    expect(exitMock).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("reports JSON config failures once before plugin loading or message dispatch", async () => {
    const error = new Error("config admission failed");
    ensureConfigReadyMock.mockRejectedValueOnce(error);
    await withConsoleLogsRoutedToStderrForJson(
      ["node", "openclaw", "message", "send", "--json"],
      async () => {
        applyResolvedCommandOutputMode(true);
        const caught = await parseAction("send", { ...baseSendOptions, json: true }).catch(
          (err: unknown) => err,
        );
        assert.instanceOf(caught, ReportedCliCommandError);
        expect(caught.cause).toBe(error);
        expect(formatCliJsonFailure(caught)).toEqual({
          ok: false,
          error: { type: "cli_error", message: "config admission failed" },
        });
      },
    );
    expectConfigReady("send", false, true);
    expect(loadPluginRegistryHandleMock).not.toHaveBeenCalled();
    expect(messageCommandMock).not.toHaveBeenCalled();
    expect(errorMock).toHaveBeenCalledExactlyOnceWith("config admission failed");
    expect(exitMock).not.toHaveBeenCalled();
  });

  it("rejects conflicting poll visibility flags before loading channel plugins", async () => {
    const opts = { channel: "telegram", target: "123", pollAnonymous: true, pollPublic: true };
    const error = "--poll-anonymous and --poll-public are mutually exclusive.";
    await expectRejectedBeforeDispatch(parseAction("poll", opts), error);
  });

  it.each([
    ["poll", "pollDurationHours", "1.5", "--poll-duration-hours must be a positive integer."],
    ["poll", "pollDurationSeconds", "60s", "--poll-duration-seconds must be a positive integer."],
    ["timeout", "durationMin", "5m", "--duration-min must be a non-negative integer."],
    ["ban", "deleteDays", "7d", "--delete-days must be a non-negative integer."],
    ["read", "limit", "10x", "--limit must be a positive integer."],
    ["search", "limit", "10x", "--limit must be a positive integer."],
    ["list-pins", "limit", "10x", "--limit must be a positive integer."],
    ["reactions", "limit", "10x", "--limit must be a positive integer."],
    ["thread-create", "autoArchiveMin", "60m", "--auto-archive-min must be a positive integer."],
    ["thread-list", "limit", "10x", "--limit must be a positive integer."],
    ["poll", "pollDurationHours", "0", "--poll-duration-hours must be a positive integer."],
    ["poll", "pollDurationSeconds", "-1", "--poll-duration-seconds must be a positive integer."],
    ["timeout", "durationMin", "", "--duration-min must be a non-negative integer."],
    ["ban", "deleteDays", Number.NaN, "--delete-days must be a non-negative integer."],
    ["read", "limit", 1.2, "--limit must be a positive integer."],
    ["thread-create", "autoArchiveMin", null, "--auto-archive-min must be a positive integer."],
  ] as const)("rejects invalid %s %s=%s", async (action, key, value, error) => {
    await expectRejectedBeforeDispatch(
      parseAction(action, {
        ...baseSendOptions,
        ...(action === "thread-list" ? {} : { guildId: "g" }),
        userId: "u",
        query: "hello",
        messageId: "m",
        [key]: value,
      }),
      error,
    );
  });

  it.each([
    ["ban", "deleteDays"],
    ["timeout", "durationMin"],
  ])("allows zero %s duration", async (action, key) => {
    const opts = { guildId: "g", userId: "u", [key]: "0" };
    await runAction(action, opts);
    expect(errorMock).not.toHaveBeenCalled();
    expectMessageCommandOptions({ action, ...opts });
    expect(exitMock).toHaveBeenCalledWith(0);
  });

  it("finalizes only the command's registry when a process root also has hooks", async () => {
    const rootStop = registerRootStopHook();
    registerStopHook();
    await runSendAction();
    expectConfigReady("send", false);
    expectRegistryLoad(["discord"]);
    expect(exitMock).toHaveBeenCalledExactlyOnceWith(0);
    expect(runGatewayStopMock).toHaveBeenCalledOnce();
    expect(runGatewayStopMock).toHaveBeenCalledWith({ reason: "cli message action complete" }, {});
    expect(runGatewayStopMock).toHaveBeenCalledBefore(exitMock);
    expect(rootStop).not.toHaveBeenCalled();
  });

  it("skips gateway_stop hooks for read-only message reads", async () => {
    registerStopHook();
    await runAction("read", { channel: "discord", target: "channel:123", limit: 1 });
    expect(runGatewayStopMock).not.toHaveBeenCalled();
    expect(exitMock).toHaveBeenCalledWith(0);
  });

  it("runs gateway_stop hooks on failure before exit(1)", async () => {
    registerStopHook();
    messageCommandMock.mockRejectedValueOnce(new Error("send failed"));
    await runSendAction();
    expect(runGatewayStopMock).toHaveBeenCalledWith({ reason: "cli message action complete" }, {});
    expect(runGatewayStopMock).toHaveBeenCalledBefore(exitMock);
    expect(errorMock).toHaveBeenCalledWith("send failed");
    expect(exitMock).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("runs gateway_stop hooks before exit(1) for a failed broadcast result", async () => {
    registerStopHook();
    mockResult("broadcast", {
      results: [
        { channel: "telegram", to: "123", ok: true },
        { channel: "telegram", to: "456", ok: false, error: "delivery failed" },
      ],
    });
    await runAction("broadcast", {
      channel: "telegram",
      targets: ["123", "456"],
      message: "hi",
    });
    expect(runGatewayStopMock).toHaveBeenCalledOnce();
    expect(runGatewayStopMock).toHaveBeenCalledBefore(exitMock);
    expect(exitMock).toHaveBeenCalledExactlyOnceWith(1);
  });

  it.each([0, 1])("logs gateway_stop failure and preserves exit code %s", async (exitCode) => {
    registerStopHook();
    if (exitCode === 1) {
      messageCommandMock.mockRejectedValueOnce(new Error("send failed"));
    }
    runGatewayStopMock.mockRejectedValueOnce(new Error("hook failed"));
    await runSendAction();
    if (exitCode === 1) {
      expect(errorMock).toHaveBeenCalledWith("send failed");
    }
    expect(hookErrorMock).toHaveBeenCalledWith(expect.stringContaining("hook failed"));
    expect(exitMock).toHaveBeenCalledWith(exitCode);
  });

  it.each([
    ["poll", "acct-1", "acct-1"],
    ["send", 42, undefined],
  ] as const)("maps the %s account %s to accountId", async (action, account, accountId) => {
    await runAction(action, { ...baseSendOptions, account });
    expectMessageCommandOptions({ action, ...baseSendOptions, accountId });
  });
});
