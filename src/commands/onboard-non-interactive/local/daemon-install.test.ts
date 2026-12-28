import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { removeProviderAuthProfilesWithLock } from "../../../agents/auth-profiles/profiles.js";
import type { OpenClawConfig } from "../../../config/config.js";
import { assertNoOpenClawAgentDatabaseLeasesReadOnly } from "../../../state/openclaw-agent-db-lease-inspection.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { withMockedPlatform } from "../../../test-utils/vitest-spies.js";
import { resolveOnboardingAgentTarget } from "../../onboard-agent-target.js";
import { createThrowingRuntime } from "../../onboard-non-interactive.test-helpers.js";
import { finishNonInteractiveLocalSetup } from "../local.js";
import { installGatewayDaemonNonInteractive } from "./daemon-install.js";

const readDaemonRuntimePinForInstall = vi.hoisted(() =>
  vi.fn<typeof import("../../../daemon/runtime-pin-state.js").readDaemonRuntimePinForInstall>(),
);
// mock-isolation: Service-planning fixtures replace pin admission without opening stores or native locks.
vi.mock("../../../daemon/runtime-pin-state.js", () => ({
  readDaemonRuntimePinForInstall,
  withDaemonRuntimePinMigration: async <T>(_env: NodeJS.ProcessEnv, read: () => T): Promise<T> =>
    read(),
}));

const buildGatewayInstallPlan = vi.hoisted(() => vi.fn());
const gatewayInstallErrorHint = vi.hoisted(() => vi.fn(() => "hint"));
const resolveGatewayInstallToken = vi.hoisted(() => vi.fn());
const serviceInstall = vi.hoisted(() => vi.fn(async () => {}));
const serviceReadCommand = vi.hoisted(() => vi.fn());
const ensureSystemdUserLingerNonInteractive = vi.hoisted(() => vi.fn(async () => {}));
const isSystemdUserServiceAvailable = vi.hoisted(() => vi.fn(async () => true));

// mock-isolation: Onboarding fixtures do not publish host launchers or edit host PATH.
vi.mock("../../../daemon/terminal-cli.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../daemon/terminal-cli.js")>()),
  installGatewayTerminalCli: vi.fn(async () => {}),
}));

vi.mock("../../daemon-install-helpers.js", () => ({
  buildGatewayInstallPlan,
  gatewayInstallErrorHint,
}));

vi.mock("../../gateway-install-token.js", () => ({
  resolveGatewayInstallToken,
}));

vi.mock("../../../daemon/service.js", () => ({
  resolveGatewayService: vi.fn(() => ({
    install: serviceInstall,
    readCommand: serviceReadCommand,
  })),
}));

vi.mock("../../../daemon/systemd.js", () => ({
  isSystemdUserServiceAvailable,
}));

vi.mock("../../daemon-runtime.js", () => ({
  DEFAULT_GATEWAY_DAEMON_RUNTIME: "node",
}));

vi.mock("../../systemd-linger.js", () => ({
  ensureSystemdUserLingerNonInteractive,
}));

describe("installGatewayDaemonNonInteractive", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readDaemonRuntimePinForInstall.mockReturnValue({ revision: "empty", stored: false });
    serviceReadCommand.mockResolvedValue(null);
    isSystemdUserServiceAvailable.mockResolvedValue(true);
    resolveGatewayInstallToken.mockResolvedValue({
      warnings: [],
    });
    buildGatewayInstallPlan.mockResolvedValue({
      programArguments: ["openclaw", "gateway", "run"],
      workingDirectory: "/tmp",
      environment: {},
    });
  });

  it("releases the provider setup database before the service starts Gateway Doctor", async () => {
    await withOpenClawTestState({ scenario: "empty" }, async (state) => {
      await removeProviderAuthProfilesWithLock({
        agentDir: state.agentDir(),
        provider: "llama-cpp",
        profileIds: ["llama-cpp:default"],
      });
      serviceInstall.mockImplementationOnce(() => assertNoOpenClawAgentDatabaseLeasesReadOnly());

      await installGatewayDaemonNonInteractive({
        nextConfig: {},
        opts: { installDaemon: true },
        runtime: createThrowingRuntime(),
        port: 18789,
      });
      expect(serviceInstall).toHaveBeenCalledOnce();
    });
  });

  it("preserves stored heap controls without passing plaintext tokens for SecretRef-managed install", async () => {
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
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
    serviceReadCommand.mockResolvedValue(existingCommand);

    await installGatewayDaemonNonInteractive({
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
      } as OpenClawConfig,
      opts: { installDaemon: true },
      runtime,
      port: 18789,
    });

    expect(resolveGatewayInstallToken).toHaveBeenCalledTimes(1);
    expect(buildGatewayInstallPlan).toHaveBeenCalledTimes(1);
    expect(buildGatewayInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({
        existingCommand,
      }),
    );
    expect(buildGatewayInstallPlan.mock.calls[0]?.[0]).not.toHaveProperty("existingEnvironment");
    expect(
      "token" in
        expectDefined(
          buildGatewayInstallPlan.mock.calls[0],
          "buildGatewayInstallPlan.mock.calls[0] test invariant",
        )[0],
    ).toBe(false);
    expect(serviceInstall).toHaveBeenCalledTimes(1);
  });

  it("forwards Bun as the explicit daemon runtime", async () => {
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

    await installGatewayDaemonNonInteractive({
      nextConfig: {} as OpenClawConfig,
      opts: { installDaemon: true, daemonRuntime: "bun" },
      runtime,
      port: 18789,
    });

    expect(buildGatewayInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ runtime: "bun" }),
    );
    expect(runtime.error).not.toHaveBeenCalled();
  });

  async function jsonInstallFailure() {
    const runtime = { log: vi.fn(), error: vi.fn(), exit: createThrowingRuntime().exit };
    await expect(
      finishNonInteractiveLocalSetup({
        opts: { installDaemon: true, json: true, skipHealth: true },
        runtime,
        mode: "local",
        nextConfig: {},
        gatewayResult: {
          nextConfig: {},
          port: 18789,
          bind: "loopback",
          authMode: "token",
          tailscaleMode: "off",
        },
        authChoice: "skip",
        finalTarget: resolveOnboardingAgentTarget({}, "main"),
      }),
    ).rejects.toThrow("exit:1");
    expect(runtime.log).toHaveBeenCalledOnce();
    const result: unknown = JSON.parse(String(runtime.log.mock.calls[0]?.[0]));
    expect(result).toMatchObject({
      ok: false,
      phase: "daemon-install",
      daemonInstall: { requested: true, installed: false },
    });
    return { result, runtime };
  }

  it("reports a lost systemd session in one JSON result", async () => {
    isSystemdUserServiceAvailable.mockResolvedValue(false);
    const { result } = await withMockedPlatform("linux", jsonInstallFailure);
    expect(result).toMatchObject({ daemonInstall: { skippedReason: "systemd-user-unavailable" } });
  });

  it("reports the unresolved token and recovery hint before exiting in JSON mode", async () => {
    resolveGatewayInstallToken.mockResolvedValue({
      warnings: [],
      unavailableReason: "unresolved token",
    });
    const { result } = await jsonInstallFailure();
    expect(result).toMatchObject({
      message: "Gateway install blocked: unresolved token",
      hints: ["Fix gateway auth config/token input and rerun setup."],
    });
    expect(serviceInstall).not.toHaveBeenCalled();
  });

  it("keeps service output, warnings and install hints off JSON stdout", async () => {
    resolveGatewayInstallToken.mockResolvedValue({ warnings: ["token warning"] });
    buildGatewayInstallPlan.mockImplementationOnce(
      ({ warn }: { warn: (message: string) => void }) => {
        warn("plan warning");
        return { programArguments: ["openclaw", "gateway"], environment: {} };
      },
    );
    serviceInstall.mockRejectedValueOnce(new Error("install failed"));
    const { runtime } = await jsonInstallFailure();
    expect(serviceInstall).toHaveBeenCalledWith(
      expect.objectContaining({ stdout: process.stderr }),
    );
    for (const message of ["token warning", "plan warning", "hint"]) {
      expect(runtime.error).toHaveBeenCalledWith(message);
    }
  });

  it("aborts with actionable error when SecretRef is unresolved", async () => {
    resolveGatewayInstallToken.mockResolvedValue({
      unavailableReason: "gateway.auth.token SecretRef is configured but unresolved (boom).",
      warnings: [],
    });
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

    await installGatewayDaemonNonInteractive({
      nextConfig: {} as OpenClawConfig,
      opts: { installDaemon: true },
      runtime,
      port: 18789,
    });

    expect(runtime.error.mock.calls).toEqual([
      [
        "Gateway install blocked: gateway.auth.token SecretRef is configured but unresolved (boom). Fix gateway auth config/token input and rerun setup.",
      ],
    ]);
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(buildGatewayInstallPlan).not.toHaveBeenCalled();
    expect(serviceInstall).not.toHaveBeenCalled();
  });

  it("returns a skipped result when Linux user systemd is unavailable", async () => {
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const originalPlatform = process.platform;

    isSystemdUserServiceAvailable.mockResolvedValue(false);
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: "linux",
    });

    try {
      const result = await installGatewayDaemonNonInteractive({
        nextConfig: {} as OpenClawConfig,
        opts: { installDaemon: true },
        runtime,
        port: 18789,
      });

      expect(result).toEqual({
        installed: false,
        skippedReason: "systemd-user-unavailable",
      });
      expect(runtime.log.mock.calls).toEqual([
        [
          "Systemd user services are unavailable; skipping service install. Use a direct shell run (`openclaw gateway run`) or rerun without --install-daemon on this session.",
        ],
      ]);
      expect(buildGatewayInstallPlan).not.toHaveBeenCalled();
      expect(serviceInstall).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", {
        configurable: true,
        value: originalPlatform,
      });
    }
  });
  it.each([undefined, "node", "bun"] as const)(
    "carries installed pin intent through setup (explicit=%s)",
    async (daemonRuntime) => {
      const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
      const pin = { runtime: "bun", path: "/opt/pinned/bun" } as const;
      const expected = { revision: "installed-pin", stored: true, pin };
      const existingCommand = {
        programArguments: [pin.path, "/app/openclaw.mjs", "gateway"],
        environment: { OPENCLAW_WRAPPER: "/opt/wrapper" },
      };
      serviceReadCommand.mockResolvedValue(existingCommand);
      readDaemonRuntimePinForInstall.mockReturnValue(expected);
      await installGatewayDaemonNonInteractive({
        nextConfig: {},
        opts: { installDaemon: true, daemonRuntime },
        runtime,
        port: 18789,
      });
      expect(buildGatewayInstallPlan).toHaveBeenCalledWith(
        expect.objectContaining({
          runtime: daemonRuntime ?? "bun",
          pinnedRuntimePath: daemonRuntime ? undefined : pin.path,
          existingCommand,
          env: expect.objectContaining({ OPENCLAW_WRAPPER: "/opt/wrapper" }),
        }),
      );
      expect(serviceInstall).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimePinUpdate: { expected, pin: daemonRuntime ? undefined : pin },
        }),
      );
    },
  );
});
