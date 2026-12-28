import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { prepareConfigRuntimeEnv } from "../../config/config-env-vars.js";
import { createManagedRuntimeEnvBase } from "../../config/io.runtime-env.js";
import type { ConfigWriteOptions } from "../../config/io.types.js";
import { prepareConfigWriteValues } from "../../config/io.write-prepare.js";
import { redactConfigSnapshot, REDACTED_SENTINEL } from "../../config/redact-snapshot.js";
import {
  registerManagedRuntimeConfigWriteOwner,
  preflightManagedRuntimeConfigWrite,
} from "../../config/runtime-snapshot.js";
import {
  getRuntimeConfigWriteApplication,
  type RuntimeConfigWriteApplicationStatus,
} from "../../config/runtime-write-application.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { RestartSentinelPayload } from "../../infra/restart-sentinel.js";
import * as sshClient from "../../infra/ssh-client.js";
import { createReloaderHarness, makeWrite } from "../config-reload.test-support.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import {
  createConfigHandlerHarness,
  createConfigWriteSnapshot,
  flushConfigHandlerMicrotasks,
} from "./config.test-helpers.js";
import { expectRpcError, expectRpcResult } from "./rpc-response.test-support.js";
import { bindGatewayRequestHandlerMutationAuthority } from "./session-mutation-guards.js";

const readConfigFileSnapshotForWriteMock = vi.fn();
const writeConfigFileMock = vi.fn();
const precommit =
  vi.fn<
    (params: { sourceConfig: OpenClawConfig; writeOptions?: ConfigWriteOptions }) => Promise<void>
  >();
const runtimeApplication = {
  claimed: true,
  onClaim: vi.fn(),
  outcome: vi.fn<() => RuntimeConfigWriteApplicationStatus>(),
};
const validateConfigObjectWithPluginsMock = vi.fn();
const prepareSecretsRuntimeSnapshotMock = vi.fn();
const scheduleGatewayRestartMock = vi.fn(() => ({
  scheduled: true,
  delayMs: 1_000,
  coalesced: false,
}));
const restartSentinelMocks = vi.hoisted(() => ({
  writeRestartSentinel: vi.fn(async (_payload: RestartSentinelPayload) => undefined),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  createConfigIO: () => ({ configPath: "/tmp/openclaw.json" }),
  writeConfigFile: writeConfigFileMock,
  replaceConfigFile: async (params: {
    sourceConfig: OpenClawConfig;
    writeOptions?: ConfigWriteOptions;
  }) => {
    await precommit(params);
    await writeConfigFileMock(params.sourceConfig, params.writeOptions);
    if (params.writeOptions && runtimeApplication.claimed) {
      const claim = getRuntimeConfigWriteApplication(params.writeOptions)?.claim();
      runtimeApplication.onClaim(claim);
      claim?.settle(runtimeApplication.outcome() ?? "applied");
    }
    return {
      path: "/tmp/openclaw.json",
      previousHash: "base-hash",
      snapshot: createConfigWriteSnapshot(params.sourceConfig),
      nextConfig: params.sourceConfig,
      persistedHash: "next-hash",
      afterWrite: { mode: "auto" },
      followUp: { mode: "auto", requiresRestart: false },
    };
  },
}));

vi.mock("../../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/io.js")>()),
  createConfigIO: () => ({ configPath: "/tmp/openclaw.json" }),
  readConfigFileSnapshotForWrite: readConfigFileSnapshotForWriteMock,
}));

vi.mock("../../config/validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/validation.js")>()),
  validateConfigObjectWithPlugins: validateConfigObjectWithPluginsMock,
}));

const sshHints = {
  "gateway.nodes.ssh.*.identityData": { sensitive: true },
  "gateway.nodes.ssh.*.password": { sensitive: true },
};

vi.mock("../../config/runtime-schema.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/runtime-schema.js")>()),
  loadGatewayConfigRedactionHints: () => sshHints,
  loadGatewayRuntimeConfigSchema: () => ({ uiHints: undefined }),
}));

vi.mock("../../secrets/runtime.js", () => ({
  prepareSecretsRuntimeSnapshot: prepareSecretsRuntimeSnapshotMock,
}));

vi.mock("../../secrets/runtime-state.js", async (orig) => ({
  ...(await orig<typeof import("../../secrets/runtime-state.js")>()),
  getActiveSecretsRuntimeSnapshotState: () => null,
}));

vi.mock("../../infra/restart.js", () => ({
  scheduleGatewayRestart: scheduleGatewayRestartMock,
}));

vi.mock("../../infra/restart-sentinel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/restart-sentinel.js")>()),
  writeRestartSentinel: restartSentinelMocks.writeRestartSentinel,
}));

const { configHandlers } = await import("./config.js");

function tokenAuthConfig(token: string): OpenClawConfig {
  return { gateway: { auth: { mode: "token", token } } };
}

function mockPreviousConfig(config: OpenClawConfig): void {
  readConfigFileSnapshotForWriteMock.mockResolvedValue(createConfigWriteSnapshot(config));
}

function prepareWrite(
  method: string,
  raw: unknown,
  params: Record<string, unknown> = {},
  contextOverrides?: NonNullable<
    Parameters<typeof createConfigHandlerHarness>[0]
  >["contextOverrides"],
) {
  return createConfigHandlerHarness({
    method,
    params: {
      baseHash: "base-hash",
      raw: typeof raw === "string" ? raw : JSON.stringify(raw),
      ...params,
    },
    contextOverrides,
  });
}

async function runWrite(...args: Parameters<typeof prepareWrite>) {
  const harness = prepareWrite(...args);
  await expectDefined(configHandlers[args[0]], args[0])(harness.options);
  await flushConfigHandlerMicrotasks();
  return harness;
}

const ttsConfig: OpenClawConfig = {
  tts: {
    providers: {
      elevenlabs: {
        apiKey: { source: "env", provider: "default", id: "ELEVENLABS_API_KEY" },
      },
    },
  },
};
function mockDegradedTts(reason: string) {
  mockPreviousConfig({});
  prepareSecretsRuntimeSnapshotMock.mockResolvedValueOnce({
    config: ttsConfig,
    degradedOwners: [
      {
        ownerKind: "capability",
        ownerId: "tts",
        state: "unavailable",
        degradationState: "cold",
        paths: ["tts.providers.elevenlabs.apiKey"],
        refKeys: ["env:default:ELEVENLABS_API_KEY"],
        reason,
      },
    ],
  });
}

afterEach(() => vi.clearAllMocks());

beforeEach(() => {
  runtimeApplication.claimed = true;
  validateConfigObjectWithPluginsMock.mockImplementation((config: OpenClawConfig) => ({
    ok: true,
    config,
  }));
  prepareSecretsRuntimeSnapshotMock.mockImplementation(
    async ({ config }: { config: OpenClawConfig }) => ({ config }),
  );
});

it.each(["config.patch", "config.set", "config.apply"])(
  "%s keeps the saved SSH machine when its replacement fails verification",
  async (method) => {
    const ssh = await import("../../agents/bash-tools.exec-ssh.js");
    using verify = vi.spyOn(ssh, "runSshMachineCommand");
    verify.mockResolvedValue({ success: false, timedOut: true });
    const machine = { host: "lab.example", user: "operator", port: 22 };
    mockPreviousConfig({ gateway: { nodes: { ssh: { Lab: machine } } } });
    const { respond } = await runWrite(method, {
      gateway: { nodes: { ssh: { Lab: { ...machine, port: 2222 } } } },
    });
    expectRpcError(respond, { message: expect.stringContaining("Couldn’t connect over SSH") });
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "checks a retyped Devices credential with a logging change: %s",
  async (mixed) => {
    const ssh = await import("../../agents/bash-tools.exec-ssh.js");
    using verify = vi
      .spyOn(ssh, "runSshMachineCommand")
      .mockResolvedValue({ success: false, timedOut: true });
    const machine = { host: "lab.example", user: "operator", port: 22 };
    const patch = (password?: string) => ({
      gateway: { nodes: { ssh: { Lab: { ...machine, ...(password ? { password } : {}) } } } },
    });
    const saved = patch("fixture-value");
    mockPreviousConfig(saved);
    await runWrite("config.patch", patch());
    await runWrite("config.patch", patch(REDACTED_SENTINEL));
    expect(verify).not.toHaveBeenCalled();
    const { respond } = await runWrite("config.patch", {
      ...saved,
      ...(mixed ? { logging: { level: "debug" } } : {}),
    });
    expect(verify).toHaveBeenCalledOnce();
    expectRpcError(respond, { message: expect.stringContaining("Couldn’t connect over SSH") });
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  },
);

it("returns a no-op after rechecking a literal without rewriting the saved file", async () => {
  const ssh = await import("../../agents/bash-tools.exec-ssh.js");
  using verify = vi
    .spyOn(ssh, "runSshMachineCommand")
    .mockResolvedValue({ success: true, exitCode: 0, stdout: "", stderr: "" });
  const machine = { host: "lab.example", user: "operator", port: 22, password: "fixture-value" };
  const saved = { gateway: { nodes: { ssh: { Lab: machine } } } };
  mockPreviousConfig(saved);
  const { respond } = await runWrite("config.patch", saved);
  expect(verify).toHaveBeenCalledOnce();
  expect(writeConfigFileMock).not.toHaveBeenCalled();
  expect(respond.mock.calls[0]).toMatchObject([
    true,
    { ok: true, noop: true, changedPaths: [] },
    undefined,
  ]);
  expect(JSON.stringify(respond.mock.calls)).not.toContain(machine.password);
});

it("saves unrelated settings while an SSH machine secret is invalid", async () => {
  const password = { source: "file", provider: "vault", id: "/lab" } as const;
  const gateway = {
    nodes: { ssh: { Lab: { host: "lab.example", user: "operator", port: 22, password } } },
  };
  mockPreviousConfig({ gateway });
  prepareSecretsRuntimeSnapshotMock.mockImplementationOnce(async ({ config }) => ({
    config,
    degradedOwners: [
      {
        ownerKind: "capability",
        ownerId: "ssh-machine:Lab",
        state: "unavailable",
        paths: ["gateway.nodes.ssh.Lab.password"],
        refKeys: ["file:vault:/lab"],
        reason: "resolved secret value was invalid",
      },
    ],
  }));
  await runWrite("config.patch", { gateway: { ...gateway, controlUi: { basePath: "/ui" } } });
  expect(writeConfigFileMock).toHaveBeenCalledOnce();
});

describe.each(["config.patch", "config.set", "config.apply"])(
  "%s SSH destination edits",
  (method) => {
    const machine = { host: "lab.example", user: "operator", port: 22 };
    const config = <T extends object>(settings: T) => ({
      gateway: { nodes: { ssh: { Lab: settings } } },
    });
    it("checks the accepted machine even when a rejected edit is already on disk", async () => {
      const ssh = await import("../../agents/bash-tools.exec-ssh.js");
      using verify = vi
        .spyOn(ssh, "runSshMachineCommand")
        .mockResolvedValue({ success: true, exitCode: 0, stdout: "", stderr: "" });
      const accepted = config({ ...machine, password: "original-placeholder" });
      const saved = { ...machine, host: "other.example", password: "original-placeholder" };
      const previous = createConfigWriteSnapshot(config(saved));
      readConfigFileSnapshotForWriteMock.mockResolvedValue(previous);
      const unregister = registerManagedRuntimeConfigWriteOwner(
        previous.snapshot.path,
        async (candidate, options) => {
          if (options?.prepareSecrets) {
            await options.prepareSecrets(
              candidate,
              () => prepareSecretsRuntimeSnapshotMock({ config: candidate }),
              accepted,
            );
          }
          return { runtimeConfig: candidate, compareConfig: candidate };
        },
      );
      precommit.mockImplementation(async ({ sourceConfig, writeOptions }) => {
        await preflightManagedRuntimeConfigWrite(
          previous.snapshot.path,
          sourceConfig,
          writeOptions?.runtimeRefresh,
          previous.snapshot,
        );
        await writeOptions?.preCommitRuntimePreflight?.(sourceConfig);
        writeOptions?.assertBeforePublish?.();
      });
      try {
        const { respond } = await runWrite(method, {
          ...(method === "config.patch" ? {} : config({ ...saved, password: REDACTED_SENTINEL })),
          logging: { level: "debug" },
        });
        expectRpcError(respond, { message: expect.stringContaining("replace or remove") });
        expect(verify).not.toHaveBeenCalled();
        expect(writeConfigFileMock).not.toHaveBeenCalled();
        const recovery = await runWrite(
          method,
          method === "config.patch"
            ? config(saved)
            : { ...config(saved), logging: { level: "debug" } },
        );
        expect(recovery.respond.mock.calls[0]?.[1]).not.toMatchObject({ noop: true });
        if (method === "config.patch") {
          expect(runtimeApplication.onClaim).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ requireImmediateApplication: true }),
          );
        }
        expect(verify).toHaveBeenCalledOnce();
        expect(verify.mock.calls[0]?.[0].machine.settings.host).toBe(saved.host);
        expect(writeConfigFileMock).toHaveBeenCalledOnce();
        if (method === "config.patch") {
          runtimeApplication.outcome.mockReturnValueOnce("plugin-update-required");
          const refused = await runWrite(method, config(saved));
          expectRpcError(refused.respond, {
            code: "UNAVAILABLE",
            message: expect.stringMatching(/plugin update.*retry the saved SSH sign-in/i),
          });
          expect(refused.respond.mock.calls[0]?.[2]).not.toHaveProperty("details.persistedConfig");
          runtimeApplication.outcome.mockReturnValueOnce("failed");
          const written = await runWrite(method, { ...config(saved), logging: { level: "debug" } });
          expect(written.respond.mock.calls[0]?.[2]).toHaveProperty("details.persistedConfig");
        }
      } finally {
        precommit.mockReset();
        unregister();
      }
    });

    it("accepts unrelated settings while a verified move waits for reload", async () => {
      const ssh = await import("../../agents/bash-tools.exec-ssh.js");
      using verify = vi
        .spyOn(ssh, "runSshMachineCommand")
        .mockResolvedValue({ success: true, exitCode: 0, stdout: "", stderr: "" });
      vi.useFakeTimers();
      let saved: OpenClawConfig = config({ ...machine, password: "original-placeholder" });
      const read = () => createConfigWriteSnapshot(saved);
      readConfigFileSnapshotForWriteMock.mockImplementation(async () => read());
      const harness = createReloaderHarness(async () => read().snapshot, { initialConfig: saved });
      const { path } = read().snapshot;
      const unregister = registerManagedRuntimeConfigWriteOwner(path, async (next, options) => {
        await options?.prepareSecrets?.(
          next,
          () => prepareSecretsRuntimeSnapshotMock({ config: next }),
          harness.writerSource(),
        );
        return { runtimeConfig: next, compareConfig: next };
      });
      precommit.mockImplementation(async ({ sourceConfig, writeOptions }) => {
        const { runtimeRefresh } = writeOptions ?? {};
        await preflightManagedRuntimeConfigWrite(
          path,
          sourceConfig,
          runtimeRefresh,
          read().snapshot,
        );
        saved = sourceConfig;
        harness.emitWrite(makeWrite(saved, read().snapshot.hash ?? "", { runtimeRefresh }));
      });
      try {
        await harness.reloader.ready;
        const moved = { ...machine, host: "other.example", password: "original-placeholder" };
        const move = await runWrite(method, config(moved));
        const later = await runWrite(method, {
          ...(method === "config.patch" ? {} : config({ ...moved, password: REDACTED_SENTINEL })),
          logging: { level: "debug" },
        });
        expect(harness.onHotReload).not.toHaveBeenCalled();
        for (const { respond } of [move, later]) {
          expect(respond.mock.calls[0]?.[0]).toBe(true);
        }
        expect(verify).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(harness.onHotReload).toHaveBeenCalledOnce());
        expect(harness.onHotReload.mock.calls[0]?.[1]).toMatchObject({
          ...config(moved),
          logging: { level: "debug" },
        });
      } finally {
        precommit.mockReset();
        unregister();
        await harness.reloader.stop();
        vi.useRealTimers();
      }
    });

    it("uses the managed write candidate while an older host is active", async () => {
      const ssh = await import("../../agents/bash-tools.exec-ssh.js");
      using verify = vi
        .spyOn(ssh, "runSshMachineCommand")
        .mockResolvedValue({ success: true, exitCode: 0, stdout: "", stderr: "" });
      const submitted = (host: string, password: string) => ({
        env: { vars: { SSH_TEST_DESTINATION: "saved.example" } },
        gateway: {
          reload: { mode: "off" as const },
          nodes: { ssh: { Lab: { ...machine, host, password } } },
        },
      });
      const saved = submitted("saved.example", "previous");
      const authoredConfig = submitted("${SSH_TEST_DESTINATION}", "previous");
      const previous = createConfigWriteSnapshot(saved);
      const snapshot = { ...previous.snapshot, authoredConfig, parsed: authoredConfig };
      readConfigFileSnapshotForWriteMock.mockResolvedValue({ ...previous, snapshot });
      const restore = prepareConfigRuntimeEnv({
        previousConfig: {},
        nextConfig: { env: { vars: { SSH_TEST_DESTINATION: "active.example" } } },
      }).publish();
      const prepare = vi.fn(async (sourceConfig: OpenClawConfig) =>
        prepareSecretsRuntimeSnapshotMock({ config: sourceConfig }),
      );
      let preparing = false;
      const unregister = registerManagedRuntimeConfigWriteOwner(
        snapshot.path,
        async (candidate, options) => {
          if (options?.prepareSecrets) {
            preparing = true;
            try {
              await options.prepareSecrets(candidate, () => prepare(candidate));
            } finally {
              preparing = false;
            }
          }
          return { runtimeConfig: candidate, compareConfig: candidate };
        },
      );
      const publish = vi.fn();
      precommit.mockImplementation(async ({ sourceConfig, writeOptions }) => {
        const { resolvedConfig } = prepareConfigWriteValues({
          snapshot,
          nextConfig: sourceConfig,
          env: createManagedRuntimeEnvBase(),
          writeOptions,
        });
        await preflightManagedRuntimeConfigWrite(
          snapshot.path,
          resolvedConfig,
          writeOptions?.runtimeRefresh,
          snapshot,
        );
        await writeOptions?.preCommitRuntimePreflight?.(resolvedConfig);
        writeOptions?.assertBeforePublish?.();
        publish(resolvedConfig.gateway?.nodes?.ssh?.Lab?.host);
      });
      try {
        const probe = vi.fn();
        verify.mockImplementation(async () => {
          probe(preparing, prepare.mock.calls.length);
          return { success: true, exitCode: 0, stdout: "", stderr: "" };
        });
        await runWrite(method, submitted("saved.example", "replacement"));
        expect(probe).toHaveBeenCalledExactlyOnceWith(false, 1);
        expect(verify.mock.calls[0]?.[0].machine.settings).toMatchObject({
          host: "saved.example",
          password: "replacement",
        });
        expect(publish).toHaveBeenCalledWith("saved.example");
        expect(prepareSecretsRuntimeSnapshotMock).toHaveBeenCalledTimes(2);
        expect(prepare).toHaveBeenCalledTimes(2);
        verify.mockClear();
        publish.mockClear();
        const moved = {
          ...submitted("saved.example", REDACTED_SENTINEL),
          env: { vars: { SSH_TEST_DESTINATION: "next.example" } },
        };
        await runWrite(method, method === "config.patch" ? { env: moved.env } : moved);
        expect(verify).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        expect(prepare).toHaveBeenCalledTimes(2);
        verify.mockImplementationOnce(async () => {
          prepareSecretsRuntimeSnapshotMock.mockResolvedValueOnce({
            config: submitted("drift.example", "replacement"),
          });
          return { success: true, exitCode: 0, stdout: "", stderr: "" };
        });
        const { respond } = await runWrite(method, submitted("saved.example", "replacement"));
        expectRpcError(respond, {
          message: expect.stringContaining("changed during verification"),
        });
        expect(verify).toHaveBeenCalledOnce();
        expect(publish).not.toHaveBeenCalled();
      } finally {
        precommit.mockReset();
        unregister();
        restore();
      }
    });

    it("rechecks only plugin environment inputs used by the prepared provider", async () => {
      const ssh = await import("../../agents/bash-tools.exec-ssh.js");
      using verify = vi
        .spyOn(ssh, "runSshMachineCommand")
        .mockResolvedValue({ success: false, timedOut: true });
      const password = { source: "exec", provider: "vault", id: "lab" } as const;
      const provider = {
        source: "exec",
        pluginIntegration: { pluginId: "vault", integrationId: "vault" },
      } as const;
      const initial = {
        ...config({ ...machine, password }),
        secrets: { providers: { vault: provider } },
        env: { vars: { VAULT_NAMESPACE: "first" } },
      };
      mockPreviousConfig(initial);
      prepareSecretsRuntimeSnapshotMock.mockImplementation(async ({ config: sourceConfig }) => ({
        sourceConfig,
        config: config({ ...machine, password: "replacement" }),
        execProviderEnvKeys: new Map([["vault", ["VAULT_NAMESPACE"]]]),
      }));
      const save = (vars: Record<string, string>) =>
        runWrite(method, { ...initial, env: { vars } });
      await save({ ...initial.env.vars, UNRELATED: "value" });
      expect(verify).not.toHaveBeenCalled();
      writeConfigFileMock.mockClear();
      await save({ VAULT_NAMESPACE: "second" });
      expect(verify.mock.calls[0]?.[0].machine.settings.password).toBe("replacement");
      expect(writeConfigFileMock).not.toHaveBeenCalled();
      verify.mockClear();
      prepareSecretsRuntimeSnapshotMock.mockResolvedValueOnce({
        config: config({ ...machine, password: "last-known-good" }),
        execProviderEnvKeys: new Map([["vault", ["VAULT_NAMESPACE"]]]),
        degradedOwners: [
          {
            ownerKind: "capability",
            ownerId: "ssh-machine:Lab",
            state: "unavailable",
            degradationState: "stale",
            paths: ["gateway.nodes.ssh.Lab.password"],
            refKeys: ["exec:vault:lab"],
            reason: "secret provider failed",
          },
        ],
      });
      const { respond } = await save({ VAULT_NAMESPACE: "unavailable" });
      expect(verify).not.toHaveBeenCalled();
      expect(writeConfigFileMock).not.toHaveBeenCalled();
      expectRpcError(respond, {
        message: expect.stringContaining("gateway.nodes.ssh.Lab.password"),
      });
    });

    it("verifies only a changed credential provider used by the machine", async () => {
      const ssh = await import("../../agents/bash-tools.exec-ssh.js");
      using verify = vi
        .spyOn(ssh, "runSshMachineCommand")
        .mockResolvedValue({ success: false, timedOut: true });
      const password = { source: "file", provider: "vault", id: "/lab" } as const;
      const file = (path: string) => ({ source: "file" as const, path, mode: "json" as const });
      const gateway = config({ ...machine, password }).gateway;
      const providers = { vault: file("/old.json"), other: file("/other.json") };
      mockPreviousConfig({ gateway, secrets: { providers } });
      const edit = (name: string) =>
        runWrite(method, {
          ...(method === "config.patch" ? {} : { gateway }),
          secrets: { providers: { ...providers, [name]: file("/replacement.json") } },
        });
      await edit("other");
      expect(verify).not.toHaveBeenCalled();
      writeConfigFileMock.mockClear();
      prepareSecretsRuntimeSnapshotMock.mockResolvedValueOnce({
        config: config({ ...machine, password: "replacement" }),
      });
      const { respond } = await edit("vault");
      expect(verify.mock.calls[0]?.[0].machine.settings.password).toBe("replacement");
      expectRpcError(respond, { message: expect.stringContaining("Couldn’t connect over SSH") });
      expect(writeConfigFileMock).not.toHaveBeenCalled();
    });

    it("verifies a password rotated only through its config variable", async () => {
      const ssh = await import("../../agents/bash-tools.exec-ssh.js");
      using verify = vi
        .spyOn(ssh, "runSshMachineCommand")
        .mockResolvedValue({ success: false, timedOut: true });
      const env = { vars: { LAB_ROTATED_PASSWORD: "previous" } };
      const previous = createConfigWriteSnapshot({
        ...config({ ...machine, password: "previous" }),
        env,
      });
      const authoredConfig = {
        ...config({ ...machine, password: "${LAB_ROTATED_PASSWORD}" }),
        env,
      };
      const snapshot = {
        ...previous.snapshot,
        authoredConfig,
        parsed: authoredConfig,
        raw: JSON.stringify(authoredConfig),
      };
      readConfigFileSnapshotForWriteMock.mockResolvedValue({ ...previous, snapshot });
      const change = (vars: Record<string, string>) =>
        runWrite(method, {
          ...(method === "config.patch" ? {} : config({ ...machine, password: REDACTED_SENTINEL })),
          env: { vars },
        });
      await change({ ...env.vars, UNRELATED: "value" });
      expect(verify).not.toHaveBeenCalled();
      writeConfigFileMock.mockClear();
      const { respond } = await change({ LAB_ROTATED_PASSWORD: "replacement" });
      expect(verify.mock.calls[0]?.[0].machine.settings.password).toBe("replacement");
      expectRpcError(respond, { message: expect.stringContaining("Couldn’t connect over SSH") });
      expect(writeConfigFileMock).not.toHaveBeenCalled();
    });

    it("checks the host that config I/O will publish after an environment edit", async () => {
      const ssh = await import("../../agents/bash-tools.exec-ssh.js");
      using verify = vi
        .spyOn(ssh, "runSshMachineCommand")
        .mockResolvedValue({ success: false, timedOut: true });
      const withHost = (host: string, password: string, value: string) => ({
        ...config({ ...machine, host, password }),
        env: { vars: { LAB_MACHINE_HOST: value } },
      });
      const previous = createConfigWriteSnapshot(
        withHost(machine.host, "saved-placeholder", machine.host),
      );
      const authoredConfig = withHost("${LAB_MACHINE_HOST}", "saved-placeholder", machine.host);
      const snapshot = {
        ...previous.snapshot,
        authoredConfig,
        parsed: authoredConfig,
        raw: JSON.stringify(authoredConfig),
      };
      readConfigFileSnapshotForWriteMock.mockResolvedValue({ ...previous, snapshot });
      const nextHost = "other.example";
      const candidate = withHost(machine.host, "saved-placeholder", nextHost);
      const projected = prepareConfigWriteValues({ snapshot, nextConfig: candidate, env: {} });
      expect(projected.resolvedConfig.gateway?.nodes?.ssh?.Lab?.host).toBe(nextHost);
      const { respond } = await runWrite(
        method,
        method === "config.patch"
          ? { env: candidate.env }
          : withHost(machine.host, REDACTED_SENTINEL, nextHost),
      );
      expectRpcError(respond, { message: expect.stringContaining("SSH machine") });
      expect(verify).not.toHaveBeenCalled();
      expect(writeConfigFileMock).not.toHaveBeenCalled();
      for (const password of ["replacement", "saved-placeholder"]) {
        verify.mockClear();
        await runWrite(method, withHost(machine.host, password, nextHost));
        expect(verify.mock.calls[0]?.[0].machine.settings).toMatchObject({
          host: nextHost,
          password,
        });
        expect(writeConfigFileMock).not.toHaveBeenCalled();
      }
    });

    it.each(["password", "identityData"] as const)(
      "rejects an address-only edit retaining %s",
      async (field) => {
        const ssh = await import("../../agents/bash-tools.exec-ssh.js");
        using verify = vi
          .spyOn(ssh, "runSshMachineCommand")
          .mockResolvedValue({ success: false, timedOut: true });
        const previous = createConfigWriteSnapshot(
          config({ ...machine, [field]: "saved-placeholder" }),
        );
        const source = config({
          ...machine,
          [field]: field === "password" ? "${LAB_PASSWORD}" : "saved-placeholder",
        });
        const snapshot = {
          ...previous.snapshot,
          authoredConfig: source,
          parsed: source,
          raw: JSON.stringify(source),
        };
        readConfigFileSnapshotForWriteMock.mockResolvedValueOnce({ ...previous, snapshot });
        const draft = redactConfigSnapshot(snapshot, sshHints);
        const raw = expectDefined(draft.raw, "redacted SSH machine");
        expect(raw).toContain(field === "password" ? "${LAB_PASSWORD}" : REDACTED_SENTINEL);
        const next =
          method === "config.patch" && field === "identityData"
            ? config({ host: "other.example" })
            : raw.replace("lab.example", "other.example");
        const { respond } = await runWrite(method, next);
        expect(verify).not.toHaveBeenCalled();
        expectRpcError(respond, { message: expect.stringContaining("SSH machine") });
        expect(prepareSecretsRuntimeSnapshotMock).not.toHaveBeenCalled();
        expect(writeConfigFileMock).not.toHaveBeenCalled();
      },
    );
  },
);

it.each(["config.patch", "config.set", "config.apply"])(
  "%s refuses to send a saved SSH password to a changed destination",
  async (method) => {
    const ssh = await import("../../agents/bash-tools.exec-ssh.js");
    using verify = vi.spyOn(ssh, "runSshMachineCommand");
    verify.mockResolvedValue({ success: false, timedOut: true });
    const machine = { host: "lab.example", user: "operator", port: 22 };
    const save = (settings: typeof machine & { password?: string }) =>
      runWrite(method, { gateway: { nodes: { ssh: { Lab: settings } } } });
    mockPreviousConfig({
      gateway: { nodes: { ssh: { Lab: { ...machine, password: "saved-placeholder" } } } },
    });
    for (const change of [{ host: "other.example" }, { user: "other" }, { port: 2222 }]) {
      const retained = method === "config.patch" ? {} : { password: "__OPENCLAW_REDACTED__" };
      const { respond } = await save({ ...machine, ...change, ...retained });
      expectRpcError(respond, { message: expect.stringContaining("SSH machine") });
    }
    expect(verify).not.toHaveBeenCalled();
    await save({ ...machine, host: "other.example", password: "saved-placeholder" });
    expect(verify).toHaveBeenCalledOnce();
  },
);

it.each(["config.set", "config.apply"])(
  "%s saves unrelated settings without signing in to an unchanged SSH machine",
  async (method) => {
    const ssh = await import("../../agents/bash-tools.exec-ssh.js");
    using verify = vi.spyOn(ssh, "runSshMachineCommand");
    verify.mockResolvedValue({ success: false, timedOut: true });
    const withPassword = (password: string): OpenClawConfig => ({
      gateway: {
        nodes: { ssh: { Lab: { host: "lab.example", user: "operator", port: 22, password } } },
      },
    });
    const authoredConfig = withPassword("${LAB_PASSWORD}");
    const previous = createConfigWriteSnapshot(withPassword("resolved-placeholder"));
    readConfigFileSnapshotForWriteMock.mockResolvedValue({
      ...previous,
      snapshot: { ...previous.snapshot, authoredConfig },
    });
    await runWrite(method, { ...authoredConfig, logging: { level: "debug" } });
    expect(verify).not.toHaveBeenCalled();
    expect(writeConfigFileMock).toHaveBeenCalledOnce();
    await runWrite(method, withPassword("${OTHER_PASSWORD}"));
    expect(verify).toHaveBeenCalledOnce();
  },
);

describe.each(["config.patch", "config.set", "config.apply"])(
  "%s SSH writer authority",
  (method) => {
    it("keeps the writer grant through managed preflight and file publication", async () => {
      const ssh = await import("../../agents/bash-tools.exec-ssh.js");
      using verify = vi.spyOn(ssh, "runSshMachineCommand");
      verify.mockResolvedValue({ success: true, stdout: "", stderr: "", exitCode: 0 });
      const snapshot = createConfigWriteSnapshot({});
      const prior = vi.fn();
      readConfigFileSnapshotForWriteMock.mockResolvedValueOnce({
        ...snapshot,
        writeOptions: { assertBeforePublish: prior },
      });
      const { options } = prepareWrite(method, {
        gateway: {
          nodes: {
            ssh: {
              Lab: { host: "lab.example", user: "operator", port: 22, password: "placeholder" },
            },
          },
        },
      });
      const access = new AbortController();
      let beforePublish: ConfigWriteOptions | undefined;
      writeConfigFileMock.mockImplementationOnce(
        async (_config: OpenClawConfig, writeOptions: ConfigWriteOptions) => {
          beforePublish = writeOptions;
          access.abort(new Error("access revoked before publication"));
          writeOptions.assertBeforePublish?.();
        },
      );
      const write = expectDefined(
        configHandlers[method],
        method,
      )({ ...options, signal: access.signal });
      await expect(write).rejects.toThrow("access revoked before publication");
      expect(verify).toHaveBeenCalledOnce();
      expect(prior).toHaveBeenCalledOnce();
      expect(beforePublish?.runtimeRefresh?.assertPreflightCurrent).toThrow(
        "access revoked before publication",
      );
    });

    it("reports lost authority during SSH setup without connection advice", async () => {
      const ssh = await import("../../agents/bash-tools.exec-ssh.js");
      const access = new AbortController();
      const reason = new Error("writer revoked during setup");
      const launch = vi.fn();
      using verify = vi
        .spyOn(ssh, "runSshMachineCommand")
        .mockImplementation(async ({ assertCurrent }) => {
          await Promise.resolve();
          access.abort(reason);
          assertCurrent?.();
          launch();
          return { success: true, exitCode: 0, stdout: "", stderr: "" };
        });
      mockPreviousConfig({});
      const { options, respond } = prepareWrite(method, {
        gateway: { nodes: { ssh: { Lab: { host: "lab.example", user: "operator", port: 22 } } } },
      });
      const write = expectDefined(
        configHandlers[method],
        method,
      )({ ...options, signal: access.signal });
      await expect(write).rejects.toBe(reason);
      expect(verify).toHaveBeenCalledOnce();
      expect(launch).not.toHaveBeenCalled();
      expect(respond).not.toHaveBeenCalled();
      expect(writeConfigFileMock).not.toHaveBeenCalled();
    });

    it.each(["aborted request", "revoked source"])("skips sign-in on %s", async (reason) => {
      const ssh = await import("../../agents/bash-tools.exec-ssh.js");
      using verify = vi
        .spyOn(ssh, "runSshMachineCommand")
        .mockResolvedValue({ success: false, timedOut: true });
      mockPreviousConfig({});
      const access = new AbortController();
      const { options } = prepareWrite(method, {
        gateway: { nodes: { ssh: { Lab: { host: "lab.example", user: "operator", port: 22 } } } },
      });
      const source = new AbortController();
      const caller = captureGatewayDeviceRevocation(
        options.context,
        { role: "operator" },
        () => true,
        undefined,
        {
          isCurrent: () => !source.signal.aborted,
          subscribe: (revoke) => {
            source.signal.addEventListener("abort", revoke);
            return () => source.signal.removeEventListener("abort", revoke);
          },
        },
      );
      try {
        const request = {
          ...options,
          signal: access.signal,
          hasCurrentClientAuthority: caller.isCurrent,
        };
        const handler = bindGatewayRequestHandlerMutationAuthority(
          request,
          { ...request },
          undefined,
        );
        prepareSecretsRuntimeSnapshotMock.mockImplementationOnce(
          async ({ config }: { config: OpenClawConfig }) => {
            (reason === "aborted request" ? access : source).abort(new Error("access revoked"));
            return { config };
          },
        );
        await expect(expectDefined(configHandlers[method], method)(handler)).rejects.toThrow(
          reason === "aborted request" ? "access revoked" : "Operator execution ended",
        );
        const preparation = prepareSecretsRuntimeSnapshotMock.mock.calls[0]?.[0];
        expect(preparation.assertCurrent).toThrow(
          reason === "aborted request" ? "access revoked" : "Operator execution ended",
        );
        expect(verify).not.toHaveBeenCalled();
        expect(writeConfigFileMock).not.toHaveBeenCalled();
      } finally {
        caller.release();
      }
    });
  },
);

it.each(["config.patch", "config.set", "config.apply"])(
  "%s verifies an SSH machine with its resolved secret",
  async (method) => {
    const ssh = await import("../../agents/bash-tools.exec-ssh.js");
    using verify = vi.spyOn(ssh, "runSshMachineCommand");
    verify.mockResolvedValue({ success: false, timedOut: true });
    const machine = { host: "lab.example", user: "operator", port: 22 };
    const password = { source: "env", provider: "default", id: "LAB_PASSWORD" } as const;
    const withPassword = (value: string | typeof password): OpenClawConfig => ({
      gateway: { nodes: { ssh: { Lab: { ...machine, password: value } } } },
    });
    mockPreviousConfig({ gateway: { nodes: { ssh: { Lab: machine } } } });
    prepareSecretsRuntimeSnapshotMock.mockResolvedValueOnce({
      config: withPassword("resolved-placeholder"),
    });
    await runWrite(method, withPassword(password));
    expect(verify.mock.calls[0]?.[0].machine.settings.password).toBe("resolved-placeholder");

    verify.mockRestore();
    using discovery = vi.spyOn(sshClient, "resolveSshClient");
    discovery.mockReturnValue("ssh");
    const { respond } = await runWrite(method, withPassword(password));
    expectRpcError(respond, { message: expect.stringContaining("gateway.nodes.ssh.Lab.password") });
    expect(writeConfigFileMock).not.toHaveBeenCalled();
  },
);

describe("config shared auth disconnects", () => {
  it.each([
    { method: "config.patch", claimed: true },
    { method: "config.apply", claimed: true },
    { method: "config.set", claimed: true },
    { method: "config.patch", claimed: false },
    { method: "config.apply", claimed: false },
    { method: "config.set", claimed: false },
  ] as const)(
    "keeps $method auth reconciliation with its owner (claimed=$claimed)",
    async ({ method, claimed }) => {
      runtimeApplication.claimed = claimed;
      const nextConfig = tokenAuthConfig("new-token");
      mockPreviousConfig(tokenAuthConfig("old-token"));
      const enforceGeneration = vi.fn();
      const { respond, disconnectClientsUsingSharedGatewayAuth } = await runWrite(
        method,
        nextConfig,
        {},
        { enforceSharedGatewayAuthGenerationForConfigWrite: enforceGeneration },
      );
      expect(respond).toHaveBeenCalledWith(
        claimed,
        claimed ? expect.objectContaining({ ok: true }) : undefined,
        claimed
          ? undefined
          : expect.objectContaining({
              code: "UNAVAILABLE",
              message: expect.stringContaining("unclaimed"),
              details: expect.objectContaining({
                persistedConfig: expect.objectContaining({ hash: "next-hash" }),
              }),
            }),
      );
      expect(enforceGeneration).toHaveBeenCalledTimes(claimed ? 0 : 1);
      expect(disconnectClientsUsingSharedGatewayAuth).toHaveBeenCalledTimes(
        !claimed && method !== "config.set" ? 1 : 0,
      );
      if (!claimed) {
        expect(enforceGeneration).toHaveBeenCalledWith(nextConfig, tokenAuthConfig("old-token"));
        expect(respond).toHaveBeenCalledBefore(enforceGeneration);
      }
    },
  );

  it("withholds config acknowledgement until its restart sentinel write settles", async () => {
    mockPreviousConfig(tokenAuthConfig("old-token"));
    const started = createDeferred();
    const release = createDeferred();
    restartSentinelMocks.writeRestartSentinel.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
    });
    const { options, respond } = prepareWrite("config.apply", tokenAuthConfig("new-token"), {
      restartDelayMs: 1000,
    });
    const handler = expectDefined(configHandlers["config.apply"], "config.apply handler");
    const operation = Promise.resolve(handler(options));
    try {
      await awaitGateBeforeSettlement(
        started.promise,
        operation,
        "Config did not reach sentinel persistence",
      );
      expect(respond).not.toHaveBeenCalled();
      expect(scheduleGatewayRestartMock).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await operation;
    }
    expectRpcResult(respond, expect.objectContaining({ ok: true, hash: "next-hash" }));
  });

  it("accepts an unresolved isolatable TTS SecretRef and reports the cold owner", async () => {
    mockDegradedTts("secret reference was not found");
    const { respond } = await runWrite("config.set", ttsConfig);
    expect(prepareSecretsRuntimeSnapshotMock).toHaveBeenCalledWith({
      assertCurrent: expect.any(Function),
      config: ttsConfig,
      includeAuthStoreRefs: false,
      allowUnavailableSecretOwners: true,
    });
    expect(writeConfigFileMock).toHaveBeenCalled();
    expect(respond.mock.calls[0]).toMatchObject([
      true,
      {
        degradedSecretOwners: [
          {
            ownerKind: "capability",
            ownerId: "tts",
            state: "cold",
            reason: "secret reference was not found",
          },
        ],
      },
      undefined,
    ]);
  });

  it("rejects non-retryable SecretRef degradation before config writes", async () => {
    const reason = "secret provider policy denied resolution";
    mockDegradedTts(reason);
    const { respond } = await runWrite("config.set", ttsConfig);
    expect(writeConfigFileMock).not.toHaveBeenCalled();
    expectRpcError(respond, { message: expect.stringContaining(reason) });
  });

  it.each(["config.patch", "config.apply"] as const)(
    "%s hot-applies same-mode credentials and retains restart ownership for mode switches",
    async (method) => {
      for (const mode of ["token", "password"] as const) {
        for (const changesMode of [false, true]) {
          const previous = { gateway: { auth: { mode, [mode]: "old-credential" } } };
          const nextMode = changesMode ? (mode === "token" ? "password" : "token") : mode;
          const next = { gateway: { auth: { mode: nextMode, [nextMode]: "new-credential" } } };
          mockPreviousConfig(previous);
          const { respond, disconnectClientsUsingSharedGatewayAuth } = await runWrite(method, next);
          expect(respond.mock.calls[0]).toMatchObject([
            true,
            {
              restart: undefined,
              sentinel: { payload: { stats: { requiresRestart: changesMode } } },
            },
            undefined,
          ]);
          expect(disconnectClientsUsingSharedGatewayAuth).toHaveBeenCalledTimes(
            changesMode ? 1 : 0,
          );
        }
      }
    },
  );

  it("leaves unclaimed trusted-proxy grant writes to per-client policy reconciliation", async () => {
    runtimeApplication.claimed = false;
    const proxyPolicy = (user: string) => ({
      userHeader: "x-forwarded-user",
      allowUsers: [user],
    });
    mockPreviousConfig({
      gateway: {
        auth: {
          mode: "trusted-proxy",
          trustedProxy: proxyPolicy("alice@example.com"),
        },
        trustedProxies: ["127.0.0.1"],
      },
    });

    const { disconnectClientsUsingSharedGatewayAuth } = await runWrite(
      "config.patch",
      { gateway: { auth: { trustedProxy: proxyPolicy("bob@example.com") } } },
      { restartDelayMs: 1_000, replacePaths: ["gateway.auth.trustedProxy.allowUsers"] },
    );

    expect(scheduleGatewayRestartMock).not.toHaveBeenCalled();
    expect(disconnectClientsUsingSharedGatewayAuth).not.toHaveBeenCalled();
  });

  it("defers restart-required changes to the watcher after legacy hot mode normalizes", async () => {
    mockPreviousConfig({ gateway: { reload: { mode: "hot" } } });

    await runWrite("config.patch", { gateway: { port: 19001 } }, { restartDelayMs: 1_000 });

    expect(scheduleGatewayRestartMock).not.toHaveBeenCalled();
    expect(restartSentinelMocks.writeRestartSentinel).not.toHaveBeenCalled();
  });
});
