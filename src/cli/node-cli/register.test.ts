import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StartupMaintenanceRequiredError } from "../../infra/startup-maintenance-required.js";
import { encodePairingSetupCode } from "../../pairing/setup-code-payload.js";
import { createProgramContext } from "../program/context.js";
import { setProgramContext } from "../program/program-context.js";
import { registerNodeCli } from "./register.js";

const pairPin = "ab".repeat(32),
  explicitPin = "cd".repeat(32),
  savedPin = "ef".repeat(32);
type LoadNodeHostConfig = typeof import("../../node-host/config.js").loadNodeHostConfig;
const mocks = vi.hoisted(() => ({
  defaultRuntime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
  loadNodeHostConfig: vi.fn<LoadNodeHostConfig>(async () => null),
  runNodeHost: vi.fn(),
  runNodeJoin: vi.fn(),
  runNodeHostWorker: vi.fn(),
  runNodeDaemonInstall: vi.fn(),
  runNodeDaemonLifecycle: vi.fn(),
  runNodeDaemonStatus: vi.fn(),
}));
// mock-isolation: Command dispatch must not install or alter host services.
vi.mock("./daemon.js", () => mocks);
// mock-isolation: Saved configuration is an explicit per-case fixture, never the operator's file.
vi.mock("../../node-host/config.js", () => ({ loadNodeHostConfig: mocks.loadNodeHostConfig }));
// mock-isolation: Assert dispatch without starting a real node host.
vi.mock("../../node-host/runner.js", () => ({ runNodeHost: mocks.runNodeHost }));
// mock-isolation: Exercise CLI dispatch without redeeming a real invitation.
vi.mock("../../node-host/openclaw-id-join.js", () => ({ runNodeJoin: mocks.runNodeJoin }));
// mock-isolation: Assert worker options without starting a real worker.
vi.mock("../../node-host/worker.js", () => ({ runNodeHostWorker: mocks.runNodeHostWorker }));
// mock-isolation: Capture command output and exits without affecting the test process.
vi.mock("../../runtime.js", () => ({ defaultRuntime: mocks.defaultRuntime }));
const { defaultRuntime: runtime } = mocks;

function run(args: string, ...tail: string[]) {
  const quiet = () => undefined;
  const program = new Command().exitOverride();
  program.configureOutput({ writeErr: quiet, writeOut: quiet });
  registerNodeCli(program);
  return program.parseAsync(["node", ...args.split(" "), ...tail], { from: "user" });
}
const expectHost = (expected: Record<string, unknown>) =>
  expect(mocks.runNodeHost).toHaveBeenCalledWith(expect.objectContaining(expected));
const pairingPayload = {
  url: "wss://paired.example:8443",
  bootstrapToken: "bootstrap-123",
  tlsFingerprint: `sha256:${pairPin.toUpperCase()}`,
};
const expiredCode = encodePairingSetupCode({ ...pairingPayload, expiresAtMs: 1 });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadNodeHostConfig.mockResolvedValue(null);
});
afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ["worker --desktop-sharing", mocks.runNodeHostWorker, [{ desktopSharingEnabled: true }]],
  ["status --json", mocks.runNodeDaemonStatus, [{ json: true }]],
  ["uninstall --json", mocks.runNodeDaemonLifecycle, ["uninstall", { json: true }]],
] as const)("forwards node %s", async (args, target, expected) => {
  await run(args);
  expect(target).toHaveBeenCalledWith(...expected);
});

it.each([
  ["--commands fixture.read join", ["fixture.read"], undefined],
  [
    "join --commands fixture.read --commands fixture.list",
    ["fixture.list", "fixture.read"],
    undefined,
  ],
  ["--all-commands join", undefined, true],
  ["join --all-commands", undefined, true],
] as const)("forwards node enrollment options: %s", async (args, commands, allCommands) => {
  const link = "openclaw-node://join#synthetic-invitation";
  await run(
    args,
    link,
    "--service",
    "--discovery-url",
    "https://discovery.example",
    "--display-name",
    "Build Node",
  );
  expect(mocks.runNodeJoin).toHaveBeenCalledWith(link, {
    service: true,
    discoveryUrl: "https://discovery.example",
    displayName: "Build Node",
    commands,
    allCommands,
  });
  expect(mocks.loadNodeHostConfig).not.toHaveBeenCalled();
  expect(mocks.runNodeHost).not.toHaveBeenCalled();
  expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
});

it("reports enrollment failures through the CLI runtime", async () => {
  mocks.runNodeJoin.mockRejectedValueOnce(new Error("Node invitation expired."));
  await run("join", "openclaw-node://join#synthetic-invitation");
  expect(runtime.error).toHaveBeenCalledWith("Node invitation expired.");
  expect(runtime.exit).toHaveBeenCalledWith(1);
});

it("passes exact-device resume to the node owner", async () => {
  await run("run --ephemeral --resume-device device-1");
  expectHost({ ephemeral: true, resumeDeviceId: "device-1" });
});

it.each([
  "--commands fixture.read,fixture.list install",
  "install --commands fixture.read --commands fixture.list,fixture.read",
])("accepts exact command allowlists: %s", async (args) => {
  await run(args);
  expect(mocks.runNodeDaemonInstall).toHaveBeenLastCalledWith(
    expect.objectContaining({ commands: ["fixture.list", "fixture.read"] }),
  );
});

it.each([
  ["linux", undefined],
  ["linux", "/srv/shared"],
  ["linux", "~/different root"],
  ["win32", undefined],
  ["win32", "/srv/shared"],
  ["win32", "~/different root"],
] as const)("pre-.env values on %s (%s)", async (platform, shellIncludeRoots) => {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  vi.stubEnv("OPENCLAW_INCLUDE_ROOTS", "/srv/shared");
  const program = new Command().exitOverride();
  program.configureOutput({ writeErr: () => undefined, writeOut: () => undefined });
  setProgramContext(
    program,
    createProgramContext({
      runtimeRecoveryEnv: {
        NODE_EXTRA_CA_CERTS: "./shell-ca.pem",
        [platform === "win32" ? "node_use_system_ca" : "NODE_USE_SYSTEM_CA"]: "0",
        ...(shellIncludeRoots === undefined
          ? {}
          : {
              [platform === "win32" ? "openclaw_include_roots" : "OPENCLAW_INCLUDE_ROOTS"]:
                shellIncludeRoots,
            }),
      },
    }),
  );
  registerNodeCli(program);
  const expected = expect.objectContaining({
    shellExtraCaCerts: "./shell-ca.pem",
    shellUseSystemCa: "0",
    shellIncludeRoots,
  });
  await program.parseAsync(["node", "install"], { from: "user" });
  expect(mocks.runNodeDaemonInstall).toHaveBeenLastCalledWith(expected);
  const link = "openclaw-node://join#synthetic-invitation";
  await program.parseAsync(["node", "join", link, "--service"], { from: "user" });
  expect(mocks.runNodeJoin).toHaveBeenLastCalledWith(link, expected);
});

it("rejects empty command ids instead of silently widening the surface", async () => {
  await expect(run("run --commands fixture.list,")).rejects.toThrow("non-empty command ids");
  expect(mocks.runNodeHost).not.toHaveBeenCalled();
});

it.each([
  "run --all-commands --commands fixture.read",
  "--all-commands run --commands fixture.read",
  "--commands fixture.read run --all-commands",
  "--commands fixture.read --all-commands run",
  "join openclaw-node://join --all-commands --commands fixture.read",
  "--all-commands join openclaw-node://join --commands fixture.read",
  "--commands fixture.read join openclaw-node://join --all-commands",
])("rejects conflicting command selections: %s", async (args) => {
  await expect(run(args)).rejects.toThrow(/--all-commands.*--commands/);
  expect(mocks.runNodeJoin).not.toHaveBeenCalled();
  expect(mocks.runNodeHost).not.toHaveBeenCalled();
  expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
  expect(mocks.loadNodeHostConfig).not.toHaveBeenCalled();
});

it("hosts worker turns only on request: --ephemeral", async () => {
  const program = await run("run --ephemeral");
  expectHost({ forceWorkerRuns: true, ephemeral: true });
  const node = program.commands.find((command) => command.name() === "node");
  expect(
    node?.commands.find((command) => command.name() === "run")?.helpInformation(),
  ).not.toContain("--ephemeral");
});

it("allows expired fallback pairing without preferring its token", async () => {
  await run("run --pair-if-needed", expiredCode);
  expect(runtime.error).not.toHaveBeenCalled();
  expectHost({
    gatewayHost: "paired.example",
    gatewayBootstrapToken: "bootstrap-123",
    gatewayBootstrapExpiresAtMs: 1,
    preferGatewayBootstrapToken: false,
  });
});

it("lets explicit gateway flags override --pair values", async () => {
  const code = encodePairingSetupCode(pairingPayload);
  await run(
    `run --host explicit.example --port 19000 --tls-fingerprint sha256:${explicitPin} --pair`,
    code,
  );
  expectHost({
    gatewayHost: "explicit.example",
    gatewayPort: 19000,
    gatewayTls: true,
    gatewayTlsFingerprint: explicitPin,
    gatewayCandidates: undefined,
    gatewayBootstrapToken: "bootstrap-123",
    preferGatewayBootstrapToken: true,
  });
});

it.each([
  [["--port", "abc"], expect.stringContaining("Invalid --port")],
  [
    ["--no-tls", "--tls-fingerprint", pairPin],
    "--no-tls cannot be combined with --tls-fingerprint",
  ],
  [["--tls-fingerprint", "sha256:abc123"], expect.stringContaining("Invalid TLS fingerprint")],
  [["--pair", ""], "Invalid pairing setup code or URL."],
  [["--pair-if-needed", ""], "Invalid pairing setup code or URL."],
  [["--pair", expiredCode], "Pairing setup code has expired."],
] as const)("rejects invalid connection flags %j before starting the host", async (args, error) => {
  await run("run", ...args);
  expect(mocks.runNodeHost).not.toHaveBeenCalled();
  expect(runtime.error).toHaveBeenCalledWith(error);
  expect(runtime.exit).toHaveBeenCalledWith(1);
});

it("propagates a newer schema from saved node settings to the CLI exit handler", async () => {
  const error = new Error("Cannot load node settings", {
    cause: new StartupMaintenanceRequiredError("newer-schema", "State schema is too new"),
  });
  mocks.loadNodeHostConfig.mockRejectedValueOnce(error);
  await expect(run("run")).rejects.toBe(error);
  expect(mocks.runNodeHost).not.toHaveBeenCalled();
  expect(runtime.error).not.toHaveBeenCalled();
  expect(runtime.exit).not.toHaveBeenCalled();
});

it.each([
  { args: ["--port", "19001"], changed: false, plaintext: false },
  { args: ["--tls-fingerprint", ""], changed: false, plaintext: false },
  { args: ["--tls-fingerprint", "   "], changed: false, plaintext: false },
  { args: ["--port", "19002"], changed: true, plaintext: false },
  { args: ["--no-tls"], changed: false, plaintext: true },
])("inherits saved TLS only for its endpoint: $args", async ({ args, changed, plaintext }) => {
  mocks.loadNodeHostConfig.mockResolvedValue({
    version: 1,
    nodeId: "node-existing",
    gateway: {
      host: "10.0.0.2",
      port: 19001,
      tls: true,
      tlsFingerprint: savedPin,
      contextPath: "/saved",
    },
  });
  await run("run", ...args);
  expectHost({
    gatewayTls: plaintext ? false : changed ? undefined : true,
    gatewayTlsFingerprint: changed || plaintext ? undefined : savedPin,
    gatewayContextPath: changed ? undefined : "/saved",
    ...(!changed ? { gatewayHost: "10.0.0.2", gatewayPort: 19001 } : {}),
  });
});

it.each(["", "help"])("prints help for node %s", async (subcommand) => {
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
  registerNodeCli(program);
  try {
    process.exitCode = subcommand ? undefined : 1;
    const parsed = program.parseAsync(subcommand ? ["node", subcommand] : ["node"], {
      from: "user",
    });
    if (subcommand) {
      await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
    } else {
      await parsed;
      expect(process.exitCode).toBe(0);
    }
    expect(stdout.join("")).toContain("Usage: openclaw node [options] [command]");
    expect(stdout.join("")).toContain("  help [command]");
    expect(stderr).toEqual([]);
    expect(mocks.runNodeHost).not.toHaveBeenCalled();
    expect(runtime.exit).not.toHaveBeenCalled();
  } finally {
    process.exitCode = previousExitCode;
  }
});
