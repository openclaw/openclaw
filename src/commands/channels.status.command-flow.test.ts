import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { retainGatewayResponsePayload } from "../../packages/gateway-client/src/protocol-request.js";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";

vi.mock("../cli/daemon-cli/diagnostic-readiness.js", () => ({
  waitForGatewayDiagnosticReadiness: vi.fn(async () => undefined),
}));
import { validateChannelsStatusParams } from "../../packages/gateway-protocol/src/index.js";
import { waitForGatewayDiagnosticReadiness } from "../cli/daemon-cli/diagnostic-readiness.js";
import { ExpectedCliError } from "../cli/expected-cli-error.js";
import * as gatewayRpcRuntime from "../cli/gateway-rpc.runtime.js";
import * as profile from "../cli/profile.js";
import * as configFile from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { makeMeta } from "../flows/channel-setup.test-helpers.js";
import { GatewaySecretRefUnavailableError } from "../gateway/credentials.js";
import { GatewayTransportError } from "../gateway/transport-error.js";
import type { resolveMissingOfficialExternalChannelPluginRepairHints } from "../plugins/official-external-plugin-repair-hints.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { settlesWithin } from "../shared/settle-within.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { channelsStatusCommand } from "./channels/status.js";
import { createCapturingTestRuntime } from "./test-runtime-config-helpers.js";

const mocks = vi.hoisted(() => ({
  callGateway: vi.fn(),
  isImplicitLocalGatewayTarget: vi.fn<(opts: object) => Promise<boolean>>(),
  resolveCommandConfigWithSecrets: vi.fn(),
  requireValidConfigFileSnapshot: vi.fn(),
  listChannelPlugins: vi.fn(),
  listConfiguredAnnounceChannelIdsForConfig: vi.fn((_params: unknown) => ["discord"]),
  repairHints: vi.fn<typeof resolveMissingOfficialExternalChannelPluginRepairHints>(() => []),
}));

// mock-isolation: Status command tests supply Gateway replies and target locality without a real Gateway.
vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => mocks.callGateway(opts),
  isImplicitLocalGatewayTarget: mocks.isImplicitLocalGatewayTarget,
}));

vi.mock("../cli/command-config-resolution.js", () => ({
  resolveCommandConfigWithSecrets: async (opts: {
    runtime?: { log: (message: string) => void };
  }) => {
    const result = await mocks.resolveCommandConfigWithSecrets(opts);
    for (const entry of result?.diagnostics ?? []) {
      opts.runtime?.log(`[secrets] ${entry}`);
    }
    return result;
  },
}));

vi.mock("./config-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config-validation.js")>()),
  requireValidConfigFileSnapshot: (runtime: unknown) =>
    mocks.requireValidConfigFileSnapshot(runtime),
}));

vi.mock("../plugins/channel-plugin-ids.js", () => ({
  listExplicitConfiguredChannelIdsForConfig: (config: { channels?: Record<string, unknown> }) =>
    Object.keys(config.channels ?? {}),
  listConfiguredAnnounceChannelIdsForConfig: (params: unknown) =>
    mocks.listConfiguredAnnounceChannelIdsForConfig(params),
}));

vi.mock("../plugins/official-external-plugin-repair-hints.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/official-external-plugin-repair-hints.js")>()),
  resolveMissingOfficialExternalChannelPluginRepairHints: mocks.repairHints,
}));

vi.mock("../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/plugins/index.js")>()),
  normalizeChannelId: () => null,
}));

vi.mock("../channels/plugins/read-only.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/plugins/read-only.js")>()),
  listReadOnlyChannelPluginsForConfigAsync: () => mocks.listChannelPlugins(),
}));

vi.mock("../cli/command-secret-targets.js", () => ({
  getConfiguredChannelsCommandSecretTargetIds: () => [],
}));

function unresolvedAccount() {
  return {
    accountId: "default",
    enabled: true,
    configured: true,
    tokenSource: "config",
    tokenStatus: "configured_unavailable",
  };
}

function createGatewayTransportError(message = "Gateway not reachable (ECONNREFUSED).") {
  return new GatewayTransportError({
    kind: "closed",
    message,
    connectionDetails: {
      url: "ws://127.0.0.1:18997",
      urlSource: "local loopback",
      message: "Gateway target: ws://127.0.0.1:18997",
    },
  });
}

function fallbackConfig(
  config: OpenClawConfig & { secretResolved?: boolean },
  resolved = config,
  diagnostics: string[] = [],
) {
  mocks.requireValidConfigFileSnapshot.mockResolvedValue({ path: "/tmp/openclaw.json", config });
  mocks.resolveCommandConfigWithSecrets.mockResolvedValue({
    resolvedConfig: resolved,
    effectiveConfig: resolved,
    diagnostics,
  });
}

describe("channelsStatusCommand SecretRef fallback flow", () => {
  beforeEach(() => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    vi.mocked(waitForGatewayDiagnosticReadiness).mockReset();
    vi.mocked(waitForGatewayDiagnosticReadiness).mockResolvedValue(undefined);
    mocks.callGateway.mockReset();
    mocks.resolveCommandConfigWithSecrets.mockReset();
    mocks.requireValidConfigFileSnapshot.mockReset();
    mocks.listChannelPlugins.mockReset();
    mocks.repairHints.mockReset();
    mocks.listConfiguredAnnounceChannelIdsForConfig.mockReset();
    mocks.listChannelPlugins.mockReturnValue([
      {
        id: "discord",
        meta: makeMeta("discord", "Discord"),
        config: {
          listAccountIds: () => ["default"],
          inspectAccount: unresolvedAccount,
          resolveAccount: unresolvedAccount,
        },
      },
    ]);
  });

  it("preserves a Gateway rejection instead of reporting it unreachable", async () => {
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const error = new GatewayClientRequestError({
      code: "INVALID_REQUEST",
      message: "unknown channel: missing-channel",
    });
    retainGatewayResponsePayload(error, undefined);
    mocks.callGateway.mockRejectedValueOnce(error);

    await expect(
      channelsStatusCommand({ channel: "missing-channel", json: false }, runtime),
    ).rejects.toBe(error);
    expect(mocks.requireValidConfigFileSnapshot).not.toHaveBeenCalled();
    expect(mocks.resolveCommandConfigWithSecrets).not.toHaveBeenCalled();
    expect(runtime.error).not.toHaveBeenCalled();
  });

  it("does not publish config-only status after cancellation during fallback", async () => {
    const scope = new AsyncWorkScope();
    const reason = new Error("Status interrupted");
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    mocks.callGateway.mockRejectedValueOnce(createGatewayTransportError());
    fallbackConfig({ channels: {} });
    mocks.resolveCommandConfigWithSecrets.mockImplementationOnce(async () => {
      scope.beginClose(reason);
      return { resolvedConfig: {}, effectiveConfig: {}, diagnostics: [] };
    });

    await expect(
      scope.run(() => channelsStatusCommand({ probe: true, json: true }, runtime)),
    ).rejects.toBe(reason);
    expect(runtime.log).not.toHaveBeenCalled();
    expect(runtime.error).not.toHaveBeenCalled();
    await scope.drain();
  });

  it("sends valid channel RPC parameters after fractional startup timing", async () => {
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    vi.mocked(waitForGatewayDiagnosticReadiness).mockImplementationOnce(async () => {
      vi.spyOn(performance, "now").mockReturnValue(1250.25);
      return {
        healthy: true,
        waitOutcome: "healthy",
        elapsedMs: 1250.25,
        runtime: { status: "running", pid: 42 },
        portUsage: { port: 18789, status: "busy", listeners: [{ pid: 42 }], hints: [] },
        staleGatewayPids: [],
      };
    });
    mocks.callGateway.mockResolvedValueOnce({});

    await channelsStatusCommand(
      { channel: "imsg", probe: true, json: true, timeout: "5000" },
      runtime,
    );

    expect(mocks.callGateway).toHaveBeenCalledOnce();
    const request = mocks.callGateway.mock.calls[0]?.[0];
    expect(validateChannelsStatusParams(request?.params)).toBe(true);
    expect(request?.params.channel).toBe("imsg");
    expect(request?.params.timeoutMs).toBe(3750);
    expect(request?.timeoutMs).toBe(3750);
    expect(request?.sharedStateMode).toBe("read-only");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports pending startup in JSON without falling back to a Gateway error", async () => {
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    vi.mocked(waitForGatewayDiagnosticReadiness).mockResolvedValueOnce({
      healthy: false,
      waitOutcome: "still-starting",
      startupPhase: "startup-sidecars",
      elapsedMs: 60_000,
      runtime: { status: "running", pid: 42 },
      portUsage: { port: 18789, status: "busy", listeners: [], hints: [] },
      staleGatewayPids: [],
    });
    await channelsStatusCommand({ probe: true, json: true }, runtime);
    expect(runtime.log.mock.calls.map(([message]) => JSON.parse(message))).toEqual([
      { status: "starting", startupPhase: "startup-sidecars" },
    ]);
    expect(runtime.error).not.toHaveBeenCalled();
    expect(mocks.callGateway).not.toHaveBeenCalled();
    expect(mocks.requireValidConfigFileSnapshot).not.toHaveBeenCalled();
  });

  describe("online missing official external plugin hints", () => {
    const installSpec = "@openclaw/discord";
    const installTarget = `npm:${installSpec}`;
    const installCommand = `openclaw plugins install ${installTarget}`;
    const discordRepairHint = {
      pluginId: "discord",
      channelId: "discord",
      label: "Discord",
      installSpec,
      installTarget,
      installCommand,
      doctorFixCommand: "openclaw doctor --fix",
      repairHint: `Install the official external plugin with: ${installCommand}.`,
    };
    const config = { channels: { discord: { token: "test-token" } } } satisfies OpenClawConfig;

    const configPath = path.resolve("profile", "openclaw.json");
    const applied = {
      configRevisionHash: "revision-a",
      appliedConfigHash: "revision-a",
      runtimeConfig: {},
    };
    const request = vi.fn<
      (
        method: string,
        params: unknown,
        options: { signal: AbortSignal },
      ) => Promise<{
        path?: string;
        configRevisionHash?: string | null;
        appliedConfigHash?: string | null;
        runtimeConfig?: Pick<OpenClawConfig, "plugins">;
      }>
    >();

    function respondWith(
      payload: Record<string, unknown>,
      connectionError?: Error,
      connection = new AbortController().signal,
    ) {
      mocks.callGateway.mockImplementation(
        async ({
          onResponse,
        }: {
          onResponse?: (
            rpc: typeof request,
            signal: AbortSignal,
            result: typeof payload,
          ) => Promise<void>;
        }) => {
          await onResponse?.(request, connection, payload);
          if (connectionError) {
            throw connectionError;
          }
          return payload;
        },
      );
    }

    beforeEach(() => {
      request.mockReset().mockResolvedValue({ path: configPath, ...applied });
      mocks.isImplicitLocalGatewayTarget.mockReset().mockResolvedValue(true);
      vi.spyOn(configFile, "readConfigFileSnapshot");
      vi.mocked(configFile.readConfigFileSnapshot, { partial: true }).mockResolvedValue({
        path: configPath,
        valid: true,
        config,
      });
      vi.spyOn(gatewayRpcRuntime, "prepareCliGatewayStateAccess").mockResolvedValue(undefined);
    });

    it("reports a missing Discord plugin instead of empty local Gateway status", async () => {
      respondWith({ channelAccounts: {} });
      mocks.repairHints.mockReturnValueOnce([discordRepairHint]);
      const { runtime, logs } = createCapturingTestRuntime();

      await channelsStatusCommand({}, runtime);

      const output = logs.join("\n");
      expect(output).toContain("Gateway reachable.");
      expect(output).toContain("Configured channels without reported accounts:");
      expect(output).toContain(installCommand);
      expect(request).toHaveBeenCalledExactlyOnceWith(
        "config.get",
        {},
        { signal: expect.any(AbortSignal) },
      );
      expect(output).not.toContain("no configured chat channels");
      expect(mocks.isImplicitLocalGatewayTarget).toHaveBeenCalledExactlyOnceWith({});
      expect(configFile.readConfigFileSnapshot).toHaveBeenCalledExactlyOnceWith({ observe: false });
      expect(mocks.resolveCommandConfigWithSecrets).not.toHaveBeenCalled();
    });

    it("recognizes a state directory alias and rejects a separate config with identical contents", async () => {
      await withTempDir("channels-status-path-", async (root) => {
        const state = path.join(root, "state");
        const alias = path.join(root, "alias");
        const file = path.join(state, "openclaw.json");
        const copy = path.join(root, "copy.json");
        await fs.mkdir(state);
        await fs.writeFile(file, JSON.stringify(config));
        await fs.copyFile(file, copy);
        await fs.symlink(state, alias, "junction");
        vi.mocked(configFile.readConfigFileSnapshot, { partial: true }).mockResolvedValue({
          path: path.join(alias, "openclaw.json"),
          valid: true,
          config,
        });
        respondWith({ channelAccounts: {} });
        mocks.repairHints.mockReturnValue([discordRepairHint]);

        for (const gatewayPath of [file, copy]) {
          request.mockResolvedValueOnce({ path: gatewayPath, ...applied });
          const { runtime, logs } = createCapturingTestRuntime();
          await channelsStatusCommand({}, runtime);
          const output = logs.join("\n");
          expect(output).toContain("Gateway reachable.");
          expect(output.includes(installCommand)).toBe(gatewayPath === file);
          expect(output.includes("no configured chat channels")).toBe(gatewayPath === copy);
        }
      });
    });

    it("reports a missing Discord plugin after existing local Gateway account rows", async () => {
      const configured = { channels: { ...config.channels, matrix: { enabled: true } } };
      const payload = {
        channelLabels: { MATRIX: "Matrix" },
        channelAccounts: {
          MATRIX: [{ accountId: "default", configured: true, running: true }],
        },
      };
      respondWith(payload);
      vi.mocked(configFile.readConfigFileSnapshot, { partial: true }).mockResolvedValueOnce({
        path: configPath,
        valid: true,
        config: configured,
      });
      mocks.repairHints.mockReturnValueOnce([discordRepairHint]);
      const { runtime, logs } = createCapturingTestRuntime();

      await channelsStatusCommand({ probe: true }, runtime);

      const output = logs.join("\n");
      expect(output).toContain("- Matrix default:");
      expect(output).toMatch(
        /- Matrix default:[^\n]*\n\n[^\n]*Configured channels without reported accounts:/,
      );
      expect(output).toContain(installCommand);
      expect(mocks.repairHints).toHaveBeenCalledExactlyOnceWith({
        config: configured,
        channelIds: ["discord"],
      });

      vi.mocked(configFile.readConfigFileSnapshot).mockRejectedValueOnce(
        new Error("Config snapshot unavailable"),
      );
      const next = createCapturingTestRuntime();
      await channelsStatusCommand({ probe: true }, next.runtime);

      const nextOutput = next.logs.join("\n");
      expect(configFile.readConfigFileSnapshot).toHaveBeenCalledTimes(2);
      expect(nextOutput).toContain("Gateway reachable.");
      expect(nextOutput).toContain("- Matrix default:");
      expect(nextOutput).not.toContain("Configured channels without reported accounts:");
      expect(nextOutput).not.toContain("Gateway not reachable");
      expect(next.errors).toEqual([]);
    });

    it("uses the Gateway denylist and preserves other install advice", async () => {
      respondWith({ channelAccounts: {} });
      vi.mocked(configFile.readConfigFileSnapshot, { partial: true }).mockResolvedValueOnce({
        path: configPath,
        valid: true,
        config: {
          channels: { ...config.channels, feishu: { enabled: true } },
          plugins: { deny: ["feishu"] },
        },
      });
      request.mockResolvedValueOnce({
        path: configPath,
        ...applied,
        runtimeConfig: { plugins: { deny: ["discord"] } },
      });
      const feishuInstall = "openclaw plugins install npm:@openclaw/feishu";
      mocks.repairHints.mockReturnValueOnce([
        discordRepairHint,
        {
          ...discordRepairHint,
          channelId: "feishu",
          pluginId: "feishu",
          label: "Feishu",
          installSpec: "@openclaw/feishu",
          installTarget: "npm:@openclaw/feishu",
          installCommand: feishuInstall,
          repairHint: feishuInstall,
        },
      ]);
      const { runtime, logs } = createCapturingTestRuntime();
      await channelsStatusCommand({}, runtime);
      const output = logs.join("\n");
      expect(output).toContain("Discord: Configured, but blocked by plugins.deny.");
      expect(output).not.toContain(installCommand);
      expect(output).toContain(feishuInstall);
    });

    it.each([
      { setting: "plugins.enabled=false", plugins: { enabled: false } },
      {
        setting: "plugins.entries.discord.enabled=false",
        plugins: { entries: { discord: { enabled: false } } },
      },
    ])("explains $setting instead of suggesting an install", async ({ setting, plugins }) => {
      respondWith({ channelAccounts: {} });
      request.mockResolvedValueOnce({
        path: configPath,
        ...applied,
        runtimeConfig: { plugins },
      });
      mocks.repairHints.mockReturnValueOnce([discordRepairHint]);
      const { runtime, logs } = createCapturingTestRuntime();
      await channelsStatusCommand({}, runtime);
      const output = logs.join("\n");
      expect(output).toContain(`Discord: Configured, but blocked by ${setting}.`);
      expect(output).not.toContain(installCommand);
    });

    it.each(["deadline", "interrupt"] as const)(
      "settles on %s while the optional config read is still pending",
      async (cause) => {
        const scope = new AsyncWorkScope();
        const deadline = new AbortController();
        const reason = new Error(cause);
        const readStarted = Promise.withResolvers<void>();
        const releaseRead = Promise.withResolvers<void>();
        const { runtime, logs, errors } = createCapturingTestRuntime();
        respondWith(
          { channelAccounts: { matrix: [{ accountId: "work", configured: true }] } },
          reason,
          cause === "interrupt" ? scope.signal : deadline.signal,
        );
        vi.mocked(configFile.readConfigFileSnapshot, { partial: true }).mockImplementationOnce(
          async () => {
            if (cause === "interrupt") {
              scope.beginClose(reason);
            } else {
              deadline.abort(reason);
            }
            readStarted.resolve();
            await releaseRead.promise;
            return { path: configPath, valid: true, config };
          },
        );
        const outcome = scope
          .run(() => channelsStatusCommand({}, runtime))
          .catch((error: unknown) => error);
        try {
          await readStarted.promise;
          expect(await settlesWithin(outcome, 1000)).toBe(true);
          if (cause === "interrupt") {
            expect(await outcome).toBe(reason);
            expect(logs.join("\n")).not.toContain("Gateway reachable.");
          } else {
            expect(await outcome).toBeUndefined();
            expect(logs.join("\n")).toContain("matrix work");
          }
          expect(errors).toEqual([]);
          expect(mocks.requireValidConfigFileSnapshot).not.toHaveBeenCalled();
        } finally {
          releaseRead.resolve();
          await outcome;
        }
        expect(request).not.toHaveBeenCalled();
      },
    );

    it("preserves the status reply if the connection closes during config verification", async () => {
      respondWith({ channelAccounts: {} }, new Error("connection closed"));
      mocks.repairHints.mockReturnValueOnce([discordRepairHint]);
      request.mockRejectedValueOnce(new Error("connection closed"));
      const { runtime, logs, errors } = createCapturingTestRuntime();
      await channelsStatusCommand({}, runtime);
      const output = logs.join("\n");
      expect(output).toContain("Gateway reachable.");
      expect(output).not.toContain(installCommand);
      expect(errors).toEqual([]);
    });

    it.each([
      { name: "only the CLI discovers the plugin", channelAccounts: {}, missingIds: ["discord"] },
      {
        name: "the Gateway reports zero accounts",
        channelAccounts: { DISCORD: [] },
        missingIds: [],
      },
    ])("reports configured Discord when $name", async ({ channelAccounts, missingIds }) => {
      respondWith({ channelAccounts });
      mocks.repairHints.mockImplementation(({ channelIds }) =>
        channelIds.includes("discord") && "DISCORD" in channelAccounts ? [discordRepairHint] : [],
      );
      const { runtime, logs } = createCapturingTestRuntime();
      await channelsStatusCommand({}, runtime);
      const output = logs.join("\n");
      expect(output).toContain("Discord: Configured, but the Gateway reported no account.");
      expect(output).not.toContain("Missing official external plugins:");
      expect(output).not.toContain("no configured chat channels");
      expect(output).not.toContain(installCommand);
      expect(mocks.repairHints).toHaveBeenCalledWith({ config, channelIds: missingIds });
    });

    it.each([
      { name: "whose status failed", channelAccounts: {}, plugins: {} },
      {
        name: "provided by another plugin",
        channelAccounts: { discord: [] },
        plugins: { deny: ["discord"] },
      },
    ])(
      "gives no install or policy advice for a Gateway channel $name",
      async ({ channelAccounts, plugins }) => {
        respondWith({ channelOrder: ["discord"], channelAccounts });
        request.mockResolvedValueOnce({
          path: configPath,
          ...applied,
          runtimeConfig: { plugins },
        });
        mocks.repairHints.mockImplementation(({ channelIds }) =>
          channelIds.includes("discord") ? [discordRepairHint] : [],
        );
        const { runtime, logs } = createCapturingTestRuntime();
        await channelsStatusCommand({}, runtime);
        const output = logs.join("\n");
        expect(output).toContain("Discord: Configured, but the Gateway reported no account.");
        expect(output).not.toContain("plugins.deny");
        expect(output).not.toContain(installCommand);
      },
    );

    it("keeps empty status when the Gateway has no configured channels", async () => {
      using _ = vi.spyOn(profile, "getSelectedCliProfile").mockReturnValue("default");
      respondWith({ channelAccounts: {} });
      vi.mocked(configFile.readConfigFileSnapshot, { partial: true }).mockResolvedValueOnce({
        path: configPath,
        valid: true,
        config: {},
      });
      const { runtime, logs } = createCapturingTestRuntime();
      await channelsStatusCommand({}, runtime);
      expect(logs.join("\n")).toContain("no configured chat channels");
      expect(logs.join("\n")).toContain("openclaw --profile default channels list --all");
      expect(request).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: "a different config",
        reply: { path: path.resolve("other", "openclaw.json"), ...applied },
      },
      {
        name: "an unapplied edit",
        reply: { path: configPath, ...applied, configRevisionHash: "revision-b" },
      },
      { name: "unknown revisions", reply: { path: configPath } },
      {
        name: "no runtime config",
        reply: { path: configPath, ...applied, runtimeConfig: undefined },
      },
      { name: "an unavailable path", reply: applied },
      { name: "a failed config read", reply: undefined },
    ])("keeps reachable status without local advice for $name", async ({ reply }) => {
      respondWith({ channelAccounts: {} });
      mocks.repairHints.mockReturnValueOnce([discordRepairHint]);
      if (reply) {
        request.mockResolvedValueOnce(reply);
      } else {
        request.mockRejectedValueOnce(new Error("unavailable"));
      }
      const { runtime, logs, errors } = createCapturingTestRuntime();
      await channelsStatusCommand({}, runtime);
      const output = logs.join("\n");
      expect(output).toContain("Gateway reachable.");
      expect(output).not.toContain(installCommand);
      expect(output).not.toContain("Discord:");
      expect(errors).toEqual([]);
    });

    it.each([
      { name: "a remote target", opts: {}, isLocal: false },
      { name: "JSON output", opts: { json: true }, isLocal: true },
      { name: "a single channel selection", opts: { channel: "discord" }, isLocal: true },
    ])("skips local plugin hints for $name", async ({ opts, isLocal }) => {
      const payload = { channelAccounts: {} };
      respondWith(payload);
      mocks.isImplicitLocalGatewayTarget.mockResolvedValueOnce(isLocal);
      const { runtime, logs, errors } = createCapturingTestRuntime();

      await channelsStatusCommand(opts, runtime);

      const output = logs.join("\n");
      if (opts.json) {
        expect(JSON.parse(output)).toEqual(payload);
      } else {
        expect(output).toContain("Gateway reachable.");
      }
      expect(output).not.toContain("Configured channels without reported accounts:");
      expect(errors).toEqual([]);
      expect(gatewayRpcRuntime.prepareCliGatewayStateAccess).not.toHaveBeenCalled();
      expect(configFile.readConfigFileSnapshot).not.toHaveBeenCalled();
      expect(mocks.requireValidConfigFileSnapshot).not.toHaveBeenCalled();
      expect(mocks.repairHints).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    });
  });

  it("keeps read-only fallback output when SecretRefs are unresolved", async () => {
    mocks.callGateway.mockRejectedValue(createGatewayTransportError());
    fallbackConfig({ secretResolved: false, channels: {} }, undefined, [
      "channels status: channels.discord.token is unavailable in this command path; continuing with degraded read-only config.",
    ]);
    const { runtime, logs, errors } = createCapturingTestRuntime();

    await channelsStatusCommand({ probe: false }, runtime);

    expect(errors.join("\n")).toContain("Couldn't connect to OpenClaw.");
    expect(errors.join("\n")).not.toContain("Gateway auth unavailable");
    expect(mocks.resolveCommandConfigWithSecrets).toHaveBeenCalledOnce();
    const configResolutionRequest = mocks.resolveCommandConfigWithSecrets.mock.calls[0]?.[0];
    expect(configResolutionRequest?.commandName).toBe("channels status");
    expect(configResolutionRequest?.mode).toBe("read_only_status");
    expect(
      logs.some((line) =>
        line.includes("[secrets] channels status: channels.discord.token is unavailable"),
      ),
    ).toBe(true);
    const joined = logs.join("\n");
    expect(joined).toContain("Gateway not reachable; showing config-only status.");
    expect(joined).not.toContain("Gateway auth unavailable; showing config-only status.");
    expect(joined).toContain("configured, secret unavailable in this command path");
    expect(joined).toContain("token:config (unavailable)");
  });

  it("labels config-only fallback as auth-unavailable when gateway auth SecretRefs are unresolved", async () => {
    mocks.callGateway.mockRejectedValue(
      new GatewaySecretRefUnavailableError("gateway.auth.password"),
    );
    fallbackConfig({ secretResolved: false, channels: {} });

    const { runtime, logs, errors } = createCapturingTestRuntime();

    await channelsStatusCommand({ probe: false }, runtime);

    const errorOutput = errors.join("\n");
    expect(errorOutput).toContain("Gateway auth unavailable");
    expect(errorOutput).not.toContain("Gateway not reachable");
    const joined = logs.join("\n");
    expect(joined).toContain("Gateway auth unavailable; showing config-only status.");
    expect(joined).not.toContain("Gateway not reachable; showing config-only status.");
    expect(joined).toContain("configured, secret unavailable in this command path");

    const { runtime: jsonRuntime, logs: jsonLogs } = createCapturingTestRuntime();
    await channelsStatusCommand({ json: true, probe: false }, jsonRuntime);
    expect(JSON.parse(jsonLogs.at(-1) ?? "{}").gatewayAuthUnavailable).toBe(true);
  });

  it("resolves config-only repair hints only for the requested channel", async () => {
    mocks.callGateway.mockRejectedValue(new Error("gateway closed"));
    const config = { channels: { feishu: { appId: "cli_xxx" }, matrix: { enabled: true } } };
    fallbackConfig(config);

    mocks.listChannelPlugins.mockReturnValue([]);
    const { runtime } = createCapturingTestRuntime();

    await channelsStatusCommand({ channel: "feishu", probe: false }, runtime);

    expect(mocks.repairHints).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channelIds: ["feishu"] }),
    );
  });

  it("keeps JSON fallback structured without rendering config-only text", async () => {
    mocks.callGateway.mockRejectedValue(
      createGatewayTransportError(
        [
          "gateway timeout after 3000ms",
          "Gateway target: wss://user:pass@gateway.example.com/socket?token=secret-token&keep=visible",
          "Gateway fallback: (wss://fallback-user:fallback-pass@[bad-host/socket?token=fallback-secret&keep=visible)",
          "Source: env OPENCLAW_GATEWAY_URL",
        ].join("\n"),
      ),
    );
    fallbackConfig({ secretResolved: false, channels: {} }, { secretResolved: true, channels: {} });

    const { runtime, logs, errors } = createCapturingTestRuntime();

    await channelsStatusCommand({ channel: "imsg", json: true, probe: false }, runtime);

    expect(mocks.listChannelPlugins).not.toHaveBeenCalled();
    expect(mocks.listConfiguredAnnounceChannelIdsForConfig).toHaveBeenCalledOnce();
    const announceRequest = mocks.listConfiguredAnnounceChannelIdsForConfig.mock.calls[0]?.[0] as
      | {
          config?: { secretResolved?: unknown };
          activationSourceConfig?: { secretResolved?: unknown };
        }
      | undefined;
    expect(announceRequest?.config?.secretResolved).toBe(true);
    expect(announceRequest?.activationSourceConfig?.secretResolved).toBe(false);
    const payload = JSON.parse(logs.at(-1) ?? "{}");
    expect(errors).toEqual([]);
    expect(payload.error).toContain("Gateway target:");
    expect(payload.error).not.toContain("user:pass");
    expect(payload.error).not.toContain("secret-token");
    expect(payload.error).not.toContain("fallback-user:fallback-pass");
    expect(payload.error).not.toContain("fallback-secret");
    expect(payload.gatewayReachable).toBe(false);
    expect(payload.gatewayAuthUnavailable).toBe(false);
    expect(payload.configOnly).toBe(true);
    expect(payload.config).toEqual({ path: "/tmp/openclaw.json", mode: "local" });
    expect(payload.configuredChannels).toStrictEqual([]);
  });

  it.each(["telegrame", "   ", ""])("rejects offline channel %j", async (channel) => {
    mocks.callGateway.mockRejectedValue(createGatewayTransportError());
    fallbackConfig({});
    for (const json of [false, true]) {
      const status = channelsStatusCommand({ channel, json }, createCapturingTestRuntime().runtime);
      await expect(status).rejects.toThrow(ExpectedCliError);
    }
    expect(mocks.callGateway).toHaveBeenCalledTimes(channel.trim() ? 2 : 0);
  });

  it.each(["all", "CustomChat"])("filters JSON fallback channels (%s)", async (channel) => {
    mocks.callGateway.mockRejectedValue(new Error("gateway closed"));
    const channels = channel === "all" ? ["customchat"] : ["customchat", "telegram"];
    fallbackConfig({ channels: { CustomChat: { enabled: true } } });
    mocks.listConfiguredAnnounceChannelIdsForConfig.mockReturnValue(channels);
    const { runtime, logs } = createCapturingTestRuntime();

    await channelsStatusCommand({ channel, json: true, probe: false }, runtime);

    const payload = JSON.parse(logs.at(-1) ?? "{}");
    expect(payload.gatewayReachable).toBe(false);
    expect(payload.configOnly).toBe(true);
    expect(payload.configuredChannels).toStrictEqual(["customchat"]);
    expect(mocks.listChannelPlugins).not.toHaveBeenCalled();
  });
});
