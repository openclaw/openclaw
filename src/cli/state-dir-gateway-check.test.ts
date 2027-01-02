import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";

const mocks = vi.hoisted(() => ({
  callGateway: vi.fn(),
  probeGateway: vi.fn(),
  readServiceCommand: vi.fn(),
}));

vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway: mocks.callGateway,
}));
vi.mock("../gateway/probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/probe.js")>()),
  probeGateway: mocks.probeGateway,
}));
// mock-isolation: Compare fixture service commands without inspecting the host service manager.
vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({ readCommand: mocks.readServiceCommand }),
}));
import { GatewayCredentialsRequiredError } from "../gateway/call.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { checkCliGatewayStateDir, compareCliGatewayStateDirs } from "./state-dir-gateway-check.js";
describe("state-dir-gateway-check", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  let root: string;
  const check = (config: Parameters<typeof checkCliGatewayStateDir>[0]["config"] = {}) =>
    checkCliGatewayStateDir({ command: "openclaw configure", config });
  const serviceEnv = (environment: NodeJS.ProcessEnv) =>
    mocks.readServiceCommand.mockResolvedValue({ environment });
  beforeEach(async () => {
    root = tempDirs.make("openclaw-state-dir-check-");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
    mocks.callGateway.mockReset().mockRejectedValue(new Error("ECONNREFUSED"));
    mocks.probeGateway.mockReset().mockResolvedValue({ ok: false });
    mocks.readServiceCommand.mockReset().mockResolvedValue(null);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("uses canonical path identity for a missing config below a symlink", async () => {
    const stateLink = path.join(root, "gateway-link");
    await fs.symlink(root, stateLink);

    expect(
      compareCliGatewayStateDirs({
        cliStateDir: stateLink,
        cliConfigPath: path.join(stateLink, "openclaw.json"),
        gatewayStateDir: root,
        source: "live Gateway",
        mode: "refuse",
      }),
    ).toEqual({ kind: "allow" });
  });

  it
    .skipIf(process.platform !== "win32")
    .each(
      [1, 2, 3, 4].flatMap((depth) =>
        (["upper", "lower", "alternating", "inverse"] as const).flatMap((casing) =>
          (["live Gateway", "installed Gateway service"] as const).flatMap((source) =>
            (["warn", "refuse"] as const).map((mode) => ({ depth, casing, source, mode })),
          ),
        ),
      ),
    )(
    "preserves Windows identity at depth $depth with $casing case for $source/$mode",
    async ({ depth, casing, source, mode }) => {
      const renderCase = (value: string) => {
        if (casing === "upper") {
          return value.toUpperCase();
        }
        if (casing === "lower") {
          return value.toLowerCase();
        }
        return Array.from(value, (char, index) =>
          (index % 2 === 0) === (casing === "alternating")
            ? char.toUpperCase()
            : char.toLowerCase(),
        ).join("");
      };
      const suffix = Array.from({ length: depth }, (_, index) => `State${index}Leaf`);
      const cliStateDir = path.join(root, ...suffix);
      const gatewayStateDir = path.join(root, ...suffix.map(renderCase));
      const cliConfigPath = path.join(cliStateDir, "OpenClaw.json");
      const gatewayConfigPath = path.join(gatewayStateDir, renderCase("OpenClaw.json"));
      await expect(fs.lstat(cliStateDir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.lstat(gatewayStateDir)).rejects.toMatchObject({ code: "ENOENT" });
      const params = {
        cliStateDir,
        cliConfigPath,
        gatewayStateDir,
        gatewayConfigPath,
        source,
        mode,
      };

      expect(
        compareCliGatewayStateDirs({
          ...params,
          gatewayStateDir: path.join(root, "OtherState"),
          gatewayConfigPath: cliConfigPath,
        }),
      ).toMatchObject({
        kind: mode,
        message: expect.stringContaining("different state directories"),
      });
      expect(
        compareCliGatewayStateDirs({
          ...params,
          gatewayStateDir: cliStateDir,
          gatewayConfigPath: path.join(cliStateDir, "OtherConfig.json"),
        }),
      ).toMatchObject({
        kind: mode,
        message: expect.stringContaining("different config paths"),
      });
      expect(compareCliGatewayStateDirs(params)).toEqual({ kind: "allow" });
    },
  );

  it("refuses an offline home mismatch using the recorded service environment", async () => {
    const canonicalRoot = await fs.realpath(root);
    const serviceHome = path.join(canonicalRoot, "service-home");
    const cliHome = path.join(canonicalRoot, "cli-home");
    const serviceRuntimeHome = path.join(serviceHome, "runtime");
    vi.stubEnv("HOME", serviceHome);
    vi.stubEnv("OPENCLAW_HOME", cliHome);
    vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    serviceEnv({ HOME: serviceHome, OPENCLAW_HOME: serviceRuntimeHome });

    await expect(check()).resolves.toMatchObject({
      kind: "refuse",
      message: expect.stringContaining(path.join(serviceRuntimeHome, ".openclaw")),
    });
    const inspectedEnv = mocks.readServiceCommand.mock.calls[0]?.[0];
    expect(inspectedEnv).not.toHaveProperty("OPENCLAW_HOME");
    expect(mocks.readServiceCommand.mock.calls[0]?.[1]).toMatchObject({ requireEffective: true });
  });

  const selectorKey =
    process.platform === "darwin"
      ? "OPENCLAW_LAUNCHD_LABEL"
      : process.platform === "win32"
        ? "OPENCLAW_WINDOWS_TASK_NAME"
        : "OPENCLAW_SYSTEMD_UNIT";

  it.each([
    ["names an inherited selector for another service", "production-gateway", true],
    ["keeps the uninstall advice for this profile's own service", undefined, false],
  ] as const)("%s", async (_name, selector, named) => {
    const canonicalRoot = await fs.realpath(root);
    vi.stubEnv("OPENCLAW_PROFILE", "beta");
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(canonicalRoot, "beta"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(canonicalRoot, "beta", "openclaw.json"));
    const {
      resolveGatewayLaunchAgentLabel,
      resolveGatewaySystemdServiceName,
      resolveGatewayWindowsTaskName,
    } = await import("../daemon/constants.js");
    const ownService =
      process.platform === "darwin"
        ? resolveGatewayLaunchAgentLabel("beta")
        : process.platform === "win32"
          ? `\\${resolveGatewayWindowsTaskName("beta").toUpperCase()}`
          : resolveGatewaySystemdServiceName("beta");
    vi.stubEnv(selectorKey, selector ?? ownService);
    serviceEnv({ OPENCLAW_STATE_DIR: path.join(canonicalRoot, "production") });

    const outcome = await check();

    expect(outcome.kind).toBe("refuse");
    const message = outcome.kind === "refuse" ? outcome.message : "";
    expect(message).toContain("Fix: run OPENCLAW_STATE_DIR=");
    expect(message).toContain("uninstall or reconfigure");
    if (named) {
      expect(message).toContain(
        `This shell selects that service with ${selectorKey}=production-gateway`,
      );
      expect(message).toContain(`remove ${selectorKey} from this shell's environment`);
    } else {
      expect(message).not.toContain("This shell selects");
    }
  });

  it.each(["status", "probe"])("rejects an interrupted %s read", async (stage) => {
    const work = new AsyncWorkScope();
    mocks.callGateway.mockRejectedValue(
      new GatewayCredentialsRequiredError({ method: "status", configPath: "openclaw.json" }),
    );
    const read = stage === "status" ? mocks.callGateway : mocks.probeGateway;
    read.mockImplementation(async (options: { signal?: AbortSignal }) => {
      expect(options.signal).toBe(work.signal);
      work.beginClose();
      return { ok: false, error: "aborted" };
    });
    await expect(work.run(() => check())).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.readServiceCommand).toHaveBeenCalledTimes(stage === "probe" ? 1 : 0);
    expect(mocks.probeGateway).toHaveBeenCalledTimes(stage === "probe" ? 1 : 0);
  });

  it("allows an offline command and does not probe an ordinary transport failure", async () => {
    await expect(check()).resolves.toEqual({ kind: "allow" });
    expect(mocks.probeGateway).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "linux")(
    "does not suggest clearing a selector for this profile's legacy systemd unit",
    async () => {
      const canonicalRoot = await fs.realpath(root);
      vi.stubEnv("OPENCLAW_PROFILE", "beta");
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(canonicalRoot, "beta"));
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(canonicalRoot, "beta", "openclaw.json"));
      vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", "openclaw-beta.service");
      serviceEnv({ OPENCLAW_STATE_DIR: path.join(canonicalRoot, "legacy") });

      const outcome = await check();

      expect(outcome.kind).toBe("refuse");
      expect(outcome.kind === "refuse" ? outcome.message : "").not.toContain("This shell selects");
    },
  );

  it("keeps the selected profile in the service inspection command", async () => {
    vi.stubEnv("OPENCLAW_PROFILE", "lab");
    serviceEnv({});
    await expect(check()).resolves.toMatchObject({
      kind: "warn",
      message: expect.stringContaining("openclaw --profile lab gateway status --deep"),
    });
  });

  it.each(["error", "missing home"])(
    "warns without inferring paths or exposing %s",
    async (failure) => {
      if (failure === "error") {
        mocks.readServiceCommand.mockRejectedValue(new Error("private-service-inspection-canary"));
      } else {
        serviceEnv({ PATH: "/synthetic/bin" });
      }
      const result = await check();
      expect(result).toMatchObject({
        kind: "warn",
        message: expect.stringContaining("could not be verified"),
      });
      expect(JSON.stringify(result)).not.toContain("private-service-inspection-canary");
    },
  );

  it("redacts credentials in remote target warnings", async () => {
    const url =
      "wss://private-url-user:private-url-password@gateway.example?token=private-url-token";
    const result = await check({ gateway: { mode: "remote", remote: { url } } });
    expect(result.kind).toBe("warn");
    expect(JSON.stringify(result)).not.toContain("private-url-");
    expect(mocks.callGateway).not.toHaveBeenCalled();
    expect(mocks.readServiceCommand).not.toHaveBeenCalled();
  });
});
