import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/config.js";
import type { GuardedFetchOptions } from "../infra/net/fetch-guard.js";
import type { NodeHostConfig, NodeHostGatewayConfig } from "../node-host/config.js";
import { encodePairingSetupCode } from "../pairing/setup-code-payload.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { registerConnectCli } from "./connect-cli.js";
import { createProgramContext } from "./program/context.js";
import { setProgramContext } from "./program/program-context.js";

const mocks = vi.hoisted(() => ({
  runNodeHost: vi.fn(),
  runNodeJoin: vi.fn(),
  loadResumableNodeHostGateway: vi.fn<() => Promise<NodeHostGatewayConfig | undefined>>(
    async () => undefined,
  ),
  runNodeDaemonInstall: vi.fn(),
  findNodeServiceConfigMismatch: vi.fn<() => Promise<string | undefined>>(async () => undefined),
  fetchWithSsrFGuard: vi.fn(),
  loadNodeHostConfig: vi.fn<() => Promise<NodeHostConfig | null>>(async () => null),
  mutateConfigFileWithRetry: vi.fn(),
  runtime: {
    error: vi.fn(),
    exit: vi.fn(),
  },
}));

vi.mock("../node-host/runner.js", () => ({
  loadResumableNodeHostGateway: mocks.loadResumableNodeHostGateway,
  runNodeHost: mocks.runNodeHost,
}));
// mock-isolation: Node enrollment is owned separately; never redeem real invitations here.
vi.mock("../node-host/openclaw-id-join.js", () => ({ runNodeJoin: mocks.runNodeJoin }));
vi.mock("../node-host/config.js", () => ({ loadNodeHostConfig: mocks.loadNodeHostConfig }));
// mock-isolation: Connect fixtures capture config mutations without reading or writing operator state.
vi.mock("../config/config.js", () => ({
  getRuntimeConfig: vi.fn(() => ({})),
  loadConfig: vi.fn(() => ({})),
  captureRuntimeConfigAsyncReader: () => async () => ({}),
  mutateConfigFileWithRetry: mocks.mutateConfigFileWithRetry,
}));
// mock-isolation: Service inspection and install would reach the host service manager.
vi.mock("./node-cli/daemon.js", () => ({
  findNodeServiceConfigMismatch: mocks.findNodeServiceConfigMismatch,
  runNodeDaemonInstall: mocks.runNodeDaemonInstall,
}));
vi.mock("../infra/net/fetch-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/net/fetch-guard.js")>();
  mocks.fetchWithSsrFGuard.mockImplementation(actual.fetchWithSsrFGuard);
  return { fetchWithSsrFGuard: mocks.fetchWithSsrFGuard };
});
vi.mock("../runtime.js", () => ({ defaultRuntime: mocks.runtime }));

const payload = {
  url: "wss://192.168.1.20:8443/openclaw-gw",
  urls: ["wss://192.168.1.20:8443/openclaw-gw", "wss://gateway.tailnet.example/tailnet-gw"],
  bootstrapToken: "bootstrap-token",
  tlsFingerprint: "ab".repeat(32),
};

function setupCode(): string {
  return encodePairingSetupCode(payload);
}

function joinResponse(contentType: string, finalUrl?: string) {
  const release = vi.fn().mockResolvedValue(undefined);
  mocks.fetchWithSsrFGuard.mockResolvedValueOnce({
    response: new Response(JSON.stringify(payload), { headers: { "content-type": contentType } }),
    finalUrl,
    release,
  });
  return release;
}

function failureOutput(): string {
  return mocks.runtime.error.mock.calls.map((call) => String(call[0])).join("\n");
}

function expectFailure(message: unknown) {
  expect(mocks.runNodeJoin).not.toHaveBeenCalled();
  if (typeof message === "string") {
    expect(failureOutput()).toContain(message);
  } else {
    expect(failureOutput()).toEqual(message);
  }
  expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
  expect(mocks.runNodeHost).not.toHaveBeenCalled();
  expect(mocks.mutateConfigFileWithRetry).not.toHaveBeenCalled();
  expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
}

function savedAccessGateway(
  host: string,
  port: number,
  tls: boolean,
  clientId: string,
  clientSecret: string,
) {
  mocks.loadNodeHostConfig.mockResolvedValueOnce({
    version: 1,
    nodeId: "node-test",
    gateway: { host, port, tls, cloudflareAccess: { clientId, clientSecret } },
  });
}

function expectBootstrap() {
  expect(mocks.runNodeHost).toHaveBeenCalledWith(
    expect.objectContaining({ stopAfterFirstConnect: true }),
  );
  expect(mocks.runNodeHost.mock.calls[0]?.[0]).not.toHaveProperty("forceWorkerRuns");
}

async function runConnect(args: string[], runtimeRecoveryEnv?: NodeJS.ProcessEnv): Promise<void> {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeErr: () => undefined });
  if (runtimeRecoveryEnv) {
    setProgramContext(program, createProgramContext({ runtimeRecoveryEnv }));
  }
  registerConnectCli(program);
  await program.parseAsync(["connect", ...args], { from: "user" });
}

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("connect cli", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runNodeHost.mockResolvedValue({ connected: true });
    mocks.runNodeDaemonInstall.mockResolvedValue(undefined);
    mocks.mutateConfigFileWithRetry.mockResolvedValue(undefined);
    mocks.runtime.exit.mockImplementation(() => {});
  });

  it.each([
    [[], false, undefined, undefined],
    [
      ["--service", "--commands", "fixture.read,fixture.list"],
      true,
      ["fixture.list", "fixture.read"],
      undefined,
    ],
    [["--all-commands"], false, undefined, true],
  ] as const)(
    "routes node invitations with flags %j",
    async (flags, service, commands, allCommands) => {
      const link = "openclaw-node://join#synthetic-invitation";
      await runConnect([
        link,
        ...flags,
        "--discovery-url",
        "https://discovery.example",
        "--display-name",
        "Build Node",
      ]);
      expect(mocks.runNodeJoin).toHaveBeenCalledWith(link, {
        service,
        discoveryUrl: "https://discovery.example",
        displayName: "Build Node",
        commands,
        allCommands,
      });
      expect(mocks.loadNodeHostConfig).not.toHaveBeenCalled();
      expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalled();
      expect(mocks.runNodeHost).not.toHaveBeenCalled();
      expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
      expect(mocks.runtime.error).not.toHaveBeenCalled();
    },
  );

  it.each(["--ephemeral", "--session-host"])("rejects node invitation %s", async (flag) => {
    await runConnect(["openclaw-node://join#synthetic-invitation", flag]);
    expectFailure("OpenClaw ID node invitations do not support --ephemeral or --session-host.");
  });

  it("rejects conflicting command selections before redeeming a node invitation", async () => {
    await expect(
      runConnect(["openclaw-node://join", "--commands", "fixture.read", "--all-commands"]),
    ).rejects.toThrow(/--all-commands.*--commands/);
    expect(mocks.runNodeJoin).not.toHaveBeenCalled();
  });

  it.each([
    [
      path.delimiter,
      "Cannot save OPENCLAW_INCLUDE_ROOTS without changing the approved directories.",
    ],
    ["\r", "Systemd unit values cannot contain CR or LF characters."],
    ["\n", "Systemd unit values cannot contain CR or LF characters."],
  ])(
    "keeps the invitation file when service include roots contain %j",
    async (separator, error) => {
      const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      const root = tempDirs.make("openclaw-connect-includes-");
      const targetFile = path.join(root, "target");
      const target = setupCode();
      await fs.writeFile(targetFile, target);
      const cwd = vi
        .spyOn(process, "cwd")
        .mockReturnValue(path.join(root, `working${separator}part`));
      try {
        await runConnect(["--target-file", targetFile, "--service"], {
          OPENCLAW_INCLUDE_ROOTS: "./shared",
        });
        expectFailure(error);
        expect(await fs.readFile(targetFile, "utf8")).toBe(target);
        expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalled();
        expect(mocks.mutateConfigFileWithRetry).not.toHaveBeenCalled();
        expect(mocks.runNodeJoin).not.toHaveBeenCalled();
        expect(mocks.runNodeHost).not.toHaveBeenCalled();
        expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
      } finally {
        cwd.mockRestore();
        platform.mockRestore();
      }
    },
  );

  it("reports node enrollment errors without falling back to bootstrap pairing", async () => {
    mocks.runNodeJoin.mockRejectedValueOnce(new Error("Node invitation expired."));
    await runConnect(["openclaw-node://join#synthetic-invitation"]);
    expect(failureOutput()).toContain("Reason: Node invitation expired.");
    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.runNodeHost).not.toHaveBeenCalled();
    expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalled();
  });

  it("rejects Discovery routing on legacy setup targets", async () => {
    await runConnect([setupCode(), "--discovery-url", "https://discovery.example"]);
    expectFailure("--discovery-url requires an openclaw-node invitation link.");
  });

  it.each(["text/html", "application/json-seq"])(
    "rejects join media type %s",
    async (contentType) => {
      const release = joinResponse(contentType);
      await runConnect([`https://gateway.example/j/${"a".repeat(22)}`]);
      expectFailure("Gateway join code was not found or has expired.");
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it("maps an HTTPS join URL into the existing node foreground runtime", async () => {
    const target = `https://gateway.example/openclaw-gw/j/${"a".repeat(22)}`;
    const release = joinResponse("Application/JSON; charset=utf-8", target);

    await runConnect([target, "--display-name", "Build Node"]);

    expect(mocks.runNodeHost).toHaveBeenCalledWith({
      gatewayHost: "192.168.1.20",
      targetConsumed: true,
      gatewayPort: 8443,
      gatewayTls: true,
      gatewayTlsFingerprint: "ab".repeat(32),
      gatewayContextPath: "/openclaw-gw",
      gatewayCandidates: [
        {
          host: "192.168.1.20",
          port: 8443,
          contextPath: "/openclaw-gw",
          tls: true,
          tlsFingerprint: "ab".repeat(32),
        },
        { host: "gateway.tailnet.example", port: 443, contextPath: "/tailnet-gw", tls: true },
      ],
      gatewayBootstrapToken: "bootstrap-token",
      preferGatewayBootstrapToken: true,
      displayName: "Build Node",
    });
    expect(release).toHaveBeenCalledOnce();
    expect(mocks.runtime.error).not.toHaveBeenCalled();
    expect(mocks.fetchWithSsrFGuard.mock.calls[0]?.[0]).not.toHaveProperty("init");
    expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
  });

  it.each(["before", "headers", "body", "release"])(
    "settles join lookup interrupted during %s without entering the node runtime",
    async (phase) => {
      const scope = new AsyncWorkScope();
      const release = vi.fn(async () => {
        if (phase === "release") {
          scope.beginClose();
        }
      });
      const bodyCanceled = vi.fn();
      if (phase === "before") {
        scope.beginClose();
      } else {
        mocks.fetchWithSsrFGuard.mockImplementationOnce(async ({ signal }: GuardedFetchOptions) => {
          if (phase === "headers") {
            scope.beginClose();
            signal?.throwIfAborted();
          }
          const response =
            phase === "body"
              ? new Response(
                  new ReadableStream(
                    {
                      pull() {
                        scope.beginClose();
                      },
                      cancel: bodyCanceled,
                    },
                    { highWaterMark: 0 },
                  ),
                  { headers: { "content-type": "application/json" } },
                )
              : new Response(JSON.stringify(payload), {
                  headers: { "content-type": "application/json" },
                });
          return { response, release };
        });
      }

      const flags = phase === "release" ? ["--service", "--session-host"] : [];
      await scope.run(() => runConnect([`https://gateway.example/j/${"a".repeat(22)}`, ...flags]));

      expect(mocks.fetchWithSsrFGuard).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
      expect(release).toHaveBeenCalledTimes(phase === "before" || phase === "headers" ? 0 : 1);
      if (phase === "body") {
        expect(bodyCanceled).toHaveBeenCalledOnce();
      }
      expect(mocks.runtime.error).not.toHaveBeenCalled();
      expect(mocks.runtime.exit).not.toHaveBeenCalled();
      expect(mocks.runNodeHost).not.toHaveBeenCalled();
      expect(mocks.mutateConfigFileWithRetry).not.toHaveBeenCalled();
      expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      name: "session-host service under a named profile",
      platform: "linux",
      args: ["--service", "--session-host", "--display-name", "Build --profile test"],
      profile: "work",
      reconnect:
        "openclaw --profile work config set nodeHost.workerRuns.enabled true, then openclaw --profile work node install --force --display-name 'Build --profile test'",
      pair: "openclaw --profile work connect <join-url> --service --session-host --display-name 'Build --profile test'",
    },
    {
      name: "Windows session host",
      platform: "win32",
      args: ["--session-host", "--display-name", "O'Brien"],
      profile: undefined,
      reconnect: "openclaw node run --session-host --display-name 'O''Brien'",
      pair: "openclaw connect <join-url> --session-host --display-name 'O''Brien'",
    },
  ] as const)(
    "points a paired $name without a target at its saved pairing",
    async ({ platform, args, profile, reconnect, pair }) => {
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { configurable: true, value: platform });
      vi.stubEnv("OPENCLAW_PROFILE", profile);
      mocks.loadResumableNodeHostGateway.mockResolvedValueOnce({
        host: "gateway.example",
        port: 443,
        tls: true,
      });

      try {
        await runConnect([...args]);
      } finally {
        if (platformDescriptor) {
          Object.defineProperty(process, "platform", platformDescriptor);
        }
      }

      expectFailure(
        [
          "Connect target is required. Join URLs and setup codes are single-use.",
          `If this machine is still paired with wss://gateway.example:443, reconnect with the saved pairing: ${reconnect}`,
          `Otherwise, mint a join URL on the Gateway host with ${profile ? `openclaw --profile ${profile}` : "openclaw"} devices join-code, then run: ${pair}`,
        ].join("\n"),
      );
    },
  );

  it("only offers a new join URL when no pairing can resume", async () => {
    await runConnect(["--session-host"]);

    expect(mocks.loadResumableNodeHostGateway).toHaveBeenCalledOnce();
    expectFailure(
      "Connect target is required. To pair this machine, mint a join URL on the Gateway host with openclaw devices join-code, then run: openclaw connect <join-url> --session-host",
    );
  });

  it.skipIf(process.platform === "win32").each(["setup-code "])(
    "consumes only the literal target file %j",
    async (fileName) => {
      const root = tempDirs.make("openclaw-connect-literal-target-");
      const targetFile = path.join(root, fileName);
      const neighbor = path.join(root, "setup-code");
      await fs.writeFile(targetFile, setupCode(), { mode: 0o600 });
      await fs.writeFile(neighbor, "unrelated target", { mode: 0o600 });

      await runConnect(["--target-file", targetFile, "--ephemeral"]);

      expect(mocks.runNodeHost).toHaveBeenCalledWith(
        expect.objectContaining({ gatewayPort: 8443, forceWorkerRuns: true, targetConsumed: true }),
      );
      await expect(fs.stat(targetFile)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(neighbor, "utf8")).resolves.toBe("unrelated target");
    },
  );

  it.each([
    ["empty", Buffer.alloc(0), "Connect target file is empty."],
    ["truncated UTF-8", Buffer.from([0xe2, 0x82]), "Connect target file must be valid UTF-8."],
    ["oversized", Buffer.alloc(64 * 1024 + 1, 0x61), "max 65536 bytes"],
  ] as const)("rejects a %s target file without removing it", async (_name, contents, message) => {
    const root = tempDirs.make("openclaw-connect-target-invalid-");
    const targetFile = path.join(root, "setup-code");
    await fs.writeFile(targetFile, contents, { mode: 0o600 });

    await runConnect(["--target-file", targetFile, "--ephemeral"]);

    expectFailure(expect.stringContaining(message));
    await expect(fs.readFile(targetFile)).resolves.toEqual(contents);
  });

  it("rejects an explicit empty --target-file during option parsing before target resolution", async () => {
    await expect(runConnect(["--target-file="])).rejects.toThrow(
      "--target-file must not be empty.",
    );
    expect(mocks.runNodeHost).not.toHaveBeenCalled();
    expect(mocks.runNodeJoin).not.toHaveBeenCalled();
    expect(mocks.loadResumableNodeHostGateway).not.toHaveBeenCalled();
  });

  it("reads and removes a relative whitespace-only --target-file without trimming its name", async () => {
    const root = tempDirs.make("openclaw-connect-space-only-file-");
    const realFile = path.join(root, "actual-setup-code");
    await fs.writeFile(realFile, setupCode(), { mode: 0o600 });
    const realpathSpy = vi
      .spyOn(fs, "realpath")
      .mockImplementation(async (file) => (file === "   " ? realFile : String(file)));
    const rmSpy = vi.spyOn(fs, "rm").mockResolvedValue(undefined);
    try {
      await runConnect(["--target-file", "   ", "--ephemeral"]);
      expect(realpathSpy).toHaveBeenCalledWith("   ");
      expect(rmSpy).toHaveBeenCalledWith("   ", { force: true });
      expect(mocks.runtime.error).not.toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
      realpathSpy.mockRestore();
    }
  });

  it.each(["--service", "--session-host"])("rejects --ephemeral with %s", async (flag) => {
    await runConnect([setupCode(), "--ephemeral", flag]);
    expectFailure(`--ephemeral cannot be combined with ${flag}.`);
  });

  it.each([undefined, "/srv/shared", "~/different root"])(
    "forwards service command restrictions and pre-.env include roots %s",
    async (shellIncludeRoots) => {
      vi.stubEnv("OPENCLAW_INCLUDE_ROOTS", "/srv/shared");
      const shell =
        shellIncludeRoots === undefined ? {} : { OPENCLAW_INCLUDE_ROOTS: shellIncludeRoots };
      await runConnect(
        [
          setupCode(),
          "--service",
          "--commands",
          "fixture.read,fixture.list",
          "--commands",
          "fixture.read",
        ],
        shell,
      );
      const commands = ["fixture.list", "fixture.read"];
      expect(mocks.runNodeHost).toHaveBeenCalledWith(expect.objectContaining({ commands }));
      expect(mocks.runNodeHost.mock.calls[0]?.[0]).not.toHaveProperty("forceWorkerRuns");
      expect(mocks.mutateConfigFileWithRetry).not.toHaveBeenCalled();
      expect(mocks.runNodeDaemonInstall).toHaveBeenCalledWith(
        expect.objectContaining({ commands, force: true, shellIncludeRoots }),
      );
      const link = "openclaw-node://join#synthetic-invitation";
      await runConnect([link, "--service"], shell);
      expect(mocks.runNodeJoin).toHaveBeenCalledWith(
        link,
        expect.objectContaining({ service: true, shellIncludeRoots }),
      );
      expect(mocks.runNodeDaemonInstall).toHaveBeenCalledOnce();
    },
  );

  it("rejects --all-commands with --commands before consuming the join target", async () => {
    await expect(
      runConnect([setupCode(), "--all-commands", "--commands", "fixture.read"]),
    ).rejects.toThrow(/--all-commands.*--commands/);
    expect(mocks.loadNodeHostConfig).not.toHaveBeenCalled();
    expect(mocks.runNodeHost).not.toHaveBeenCalled();
    expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
  });

  it("keeps the missing-target guidance when connect --service has no target", async () => {
    mocks.findNodeServiceConfigMismatch.mockResolvedValue(
      "The node service reads its config from /srv/node/openclaw.json",
    );
    try {
      await expect(runConnect(["--service"])).resolves.toBeUndefined();
      expect(failureOutput()).toContain("Connect target is required.");
      expect(failureOutput()).not.toContain("/srv/node/openclaw.json");
      expect(mocks.findNodeServiceConfigMismatch).not.toHaveBeenCalled();
    } finally {
      mocks.findNodeServiceConfigMismatch.mockResolvedValue(undefined);
    }
  });

  it("stops before pairing when the node service reads another config file", async () => {
    mocks.findNodeServiceConfigMismatch.mockResolvedValueOnce(
      "The node service reads its config from /srv/node/openclaw.json",
    );
    await runConnect([setupCode(), "--service", "--session-host"]);
    expect(failureOutput()).toContain("/srv/node/openclaw.json");
    expect(mocks.runNodeHost).not.toHaveBeenCalled();
    expect(mocks.mutateConfigFileWithRetry).not.toHaveBeenCalled();
    expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
  });

  it.each([
    ["saves command access only", undefined, false],
    ["keeps hosting that was already enabled", true, true],
  ])("%s when a service is installed without --session-host", async (_, enabled, saved) => {
    await runConnect([setupCode(), "--service"]);

    const mutation = mocks.mutateConfigFileWithRetry.mock.calls[0]?.[0] as {
      mutate: (draft: OpenClawConfig) => void;
    };
    const draft: OpenClawConfig = { nodeHost: { workerRuns: { enabled, capacity: 2 } } };
    mutation.mutate(draft);
    expect(draft).toEqual({ nodeHost: { workerRuns: { enabled: saved, capacity: 2 } } });
    expect(mocks.runNodeDaemonInstall).toHaveBeenCalledOnce();
  });

  it("authenticates before persisting hosting consent and installing the service", async () => {
    await runConnect([setupCode(), "--service", "--session-host", "--display-name", "Runner Node"]);

    expectBootstrap();
    expect(mocks.mutateConfigFileWithRetry).toHaveBeenCalledWith({
      writeOptions: {
        auditOrigin: "cli",
        explicitSetPaths: [["nodeHost", "workerRuns", "enabled"]],
      },
      mutate: expect.any(Function),
    });
    const mutation = mocks.mutateConfigFileWithRetry.mock.calls[0]?.[0] as {
      mutate: (draft: OpenClawConfig) => void;
    };
    const draft: OpenClawConfig = {
      gateway: { port: 28443 },
      nodeHost: { skills: { enabled: false }, workerRuns: { enabled: false } },
    };
    mutation.mutate(draft);
    expect(draft).toEqual({
      gateway: { port: 28443 },
      nodeHost: { skills: { enabled: false }, workerRuns: { enabled: true } },
    });
    expect(mocks.runNodeDaemonInstall).toHaveBeenCalledWith({
      displayName: "Runner Node",
      force: true,
    });
    expect(mocks.runNodeHost.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.mutateConfigFileWithRetry.mock.invocationCallOrder[0]!,
    );
    expect(mocks.mutateConfigFileWithRetry.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.runNodeDaemonInstall.mock.invocationCallOrder[0]!,
    );
  });

  it.each([
    { stage: "bootstrap connection", error: "bootstrap failed", mutationCalls: 0 },
    { stage: "durable consent write", error: "config write failed", mutationCalls: 1 },
  ])("does not install the service when the $stage fails", async ({ error, mutationCalls }) => {
    if (mutationCalls === 0) {
      mocks.runNodeHost.mockRejectedValueOnce(new Error(error));
    } else {
      mocks.mutateConfigFileWithRetry.mockRejectedValueOnce(new Error(error));
    }

    await runConnect([setupCode(), "--service", "--session-host"]);

    expectBootstrap();
    expect(mocks.mutateConfigFileWithRetry).toHaveBeenCalledTimes(mutationCalls);
    expect(failureOutput()).toContain(error);
    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
  });

  it("does not install the service when the first connection ends without pairing", async () => {
    mocks.runNodeHost.mockResolvedValueOnce(undefined);

    await runConnect([setupCode(), "--service", "--session-host"]);

    expectBootstrap();
    expect(failureOutput()).toContain(
      "Node did not complete its first connection; service was not installed.",
    );
    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.mutateConfigFileWithRetry).not.toHaveBeenCalled();
    expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "plain", args: [], env: undefined, debug: false },
    { mode: "--debug", args: ["--debug"], env: undefined, debug: true },
    { mode: "OPENCLAW_DEBUG", args: [], env: "1", debug: true },
  ])("reports startup failures in $mode mode", async ({ args, env, debug }) => {
    vi.stubEnv("OPENCLAW_DEBUG", env);
    mocks.runNodeHost.mockRejectedValueOnce(
      new Error("bootstrap failed", { cause: new Error("socket hang up") }),
    );
    await runConnect([setupCode(), "--service", "--session-host", ...args]);

    const output = failureOutput();
    expect(output).toContain("Reason: bootstrap failed");
    expect(output.includes("socket hang up")).toBe(debug);
    expect(output.includes("Stack:")).toBe(debug);
    expect(mocks.runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.runNodeDaemonInstall).not.toHaveBeenCalled();
  });

  it("refuses plain HTTP join URLs for non-loopback gateways", async () => {
    await runConnect([`http://gateway.example/j/${"a".repeat(22)}`]);

    expectFailure("Plain HTTP join URLs are allowed only for loopback gateways.");
    expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalled();
  });

  it("sends Cloudflare Access credentials on the pinned HTTPS join request", async () => {
    const clientId = ["cf", "client", "id"].join("-");
    const clientSecret = ["cf", "client", "secret"].join("-");
    savedAccessGateway("gateway.example", 443, true, clientId, clientSecret);
    const target = `https://gateway.example/j/${"a".repeat(22)}`;
    joinResponse("application/json", target);

    await runConnect([target]);

    expect(mocks.fetchWithSsrFGuard).toHaveBeenCalledWith(
      expect.objectContaining({
        maxRedirects: 0,
        init: {
          headers: {
            "CF-Access-Client-Id": clientId,
            "CF-Access-Client-Secret": clientSecret,
          },
        },
      }),
    );
  });

  it("rejects Cloudflare Access credentials before a plaintext join request", async () => {
    const clientSecret = ["cf", "plaintext", "secret"].join("-");
    savedAccessGateway("127.0.0.1", 80, false, "cf-plaintext-id", clientSecret);

    await runConnect([`http://127.0.0.1/j/${"a".repeat(22)}`]);

    expectFailure("Cloudflare Access credentials require an HTTPS join URL.");
    expect(failureOutput()).not.toContain(clientSecret);
    expect(mocks.fetchWithSsrFGuard).not.toHaveBeenCalled();
  });
});
