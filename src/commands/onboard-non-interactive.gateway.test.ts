import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewaySshRemotePort } from "../gateway/connection-details.js";
import type { RuntimeEnv } from "../runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import {
  capturedReplaceConfigFileCalls,
  configWritePluginLeaseDepths,
  ensureWorkspaceAndSessionsMock,
  gatewayReachableState,
  gatewayServiceMock,
  healthCommandMock,
  installGatewayDaemonNonInteractiveMock,
  readLastGatewayErrorLineMock,
  readTestConfig,
  resolveTestConfigPath,
  runNonInteractiveSetup,
  gatewayOnboardRuntime as runtime,
  testConfigStore,
  useGatewayOnboardTestHarness,
  waitForGatewayReachableMock,
} from "./onboard-non-interactive.gateway.test-mocks.js";
import {
  createOnboardJsonCaptureRuntime,
  createOnboardLocalDaemonOptions,
  expectOnboardLocalJsonSetupFailure,
} from "./onboard-non-interactive.test-helpers.js";
import type { OnboardOptions } from "./onboard-types.js";

const localDefaults = {
  nonInteractive: true,
  mode: "local",
  authChoice: "skip",
  skipSkills: true,
  skipHealth: true,
  installDaemon: false,
} as const;
const localOptions = (stateDir: string) => ({
  ...localDefaults,
  workspace: path.join(stateDir, "openclaw"),
});
const setupLocal = (stateDir: string, opts: Partial<OnboardOptions>, env = runtime) =>
  runNonInteractiveSetup({ ...localOptions(stateDir), ...opts }, env);
const makeAgents = () => ({ alpha: { model: "fixture/alpha" }, beta: { model: "fixture/beta" } });
const routeBinding = (agentId: string, id: string) => ({
  type: "route" as const,
  agentId,
  match: { channel: "discord", peer: { kind: "direct" as const, id } },
});
type FailureOutput = {
  hints?: string[];
  daemonInstall?: { requested: boolean; installed: boolean; skippedReason?: string };
  diagnostics?: {
    service?: {
      loaded: boolean | null;
      loadState: { status: string; detail?: string };
    };
  };
};

describe("onboard (non-interactive): gateway and remote auth", () => {
  const { withStateDir } = useGatewayOnboardTestHarness("openclaw-onboard-");
  const unreachable = (detail = "connect ECONNREFUSED 127.0.0.1:18789") => {
    gatewayReachableState.mock = vi.fn(async () => ({ ok: false, detail }));
  };
  async function registeredSecret() {
    const secret = "qa-onboarding-health-secret";
    const { registerSecretValueForRedaction } =
      await import("../logging/secret-redaction-registry.js");
    registerSecretValueForRedaction(secret);
    return secret;
  }

  async function jsonFailure(
    stateDir: string,
    overrides: Partial<Parameters<typeof runNonInteractiveSetup>[0]> = {},
  ) {
    const { runtimeWithCapture, readCapturedJson } = createOnboardJsonCaptureRuntime();
    await expectOnboardLocalJsonSetupFailure({
      runSetup: (opts, runtimeEnv) => runNonInteractiveSetup({ ...opts, ...overrides }, runtimeEnv),
      stateDir,
      runtime: runtimeWithCapture,
    });
    return { parsed: JSON.parse(readCapturedJson()) as FailureOutput, output: readCapturedJson() };
  }

  async function captureFailure(
    stateDir: string,
    json: boolean,
    opts: Partial<OnboardOptions> = {},
  ) {
    const output = vi.fn();
    await expect(
      runNonInteractiveSetup(
        { ...createOnboardLocalDaemonOptions(stateDir), ...opts, json },
        {
          ...runtime,
          log: output,
          error: output,
          exit: () => {
            throw new Error("exit:1");
          },
        },
      ),
    ).rejects.toThrow("exit:1");
    return String(output.mock.calls.at(-1)?.[0]);
  }

  afterEach(async () => {
    gatewayReachableState.mock = undefined;
    const { resetSecretRedactionRegistryForTest } =
      await import("../logging/secret-redaction-registry.test-support.js");
    resetSecretRedactionRegistryForTest();
    testConfigStore.clear();
    capturedReplaceConfigFileCalls.length = 0;
    configWritePluginLeaseDepths.length = 0;
    vi.clearAllMocks();
  });

  it("uses the setup phase's Fix hint in human and JSON output", async () => {
    for (const json of [false, true]) {
      await withStateDir("state-phase-recovery-", async (stateDir) => {
        unreachable("connect ECONNREFUSED 127.0.0.1:18997");
        const emitted = await captureFailure(stateDir, json, { installDaemon: undefined });
        const hints = json
          ? (JSON.parse(emitted) as { hints: string[] }).hints
          : emitted.split("\n");
        expect(hints.filter((hint) => hint.startsWith("Fix:"))).toEqual([
          "Fix: run `openclaw gateway run` or retry your command with `--install-daemon` or `--skip-health`. Omit `--reset`, `--reset-scope`, `--team`, `--skip-daemon`, and `--no-install-daemon`.",
        ]);
        if (json) {
          expect(JSON.parse(emitted)).toMatchObject({
            ok: false,
            error: {
              type: "cli_error",
              message: expect.stringContaining("Gateway did not become reachable"),
            },
            phase: "gateway-health",
            classification: "not-listening",
          });
        }
      });
    }
  });

  it("keeps container precedence on every recovery command in human and JSON output", async () => {
    const env = { OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: "preview" };
    type Recovery = {
      detail?: string;
      loaded?: boolean;
      runtimeStatus?: string;
      lastError?: string;
      json?: boolean;
    };
    const recovery = (commands: string[], overrides: Recovery = {}) => ({
      detail: "connect ECONNREFUSED",
      loaded: true,
      runtimeStatus: "running",
      lastError: "",
      json: true,
      commands,
      ...overrides,
    });
    const cases = [
      recovery(["doctor --fix"], { detail: "unauthorized: invalid token", json: false }),
      recovery(["doctor --fix"], { detail: "Cannot find module sqlite-vec" }),
      recovery(["doctor --fix"], {
        lastError: "Cannot find package '@openclaw/example' imported from /app/plugin.mjs",
      }),
      recovery(["gateway install --force"], { loaded: false }),
      recovery(["gateway restart"], { runtimeStatus: "stopped" }),
      recovery(["gateway status --deep"], {
        detail: "startup timed out",
        lastError: "configuration parse failed",
      }),
      recovery(["gateway run", "gateway restart"]),
    ];

    await withEnvAsync(env, async () => {
      for (const { detail, loaded, runtimeStatus, lastError, commands, json = true } of cases) {
        await withStateDir("state-container-recovery-", async (stateDir) => {
          unreachable(detail);
          gatewayServiceMock.isLoaded.mockResolvedValueOnce(loaded ?? true);
          gatewayServiceMock.readRuntime.mockResolvedValueOnce({
            status: runtimeStatus ?? "running",
            state: "active",
            pid: 4242,
          });
          readLastGatewayErrorLineMock.mockResolvedValueOnce(lastError ?? "");
          const emitted = await captureFailure(stateDir, json);
          const hint = json
            ? (JSON.parse(emitted) as { hints: string[] }).hints[0]
            : emitted.split("\n").find((line) => line.startsWith("Fix:"));
          for (const command of commands) {
            expect(hint).toContain(`\`openclaw --container preview ${command}\``);
          }
        });
      }
    });
  });

  it("serializes setup writes and releases the plugin lease before Gateway startup", async () => {
    await withStateDir("state-concurrent-onboard-", async (stateDir) => {
      let releaseFirstSetup!: () => void;
      const firstSetupEntered = new Promise<void>((resolve) => {
        ensureWorkspaceAndSessionsMock.mockImplementationOnce(async () => {
          resolve();
          await new Promise<void>((release) => {
            releaseFirstSetup = release;
          });
        });
      });
      const { hasPluginLifecycleLease } = await import("../plugins/plugin-lifecycle-lease.js");
      installGatewayDaemonNonInteractiveMock.mockImplementationOnce(async () => {
        expect(hasPluginLifecycleLease(), "Gateway Doctor needs the plugin lease").toBe(false);
        return { installed: true };
      });
      const options = localOptions(stateDir);

      try {
        const first = runNonInteractiveSetup({ ...options, installDaemon: true }, runtime);
        await firstSetupEntered;
        const writesBeforeSecond = capturedReplaceConfigFileCalls.length;
        await expect(runNonInteractiveSetup(options, runtime)).rejects.toMatchObject({
          name: "SetupTargetLockedError",
        });

        expect(capturedReplaceConfigFileCalls).toHaveLength(writesBeforeSecond);
        expect(ensureWorkspaceAndSessionsMock).toHaveBeenCalledOnce();

        releaseFirstSetup();
        await first;
        expect(installGatewayDaemonNonInteractiveMock).toHaveBeenCalledOnce();
        await runNonInteractiveSetup(options, runtime);
        expect(configWritePluginLeaseDepths).toHaveLength(2);
        expect(configWritePluginLeaseDepths.every((depth) => depth > 0)).toBe(true);
      } finally {
        releaseFirstSetup?.();
      }
    });
  });

  it("migrates local onboard plugin install records in the setup write", async () => {
    await withStateDir("state-local-plugin-installs-", async (stateDir) => {
      testConfigStore.set(resolveTestConfigPath(), {
        plugins: {
          installs: {
            demo: {
              source: "path",
              installPath: path.join(stateDir, "plugins", "demo"),
            },
          },
        },
      } as OpenClawConfig);

      await setupLocal(stateDir, {
        gatewayBind: "loopback",
        gatewayAuth: "token",
        gatewayToken: "tok_plugin_installs",
      });

      expect(capturedReplaceConfigFileCalls).toHaveLength(1);
      const onboardWrite = capturedReplaceConfigFileCalls.at(-1);
      expect(onboardWrite?.nextConfig.plugins?.installs).toBeUndefined();
      expect(onboardWrite?.writeOptions?.unsetPaths).toEqual([["plugins", "installs"]]);
      expect(onboardWrite?.writeOptions?.allowConfigSizeDrop).toBe(false);
    });
  }, 60_000);

  const url = "wss://gateway.example.test";
  const password = "replacement-password";
  const tokenRef = { source: "env", provider: "default", id: "OLD_REMOTE_TOKEN" } as const;
  const passwordRef = {
    source: "env",
    provider: "default",
    id: "EXISTING_REMOTE_PASSWORD",
  } as const;
  const trusted = { url, tlsFingerprint: "sha256:test-fingerprint" };
  const edgeAuth = { "X-Edge-Auth": "existing-edge-secret" };
  type Remote = NonNullable<NonNullable<OpenClawConfig["gateway"]>["remote"]>;
  const remoteConfig = (remote: Remote): OpenClawConfig => ({
    gateway: { mode: "remote", remote },
  });

  async function checkRemote(
    options: Partial<OnboardOptions>,
    base: OpenClawConfig,
    expected: Remote,
    sshPort?: number,
  ) {
    await withStateDir("state-remote-credentials-", async () => {
      testConfigStore.set(resolveTestConfigPath(), base);
      await runNonInteractiveSetup(
        { nonInteractive: true, mode: "remote", remoteUrl: url, skipHooks: true, ...options },
        runtime,
      );
      const result = readTestConfig();
      expect(result.gateway?.mode).toBe("remote");
      expect(result.agents).toEqual(base.agents);
      expect(result.bindings).toEqual(base.bindings);
      expect(result.hooks).toEqual(base.hooks);
      expect(capturedReplaceConfigFileCalls.at(-1)?.writeOptions?.allowConfigSizeDrop).toBe(false);
      if (sshPort === undefined) {
        expect(result.gateway?.remote).toEqual(expected);
      } else {
        expect(result.gateway?.remote).toMatchObject(expected);
        expect(resolveGatewaySshRemotePort(result)).toBe(sshPort);
      }
    });
  }

  it("identifies direct and SSH probe results without checking the connection", async () => {
    await withStateDir("state-remote-probe-", async () => {
      unreachable();
      const log = vi.fn();
      await withEnvAsync({ OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: undefined }, () =>
        runNonInteractiveSetup(
          { nonInteractive: true, mode: "remote", remoteUrl: url },
          { ...runtime, log },
        ),
      );

      const output = log.mock.calls.flat().join("\n");
      expect(output).toContain("Remote settings saved. Connection not checked.");
      expect(output).toContain("openclaw --profile work gateway probe");
      expect(output).toContain('"Remote (configured)" for a direct connection');
      expect(output).toContain('"Remote over SSH" for an SSH tunnel');
      expect(gatewayReachableState.mock).not.toHaveBeenCalled();
      expect(waitForGatewayReachableMock).not.toHaveBeenCalled();
    });
  });

  type CredentialCase = {
    name: string;
    options: Partial<OnboardOptions>;
    saved?: Remote;
    expected: Remote;
  };
  it.each<CredentialCase>([
    { name: "fresh password", options: { remotePassword: password }, expected: { url, password } },
    {
      name: "password replaces same-endpoint token",
      options: { remotePassword: password },
      saved: { ...trusted, token: tokenRef, edgeAuth },
      expected: { ...trusted, password, edgeAuth },
    },
    {
      name: "password clears another endpoint's credentials and transport trust",
      options: { remotePassword: password },
      saved: {
        url: "wss://old-gateway.example.test",
        token: tokenRef,
        password: { source: "env", provider: "default", id: "OLD_REMOTE_PASSWORD" },
        tlsFingerprint: "sha256:old-fingerprint",
        sshTarget: "operator@old-gateway.example.test",
        remotePort: 24680,
        sshIdentity: "/tmp/old-identity",
        sshHostKeyPolicy: "openssh",
        edgeAuth: { "X-Edge-Auth": "old-edge-secret" },
      },
      expected: { url, password },
    },
    {
      name: "token replaces same-endpoint password",
      options: { remoteToken: "replacement-token" },
      saved: { ...trusted, password: "old-password" },
      expected: { ...trusted, token: "replacement-token" },
    },
    {
      name: "query change clears credentials and transport trust",
      options: { remoteUrl: `${url}?account=work` },
      saved: {
        ...trusted,
        token: tokenRef,
        password: "existing-password",
        transport: "ssh",
        sshTarget: "operator@gateway.example.test",
      },
      expected: { url: `${url}?account=work` },
    },
  ])("$name", ({ options, saved, expected }) =>
    checkRemote(options, saved ? remoteConfig(saved) : {}, expected),
  );

  it.each([
    ["remoteToken", "token", "OPENCLAW_GATEWAY_TOKEN", "password"],
    ["remotePassword", "password", "OPENCLAW_GATEWAY_PASSWORD", "token"],
  ] as const)(
    "stores configured-provider %s references and clears the other credential",
    async (option, field, envName, previousField) => {
      const base = {
        ...remoteConfig({
          ...trusted,
          [previousField]: { source: "env", provider: "default", id: "OLD_GATEWAY_CREDENTIAL" },
        }),
        secrets: {
          defaults: { env: "gatewayenv" },
          providers: { gatewayenv: { source: "env" as const } },
        },
      };
      await withEnvAsync({ [envName]: "replacement-credential" }, () =>
        checkRemote({ [option]: "replacement-credential", secretInputMode: "ref" }, base, {
          ...trusted,
          [field]: { source: "env", provider: "gatewayenv", id: envName },
        }),
      );
    },
  );

  it.each([
    [url, "existing-password"],
    [url, passwordRef],
    [`${url}/`, passwordRef],
  ] as const)(
    "preserves %s %j credentials and fleet (openclaw#84692)",
    async (savedUrl, savedPassword) => {
      const remote: Remote = {
        ...trusted,
        url: savedUrl,
        password: savedPassword,
        token: typeof savedPassword === "string" ? "existing-token" : tokenRef,
        transport: "ssh",
        sshTarget: "operator@gateway.example.test",
      };
      await checkRemote(
        { secretInputMode: "ref", authChoice: "skip", json: true },
        {
          ...remoteConfig(remote),
          agents: { ownership: "explicit", entries: makeAgents() },
          bindings: [routeBinding("alpha", "user-1")],
          hooks: {
            internal: { enabled: false, entries: { "session-memory": { enabled: false } } },
          },
        },
        { ...remote, url },
      );
    },
  );

  it.each([
    ["ws://127.0.0.1:80", "ws://127.0.0.1", 80],
    ["ws://127.0.0.1", "ws://127.0.0.1:80", 18789],
  ] as const)(
    "preserves SSH port while changing %s to %s",
    async (originalUrl, nextUrl, sshPort) => {
      const ssh = { sshTarget: "operator@gateway.example.test", token: "existing-token" };
      await checkRemote(
        { remoteUrl: nextUrl },
        {
          gateway: { port: 18789, remote: { url: originalUrl, transport: "ssh", ...ssh } },
        },
        { url: nextUrl, ...ssh },
        sshPort,
      );
    },
  );

  it("completes explicit no-daemon setup without a startup wait when no gateway is listening", async () => {
    await withStateDir("state-local-health-hint-", async (stateDir) => {
      unreachable();
      const log = vi.fn();

      await runNonInteractiveSetup(
        { ...createOnboardLocalDaemonOptions(stateDir), installDaemon: false },
        { ...runtime, log },
      );

      expect(log.mock.calls.flat().join("\n")).toMatch(
        /Setup complete; gateway was not installed or started because daemon installation was explicitly skipped\.[\s\S]*Gateway did not become reachable[\s\S]*Classification: not-listening[\s\S]*only waits for an already-running gateway unless you pass `--install-daemon` to `openclaw onboard`[\s\S]*retry your command with `--install-daemon` or `--skip-health`\.[^\n]*`--skip-daemon`, and `--no-install-daemon`\./,
      );
      expect(gatewayReachableState.mock).toHaveBeenCalledOnce();
      expect(waitForGatewayReachableMock).not.toHaveBeenCalled();
    });
  }, 60_000);

  it("allows extended health checks for a managed Windows daemon", async () => {
    await withStateDir("state-local-daemon-health-", async (stateDir) => {
      const { openOpenClawStateDatabase } = await import("../state/openclaw-state-db.js");
      openOpenClawStateDatabase({ env: process.env });
      const { initializeFreshDaemonRuntimePinMigration } =
        await import("../infra/state-migrations.daemon-runtime-pins.js");
      initializeFreshDaemonRuntimePinMigration(process.env);
      gatewayReachableState.mock = vi.fn(async () => ({ ok: true }));
      using welcome = vi
        .spyOn(await import("../gateway/call.js"), "callGatewayCli")
        .mockResolvedValue({ sessionKey: null });

      await withMockedPlatform("win32", () =>
        runNonInteractiveSetup(createOnboardLocalDaemonOptions(stateDir), runtime),
      );

      expect(welcome).not.toHaveBeenCalledWith(
        expect.objectContaining({ method: "openclaw.setup.welcome" }),
      );
      expect(healthCommandMock).toHaveBeenCalledWith(
        expect.objectContaining({ timeoutMs: 90_000 }),
        expect.anything(),
      );
    });
  }, 60_000);

  it("emits a daemon-install failure even when health checks are skipped", async () => {
    await withStateDir("state-local-daemon-install-json-fail-", async (stateDir) => {
      installGatewayDaemonNonInteractiveMock.mockResolvedValueOnce({
        installed: false,
        skippedReason: "systemd-user-unavailable",
      });

      const { parsed } = await withMockedPlatform("linux", () =>
        jsonFailure(stateDir, { skipHealth: true }),
      );
      expect(parsed).toMatchObject({ ok: false, phase: "daemon-install" });
      expect(parsed.daemonInstall).toEqual({
        requested: true,
        installed: false,
        skippedReason: "systemd-user-unavailable",
      });
      expect(parsed.hints).toContain(
        "Fix: rerun without `--install-daemon` for one-shot setup, or enable a working user-systemd session and retry.",
      );
    });
  }, 60_000);

  it("emits structured JSON diagnostics when daemon health fails", async () => {
    await withStateDir("state-local-daemon-health-json-fail-", async (stateDir) => {
      const secret = await registeredSecret();
      unreachable(`gateway closed (1006 abnormal closure (no close frame)): ${secret}`);
      readLastGatewayErrorLineMock.mockResolvedValueOnce(
        `Gateway failed to start: required secrets are unavailable: ${secret}`,
      );

      const { parsed, output } = await jsonFailure(stateDir);
      expect(parsed).toMatchObject({
        ok: false,
        phase: "gateway-health",
        installDaemon: true,
        detail: expect.stringContaining("1006 abnormal closure"),
        gateway: { wsUrl: expect.stringContaining("ws://127.0.0.1:") },
        diagnostics: {
          service: { label: "LaunchAgent", loaded: true, runtimeStatus: "running", pid: 4242 },
          lastGatewayError: expect.stringContaining("required secrets are unavailable"),
        },
      });
      expect(parsed.hints).toContain("Run `openclaw gateway status --deep` for more detail.");
      expect(parsed.diagnostics?.service?.loadState).toEqual({ status: "loaded" });
      expect(output).not.toContain(secret);
    });
  }, 60_000);

  it("emits structured JSON failure when a reachable managed gateway fails its health check", async () => {
    await withStateDir("state-local-daemon-health-exit-json-", async (stateDir) => {
      gatewayReachableState.mock = vi.fn(async () => ({ ok: true }));
      healthCommandMock.mockImplementationOnce(async (...args: unknown[]) => {
        const { ExitError: RuntimeExitError } =
          await vi.importActual<typeof import("../runtime.js")>("../runtime.js");
        const healthRuntime = args[1] as RuntimeEnv;
        healthRuntime.log("Gateway is reachable.");
        healthRuntime.log("Gateway credentials rejected.");
        throw new RuntimeExitError(1);
      });

      const { parsed } = await jsonFailure(stateDir);
      expect(parsed).toMatchObject({
        ok: false,
        phase: "gateway-health",
        message: expect.stringContaining("health check failed"),
        detail: expect.stringContaining("Gateway credentials rejected."),
      });
      expect(parsed.hints).toContain("Run `openclaw health` for full diagnostics.");
    });
  }, 60_000);

  it("routes thrown health-check errors through the onboarding failure owner", async () => {
    await withStateDir("state-local-health-failure-text-", async (stateDir) => {
      const secret = await registeredSecret();
      gatewayReachableState.mock = vi.fn(async () => ({ ok: true }));
      healthCommandMock.mockRejectedValueOnce(new Error(`health request timed out: ${secret}`));

      const failure = await runNonInteractiveSetup(
        createOnboardLocalDaemonOptions(stateDir),
        runtime,
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).toMatch(/health check failed[\s\S]*health request timed out/);
      expect(String(failure)).not.toContain(secret);
    });
  }, 60_000);

  it("preserves unknown service inspection in JSON diagnostics", async () => {
    await withStateDir("state-local-daemon-health-unknown-", async (stateDir) => {
      unreachable();
      gatewayServiceMock.isLoaded.mockRejectedValueOnce(new Error("systemctl timed out"));

      const { parsed } = await jsonFailure(stateDir);
      expect(parsed.diagnostics?.service?.loaded).toBeNull();
      expect(parsed.diagnostics?.service?.loadState).toEqual({
        status: "unknown",
        detail: "Error: systemctl timed out",
      });
    });
  }, 60_000);
});
