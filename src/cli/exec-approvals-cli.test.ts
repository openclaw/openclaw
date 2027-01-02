import "./exec-approvals-cli.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { Command } from "commander";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { callGatewayCli } from "../gateway/call.js";
import { sendMinimalGatewayResponse } from "../gateway/minimal-gateway.test-helpers.js";
import { SESSION_EXEC_OVERRIDES_NOTE } from "../infra/exec-approvals-effective.js";
import { makeExecutable, makePathEnv } from "../infra/exec-approvals-test-helpers.js";
import * as execApprovals from "../infra/exec-approvals.js";
import {
  matchAllowlist,
  resolveCommandResolutionFromArgv,
} from "../infra/exec-command-resolution.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { freezeTrustedJsonSnapshot } from "../shared/immutable-data.js";
import { registerExecApprovalsCli } from "./exec-approvals-cli.js";
import { ExpectedCliError } from "./expected-cli-error.js";
import { formatCliJsonFailure } from "./failure-output.js";
import { closeActiveGatewayServers, startGateway } from "./gateway-backed-exit.test-helpers.js";
import { resolveCliNode } from "./nodes-cli/rpc.js";

const {
  callGatewayFromCli,
  defaultRuntime,
  localSnapshot,
  loggedOutput,
  readBestEffortConfig,
  resetExecApprovalsCliMocks,
  runApprovalsCommand,
  runtimeErrors,
  runtimeLogs,
  setLocalSocket,
} = await import("./exec-approvals-cli.test-support.js");

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(closeActiveGatewayServers);

function createMcpToolGrant(tool = "publish_page") {
  return { server: "project-docs", tool, source: "allow-always" as const, addedAt: Date.now() };
}

const requireRecord = createRequireRecord("record", "expected-label-capitalized");

function expectGatewayCall(index: number, method: string, params: unknown) {
  const expected = [method, expect.objectContaining({ timeout: "10000" }), params];
  expect(callGatewayFromCli.mock.calls[index]?.slice(0, 3)).toEqual(expected);
}

function writtenJson(): Record<string, unknown> {
  return requireRecord(defaultRuntime.writeJson.mock.calls[0]?.[0], "written json");
}

function effectivePolicy(output: Record<string, unknown> = writtenJson()) {
  return requireRecord(output.effectivePolicy, "effective policy");
}

const nativePolicy = { defaultAction: "deny", rules: [{ pattern: "hostname", action: "allow" }] };
const nativeSnapshot = { enabled: true, hash: "sha256:current", defaultAction: "deny", rules: [] };
const nativeFileArgs = (filePath: string) => [
  "approvals",
  "set",
  "--node",
  "windows",
  "--file",
  filePath,
];
function policyFile(contents: unknown) {
  const filePath = path.join(tempDirs.make("openclaw-approvals-"), "policy.json");
  fs.writeFileSync(filePath, JSON.stringify(contents));
  return filePath;
}

describe("exec approvals CLI", () => {
  const runNativeApprovalsFileCommand = async (filePath: string) => {
    callGatewayFromCli.mockResolvedValue(nativeSnapshot);
    await runApprovalsCommand([...nativeFileArgs(filePath), "--json"]);
  };

  beforeEach(resetExecApprovalsCliMocks);

  it("describes the bare allowlist add example as applying to all agents", async () => {
    const output: string[] = [];
    const program = new Command().exitOverride().configureOutput({
      writeOut: (text) => output.push(text),
    });
    registerExecApprovalsCli(program);

    await expect(
      program.parseAsync(["approvals", "allowlist", "--help"], { from: "user" }),
    ).rejects.toMatchObject({ code: "commander.helpDisplayed" });

    expect(output.join("")).toContain("Allowlist a local binary pattern for all agents.");
    expect(output.join("")).not.toContain("for the main agent");
  });

  it.each(["", "help"])("prints help for approvals grants %s", async (subcommand) => {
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
    registerExecApprovalsCli(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand ? ["approvals", "grants", subcommand] : ["approvals", "grants"],
        { from: "user" },
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw approvals grants [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stderr).toEqual([]);
      expect(callGatewayFromCli).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it.each(["", "help"])("prints help for approvals allowlist %s", async (subcommand) => {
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
    registerExecApprovalsCli(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand ? ["approvals", "allowlist", subcommand] : ["approvals", "allowlist"],
        { from: "user" },
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw approvals allowlist [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stderr).toEqual([]);
      expect(callGatewayFromCli).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    ["gateway", ["--gateway"]],
    ["node", ["--node", "macbook"]],
  ] as const)("annotates %s policy reads once", async (_target, args) => {
    await runApprovalsCommand(["approvals", "get", ...args]);
    expect(callGatewayFromCli.mock.calls[0]?.[1]).toMatchObject({ timeout: "60000" });
    const notes = runtimeLogs.filter((line) => line.includes(SESSION_EXEC_OVERRIDES_NOTE));
    expect(notes).toHaveLength(1);
    expect(runtimeErrors).toHaveLength(0);
  });

  it.each([
    ["get", ["approvals", "get"]],
    ["allowlist add", ["approvals", "allowlist", "add", "/usr/bin/uname"]],
  ] as const)(
    "%s rejects --gateway combined with --node instead of silently routing to the gateway",
    async (_label, baseArgs) => {
      await expect(
        runApprovalsCommand([...baseArgs, "--gateway", "--node", "macbook"]),
      ).rejects.toThrow("__exit__:1");
      expect(runtimeErrors.join("\n")).toContain("Pass only one of --gateway or --node.");
      expect(callGatewayFromCli).not.toHaveBeenCalled();
    },
  );

  it.each(["", "   "])("rejects --node=%j before replacing approvals", async (node) => {
    const file = policyFile({ version: 1, agents: {} });
    const update = vi.mocked(execApprovals.updateExecApprovals).mockClear();
    await expect(
      runApprovalsCommand(["approvals", "set", "--node", node, "--file", file]),
    ).rejects.toThrow("__exit__:1");
    expect(update).not.toHaveBeenCalled();
    expect(callGatewayFromCli).not.toHaveBeenCalled();
    expect(runtimeErrors).toEqual(["--node must not be blank"]);
  });

  it("renders an unstored fresh-install policy as defaults instead of absent", async () => {
    localSnapshot.exists = false;

    await runApprovalsCommand(["approvals", "get"]);

    const output = loggedOutput();
    expect(output).toContain("State");
    expect(output).toContain("defaults (no stored overrides)");
    expect(output).not.toContain("Exists");
  });

  it.each([
    [false, "off"],
    [true, "on"],
  ] as const)(
    "shows an explicit allowAlways=%s default in human output",
    async (allowAlways, label) => {
      localSnapshot.file = { version: 1, defaults: { allowAlways } };

      await runApprovalsCommand(["approvals", "get"]);

      expect(loggedOutput()).toContain(`allowAlways=${label}`);
    },
  );

  it.each([
    { pattern: "busybox", status: "", loginStartup: undefined },
    {
      pattern: "/usr/bin/toybox",
      status: "login configured",
      loginStartup: { binding: "a".repeat(64) },
    },
    {
      pattern: "busybox",
      status: "login expired",
      loginStartup: { binding: "b".repeat(64), expiresAt: 1 },
    },
  ])(
    "warns about broad $pattern grants in human output only ($status)",
    async ({ pattern, status, loginStartup }) => {
      localSnapshot.file = {
        version: 1,
        agents: { "*": { allowlist: [{ pattern, loginStartup }] } },
      };
      await runApprovalsCommand(["approvals", "get"]);
      expect(loggedOutput()).toContain("any args");
      if (loginStartup) {
        expect(loggedOutput()).toContain(status);
      }
      expect(loggedOutput()).toContain("shell applets");
      expect(loggedOutput()).toContain("argPattern");
      await runApprovalsCommand(["approvals", "get", "--json"]);
      expect(writtenJson().file).toMatchObject(localSnapshot.file);
      expect(runtimeErrors).toHaveLength(0);
    },
  );

  it("does not warn for scoped, inactive or unrelated grants", async () => {
    localSnapshot.file = {
      version: 1,
      agents: {
        "*": {
          allowlist: [
            { pattern: "busybox", argPattern: "^date$", loginStartup: { binding: "a".repeat(64) } },
            { pattern: "toybox", source: "allow-always" },
            { pattern: "mybusybox" },
          ],
        },
      },
    };
    await runApprovalsCommand(["approvals", "get"]);
    expect(loggedOutput()).not.toContain("shell applets");
  });

  it.each([
    ["local", [], process.platform === "win32" ? "argv+cwd" : "renew"],
    ["macOS node", ["--node", "macbook"], "renew"],
    ["Windows node", ["--node", "windows"], "argv+cwd"],
    ["unknown Gateway OS", ["--gateway"], "renew on POSIX"],
  ] as const)(
    "shows which saved approvals need renewal on the %s target",
    async (_name, args, scope) => {
      const argPattern = "sha256:cwd-argv:v1:" + "a".repeat(64);
      localSnapshot.file = {
        version: 1,
        agents: {
          main: {
            allowlist: [
              { pattern: "/saved", source: "allow-always", argPattern },
              { pattern: "/manual", argPattern },
              {
                pattern: "/current",
                source: "allow-always",
                argPattern: argPattern.replace(":v1:", ":v2:"),
              },
            ],
          },
        },
      };
      if (args.length) {
        callGatewayFromCli.mockResolvedValueOnce(localSnapshot);
      }
      await runApprovalsCommand(["approvals", "get", ...args]);
      const rows = loggedOutput().split("\n");
      expect(rows.find((line) => line.includes("/saved"))).toContain(scope);
      for (const pattern of ["/manual", "/current"]) {
        expect(rows.find((line) => line.includes(pattern))).toContain("argv+cwd");
      }
    },
  );

  it("sanitizes stored allowlist patterns in human output without changing JSON", async () => {
    const pattern = "/tmp/safe\u001b[31mred\u001b[0m\u001b]0;pwned\u0007\nnext\trow\rback\bspace🦞";
    setLocalSocket("/tmp/local-exec-approvals.sock", "fixture-token");
    localSnapshot.file = {
      version: 1,
      agents: { "*": { allowlist: [{ pattern }] } },
    };

    await runApprovalsCommand(["approvals", "get"]);

    const output = loggedOutput();
    const hasUnsafeControl = Array.from(output).some((char) => {
      const codePoint = char.codePointAt(0) ?? -1;
      return (
        codePoint === 0x07 ||
        codePoint === 0x08 ||
        codePoint === 0x1b ||
        (codePoint >= 0x7f && codePoint <= 0x9f)
      );
    });
    expect(hasUnsafeControl).toBe(false);
    expect(output).toContain("safered\\nnext\\trow\\rbackspace🦞");

    defaultRuntime.writeJson.mockClear();
    await runApprovalsCommand(["approvals", "get", "--json"]);

    const file = requireRecord(writtenJson().file, "JSON approvals file");
    expect(file.socket).toEqual({ path: "/tmp/local-exec-approvals.sock" });
    expect(JSON.stringify(writtenJson())).not.toContain('"token"');
    expect(file.agents).toMatchObject({ "*": { allowlist: [{ pattern }] } });
  });

  it("redacts the socket token from local write JSON while preserving its path", async () => {
    setLocalSocket("/tmp/local-exec-approvals.sock", "fixture-token");
    localSnapshot.file = freezeTrustedJsonSnapshot({
      version: 1,
      agents: {},
    });

    await runApprovalsCommand(["approvals", "allowlist", "add", "/usr/bin/uname", "--json"]);

    const output = writtenJson();
    const file = requireRecord(output.file, "JSON approvals file");
    expect(file.socket).toEqual({ path: "/tmp/local-exec-approvals.sock" });
    expect(output.raw).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain('"token"');
    expect(localSnapshot.file.socket).toBeUndefined();
    expect(localSnapshot.raw).not.toContain("fixture-token");
    expect(defaultRuntime.writeJson).toHaveBeenCalledTimes(1);
    expect(loggedOutput()).not.toContain("Writing approvals for this state root.");
  });

  it("does not infer permissive policy for legacy node snapshots", async () => {
    callGatewayFromCli.mockImplementation(
      async (method: string, _opts: unknown, params?: unknown) => {
        if (method === "config.get") {
          return { config: { tools: { exec: { security: "full", ask: "off" } } } };
        }
        if (method === "exec.approvals.node.get") {
          return {
            path: "/tmp/node-exec-approvals.json",
            exists: true,
            hash: "hash-node-1",
            file: {
              version: 1,
              defaults: {
                security: "full",
                ask: "off",
                askFallback: "full",
                autoAllowSkills: true,
              },
              agents: {},
            },
          };
        }
        return { method, params };
      },
    );

    await runApprovalsCommand(["approvals", "get", "--node", "macbook", "--json"]);

    expect(effectivePolicy()).toEqual({
      scopes: [],
      note: "This node does not expose a complete resolved host policy, so Effective Policy is unavailable.",
    });
  });

  it("shows host-native node approvals without approvals-file policy math", async () => {
    callGatewayFromCli.mockImplementation(async (method: string) => {
      if (method === "config.get") {
        return { config: { tools: { exec: { security: "full", ask: "off" } } } };
      }
      if (method === "exec.approvals.node.get") {
        return { ...nativeSnapshot, ...nativePolicy, baseHash: "sha256:current" };
      }
      return {} as never;
    });

    await runApprovalsCommand(["approvals", "get", "--node", "windows", "--json"]);

    expect(writtenJson().defaultAction).toBe("deny");
    expect(effectivePolicy()).toEqual({
      note: "This node enforces a host-native exec policy; OpenClaw approvals-file policy math does not apply.",
      scopes: [],
    });
    expect(callGatewayFromCli.mock.calls.map((call) => call[0])).toEqual([
      "exec.approvals.node.get",
    ]);
    expect(runtimeErrors).toHaveLength(0);
  });

  it.each([2, 3])("keeps native result after RPC %i", async (interruptAt) => {
    const work = new AsyncWorkScope();
    const update = { nodeId: "node-1", native: nativePolicy, baseHash: nativeSnapshot.hash };
    const saved = { ...nativeSnapshot, ...nativePolicy, hash: "sha256:saved" };
    let requests = 0;
    const gateway = await startGateway(
      (ws, frame) => {
        const writing = frame.method === "exec.approvals.node.set";
        if (++requests === interruptAt) {
          work.beginClose();
        }
        const payload = writing ? { ok: true } : requests === 1 ? nativeSnapshot : saved;
        sendMinimalGatewayResponse(ws, frame.id, payload);
      },
      () => ({}),
    );
    const connection = { url: gateway.url, token: "test", config: {}, deviceIdentity: null };
    callGatewayFromCli.mockImplementation((method, _opts, params) =>
      callGatewayCli({ ...connection, method, params }),
    );
    const args = [...nativeFileArgs(policyFile(update.native)), "--json"];
    await work.run(() => runApprovalsCommand(args));
    expectGatewayCall(0, "exec.approvals.node.get", { nodeId: "node-1" });
    expectGatewayCall(1, "exec.approvals.node.set", update);
    expect(callGatewayFromCli.mock.calls[2]?.[0]).toBe("exec.approvals.node.get");
    expect(writtenJson()).toEqual(saved);
    expect(runtimeErrors).toHaveLength(0);
  });

  it.each([
    [{ ...nativeSnapshot, ...nativePolicy }, "hostname"],
    [{ enabled: false, message: "Configured on the host only" }, "Configured on the host only"],
  ])(
    "renders host-native policy for people without file-policy inference",
    async (snapshot, detail) => {
      callGatewayFromCli.mockResolvedValue(snapshot);

      await runApprovalsCommand(["approvals", "get", "--node", "windows"]);

      const output = loggedOutput();
      expect(output).toContain("host-native");
      expect(output).toContain(detail);
      expect(output).toContain("OpenClaw approvals-file policy math does not apply.");
      expect(callGatewayFromCli.mock.calls.map(([method]) => method)).toEqual([
        "exec.approvals.node.get",
      ]);
      expect(runtimeErrors).toHaveLength(0);
    },
  );

  it("rejects unknown host-native policy fields instead of dropping them", async () => {
    const policyPath = policyFile({ rules: [{ ...nativePolicy.rules[0], shell: "powershell" }] });
    callGatewayFromCli.mockResolvedValue(nativeSnapshot);

    await expect(runApprovalsCommand(nativeFileArgs(policyPath))).rejects.toThrow("__exit__:1");

    expect(callGatewayFromCli).toHaveBeenCalledTimes(1);
    expect(runtimeErrors[0]).toContain("Unknown host-native exec approval rule 1 field: shell");
  });

  it("rejects remote configuration when a host-native policy is disabled", async () => {
    callGatewayFromCli.mockResolvedValue({
      enabled: false,
      message: "No exec policy configured",
    } as never);

    await expect(runApprovalsCommand(nativeFileArgs("/does/not/exist.json"))).rejects.toThrow(
      "__exit__:1",
    );

    expect(callGatewayFromCli).toHaveBeenCalledTimes(1);
    expect(runtimeErrors[0]).toContain("disabled on this node and cannot be configured remotely");
  });

  it("rejects allowlist helpers for host-native nodes", async () => {
    callGatewayFromCli.mockImplementation(async (method: string) => {
      if (method === "exec.approvals.node.get") {
        return nativeSnapshot;
      }
      return {} as never;
    });

    await expect(
      runApprovalsCommand(["approvals", "allowlist", "add", "--node", "windows", "hostname"]),
    ).rejects.toThrow("__exit__:1");

    expect(callGatewayFromCli).toHaveBeenCalledTimes(1);
    expect(runtimeErrors[0]).toContain("do not support allowlist mutations");
  });

  it.each([
    {
      label: "keeps gateway approvals output when config.get fails",
      args: ["--gateway"],
      method: "exec.approvals.get",
      error: "gateway config unavailable",
      note: "Config unavailable.",
    },
    {
      label: "reports gateway config timeout explicitly",
      args: ["--gateway", "--timeout", "10000"],
      method: "exec.approvals.get",
      error: "gateway timeout after 10000ms\u001b[2K\u0007\nRPC config.get",
      note: "Config fetch timed out. Re-run with a higher --timeout to inspect Effective Policy.",
    },
    {
      label: "keeps node approvals output when gateway config is unavailable",
      args: ["--node", "macbook"],
      method: "exec.approvals.node.get",
      error: "gateway config unavailable",
      note: "Gateway config unavailable. Node output above shows host approvals state only, and final runtime policy still intersects with gateway tools.exec.",
    },
  ])("$label", async ({ args, method: snapshotMethod, error, note }) => {
    callGatewayFromCli.mockImplementation(
      async (method: string, _opts: unknown, params?: unknown) => {
        if (method === "config.get") {
          throw new Error(error);
        }
        if (method === snapshotMethod) {
          return localSnapshot;
        }
        return { method, params };
      },
    );

    await runApprovalsCommand(["approvals", "get", ...args, "--json"]);

    expect(defaultRuntime.writeJson).toHaveBeenCalledWith(writtenJson(), 0);
    expect(effectivePolicy()).toEqual({ note, scopes: [] });
    expect(runtimeErrors).toHaveLength(0);
  });

  it("adds an allowlist entry for a configured agent", async () => {
    readBestEffortConfig.mockResolvedValue({ agents: { entries: { main: {} } } });
    const updateExecApprovals = vi.mocked(execApprovals.updateExecApprovals);
    updateExecApprovals.mockClear();

    await runApprovalsCommand([
      "approvals",
      "allowlist",
      "add",
      "/usr/bin/uname",
      "--agent",
      "main",
    ]);

    expect(callGatewayFromCli.mock.calls.some((call) => call[0] === "exec.approvals.set")).toBe(
      false,
    );
    expect(updateExecApprovals).toHaveBeenCalledWith(
      expect.objectContaining({ baseHash: "hash-local" }),
      expect.anything(),
    );
    expect(localSnapshot.file.agents?.main?.allowlist).toEqual([
      { pattern: "/usr/bin/uname", id: expect.any(String) },
    ]);
    expect(readBestEffortConfig).toHaveBeenCalledTimes(1);
    expect(loggedOutput()).toContain("Writing approvals for this state root.");
    expect(loggedOutput()).toContain("never");
    expect(loggedOutput()).not.toContain("just now");
  });

  it.each(["python3 safe.py", "  python3\tsafe.py  "])(
    "warns about ambiguous allowlist pattern %j without blocking or polluting JSON",
    async (pattern) => {
      await runApprovalsCommand(["approvals", "allowlist", "add", pattern, "--json"]);

      expect(runtimeErrors).toHaveLength(1);
      expect(runtimeErrors[0]).toContain("Warning: Allowlist patterns match the executable only");
      expect(runtimeErrors[0]).toContain("argPattern");
      expect(runtimeErrors[0]).toContain("openclaw approvals set");
      const output = requireRecord(JSON.parse(loggedOutput()), "JSON output");
      const file = requireRecord(output.file, "JSON approvals file");
      expect(file.agents).toEqual({
        "*": { allowlist: [{ pattern: pattern.trim(), id: expect.any(String) }] },
      });
    },
  );

  it("preserves spaced bare executable grants for PATH lookup, not explicit paths", async () => {
    const binDir = tempDirs.make("openclaw-spaced-executable-");
    const executablePath = makeExecutable(binDir, "tool name");
    const executableName = path.basename(executablePath);

    await runApprovalsCommand(["approvals", "allowlist", "add", executableName]);

    const entries = localSnapshot.file.agents?.["*"]?.allowlist ?? [];
    expect(entries).toHaveLength(1);
    const argv = [executableName, "--version"];
    const resolution = await resolveCommandResolutionFromArgv(argv, binDir, makePathEnv(binDir));
    expect(resolution?.execution.resolvedPath).toBe(executablePath);
    expect(matchAllowlist(entries, resolution?.policy ?? null, argv)).toEqual(entries[0]);

    const explicitArgv = [executablePath, "--version"];
    const explicitResolution = await resolveCommandResolutionFromArgv(
      explicitArgv,
      binDir,
      makePathEnv(binDir),
    );
    expect(explicitResolution?.execution.resolvedPath).toBe(executablePath);
    expect(matchAllowlist(entries, explicitResolution?.policy ?? null, explicitArgv)).toBeNull();
  });

  it.each([
    "/Applications/My App/bin/x",
    "C:\\Program Files\\App\\x.exe",
    "~/My App/bin/x",
    "python3",
  ])("adds executable pattern %j without inventing usage metadata", async (pattern) => {
    await runApprovalsCommand(["approvals", "allowlist", "add", `  ${pattern}  `, "--json"]);

    expect(localSnapshot.file.agents?.["*"]?.allowlist).toEqual([
      { pattern, id: expect.any(String) },
    ]);
    const file = requireRecord(writtenJson().file, "JSON approvals file");
    expect(file.agents).toEqual({ "*": { allowlist: [{ pattern, id: expect.any(String) }] } });
    expect(runtimeErrors).toHaveLength(0);
  });

  it("rejects an unknown agent before allowlist add persistence", async () => {
    readBestEffortConfig.mockResolvedValue({ agents: { entries: { main: {} } } });
    const updateExecApprovals = vi.mocked(execApprovals.updateExecApprovals);
    updateExecApprovals.mockClear();

    await expect(
      runApprovalsCommand([
        "approvals",
        "allowlist",
        "add",
        "/usr/bin/uname",
        "--agent",
        "nope-agent",
      ]),
    ).rejects.toThrow("__exit__:1");

    expect(runtimeErrors).toStrictEqual([
      'Unknown agent id "nope-agent". Run openclaw agents list to see configured agents.',
    ]);
    expect(updateExecApprovals).not.toHaveBeenCalled();
    expect(localSnapshot.file.agents).toEqual({});
    expect(loggedOutput()).not.toContain("Writing approvals for this state root.");
  });

  it("rejects adding an allowlist entry for a configured default agent before announcing a write", async () => {
    readBestEffortConfig.mockResolvedValue({ agents: { entries: { default: {} } } });
    const updateExecApprovals = vi.mocked(execApprovals.updateExecApprovals).mockClear();

    await expect(
      runApprovalsCommand([
        "approvals",
        "allowlist",
        "add",
        "--agent",
        "default",
        "/usr/bin/uname",
      ]),
    ).rejects.toThrow("__exit__:1");

    expect(runtimeErrors.join("\n")).toContain("Use agents.main");
    expect(loggedOutput()).not.toContain("Writing approvals for this state root.");
    expect(updateExecApprovals).not.toHaveBeenCalled();
  });

  it("rejects a blank agent before allowlist remove persistence", async () => {
    const updateExecApprovals = vi.mocked(execApprovals.updateExecApprovals);
    updateExecApprovals.mockClear();

    await expect(
      runApprovalsCommand(["approvals", "allowlist", "remove", "/usr/bin/uname", "--agent", ""]),
    ).rejects.toThrow("__exit__:1");

    expect(runtimeErrors).toStrictEqual(["--agent must not be blank"]);
    expect(updateExecApprovals).not.toHaveBeenCalled();
    expect(localSnapshot.file.agents).toEqual({});

    runtimeErrors.length = 0;
    const failure = await runApprovalsCommand([
      "approvals",
      "allowlist",
      "remove",
      "/usr/bin/uname",
      "--agent",
      "",
      "--json",
    ]).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ExpectedCliError);
    expect((failure as ExpectedCliError).machineOutput).toBe("--agent must not be blank");
    expect((failure as ExpectedCliError).humanOutput).toBe("--agent must not be blank");
    expect((failure as ExpectedCliError).humanOutputWritten).toBe(true);
    expect(runtimeErrors).toStrictEqual(["--agent must not be blank"]);
    expect(updateExecApprovals).not.toHaveBeenCalled();

    const missingDir = tempDirs.make("openclaw-approvals-json-edge-");
    runtimeErrors.length = 0;
    const edgeFailure = await runApprovalsCommand([
      "approvals",
      "set",
      "--file",
      `${missingDir}/na me \nx.json`,
      "--json",
    ]).catch((error: unknown) => error);

    expect(edgeFailure).toBeInstanceOf(ExpectedCliError);
    expect((edgeFailure as ExpectedCliError).machineOutput.endsWith("/na me ")).toBe(true);
    expect(formatCliJsonFailure(edgeFailure).error.message.endsWith("/na me ")).toBe(true);
    expect(runtimeErrors).toStrictEqual([(edgeFailure as ExpectedCliError).machineOutput]);
    expect(updateExecApprovals).not.toHaveBeenCalled();

    runtimeErrors.length = 0;
    vi.stubEnv("OPENCLAW_DEBUG", "1");
    const debugFailure = await runApprovalsCommand([
      "approvals",
      "allowlist",
      "remove",
      "/usr/bin/uname",
      "--agent",
      "",
      "--json",
    ]).catch((error: unknown) => error);
    vi.unstubAllEnvs();

    expect(debugFailure).not.toBeInstanceOf(ExpectedCliError);
    expect((debugFailure as Error).message).toBe("--agent must not be blank");
    expect((debugFailure as Error).cause).toBeUndefined();
    expect(runtimeErrors).toStrictEqual([]);
    expect(updateExecApprovals).not.toHaveBeenCalled();
  });

  it("removes wildcard allowlist entry and prunes empty agent", async () => {
    localSnapshot.file = freezeTrustedJsonSnapshot({
      version: 1,
      agents: {
        "*": {
          allowlist: [{ pattern: "/usr/bin/uname", lastUsedAt: Date.now() }],
        },
        main: { allowlist: [{ id: "retained-main-entry", pattern: "/usr/bin/uname" }] },
      },
    });

    const updateExecApprovals = vi.mocked(execApprovals.updateExecApprovals);
    updateExecApprovals.mockClear();

    await runApprovalsCommand(["approvals", "allowlist", "remove", "/usr/bin/uname"]);

    expect(updateExecApprovals).toHaveBeenCalledWith(
      expect.objectContaining({ baseHash: "hash-local" }),
      expect.anything(),
    );
    expect([localSnapshot.file.version, localSnapshot.file.agents]).toEqual([
      1,
      { main: { allowlist: [{ id: "retained-main-entry", pattern: "/usr/bin/uname" }] } },
    ]);
    expect(loggedOutput()).toContain("Writing approvals for this state root.");
    expect(runtimeErrors).toHaveLength(0);
  });

  it.each([
    { selected: "*", args: [], matching: ["main"] },
    { selected: "*", args: [], matching: ["main", "worker"] },
    { selected: "main", args: ["--agent", "main"], matching: ["*"] },
  ])(
    "reports matches under $matching without changing a removal miss for $selected",
    async ({ selected, args, matching }) => {
      readBestEffortConfig.mockResolvedValue({ agents: { entries: { main: {} } } });
      localSnapshot.file = freezeTrustedJsonSnapshot({
        version: 1,
        agents: Object.fromEntries([
          [selected, { allowlist: [{ pattern: "/usr/bin/uname" }] }],
          ...matching.map((id) => [id, { allowlist: [{ pattern: " /usr/bin/uptime " }] }]),
        ]),
      });
      const before = structuredClone(localSnapshot);
      const updateExecApprovals = vi.mocked(execApprovals.updateExecApprovals);
      updateExecApprovals.mockClear();

      await runApprovalsCommand(["approvals", "allowlist", "remove", "/usr/bin/uptime", ...args]);

      expect(loggedOutput()).toContain(`Pattern not found for agent "${selected}".`);
      for (const id of matching) {
        expect(loggedOutput()).toContain(`Found under agent "${id}"; rerun with --agent '${id}'.`);
      }
      expect(localSnapshot).toEqual(before);
      expect(updateExecApprovals).not.toHaveBeenCalled();
      expect(callGatewayFromCli).not.toHaveBeenCalled();
      expect(runtimeErrors).toHaveLength(0);
    },
  );

  it.each([{ mcpTools: [createMcpToolGrant()] }, { allowAlways: false }])(
    "preserves agent policy %j when removing the last exec allowlist entry",
    async (policy) => {
      readBestEffortConfig.mockResolvedValue({ agents: { entries: { main: {} } } });
      localSnapshot.file = {
        version: 1,
        agents: { main: { allowlist: [{ pattern: "/usr/bin/uname" }], ...policy } },
      };

      await runApprovalsCommand([
        "approvals",
        "allowlist",
        "remove",
        "/usr/bin/uname",
        "--agent",
        "main",
      ]);

      expect(localSnapshot.file.agents).toEqual({ main: policy });
    },
  );

  it("rejects agents.default before saving local exec approvals", async () => {
    const filePath = policyFile({ version: 1, agents: { default: {} } });
    const updateExecApprovals = vi.mocked(execApprovals.updateExecApprovals).mockClear();

    await expect(runApprovalsCommand(["approvals", "set", "--file", filePath])).rejects.toThrow(
      "__exit__:1",
    );

    expect(runtimeErrors.join("\n")).toContain("Use agents.main");
    expect(loggedOutput()).not.toContain("Writing approvals for this state root.");
    expect(updateExecApprovals).not.toHaveBeenCalled();
  });

  it("names the missing file when approvals set cannot find it", async () => {
    const filePath = path.join(path.dirname(policyFile({ version: 1 })), "missing.json");
    const updateExecApprovals = vi.mocked(execApprovals.updateExecApprovals).mockClear();

    await expect(runApprovalsCommand(["approvals", "set", "--file", filePath])).rejects.toThrow(
      "__exit__:1",
    );

    expect(runtimeErrors.join("\n")).toContain(`Exec approvals file not found: ${filePath}`);
    expect(updateExecApprovals).not.toHaveBeenCalled();
  });

  it("revokes one MCP tool grant through approvals set while preserving the others", async () => {
    const retainedGrant = createMcpToolGrant("read_page");
    localSnapshot.file = {
      version: 1,
      agents: {
        main: { mcpTools: [retainedGrant, { ...retainedGrant, tool: "publish_page" }] },
      },
    };
    const filePath = policyFile({ version: 1, agents: { main: { mcpTools: [retainedGrant] } } });

    await runApprovalsCommand(["approvals", "set", "--file", filePath, "--json"]);

    expect(localSnapshot.file.agents).toEqual({ main: { mcpTools: [retainedGrant] } });
    expect(requireRecord(writtenJson().file, "JSON approvals file").agents).toEqual(
      localSnapshot.file.agents,
    );
  });

  it.each([0, 1])(
    "enforces the stdin byte cap with %i excess bytes before saving",
    async (excessBytes) => {
      const originalStdin = Object.getOwnPropertyDescriptor(process, "stdin");
      if (!originalStdin) {
        throw new Error("Expected process.stdin");
      }
      const input = '{defaults:{security:"deny"}}';
      const stream = Readable.from([
        input,
        Buffer.alloc(1024 * 1024 - Buffer.byteLength(input) + excessBytes, " "),
      ]);
      const updateExecApprovals = vi.mocked(execApprovals.updateExecApprovals).mockClear();
      Object.defineProperty(process, "stdin", { configurable: true, value: stream });
      try {
        const command = runApprovalsCommand(["approvals", "set", "--stdin", "--json"]);
        if (excessBytes) {
          await expect(command).rejects.toThrow("Exec approvals stdin exceeds 1048576 bytes.");
          expect(updateExecApprovals).not.toHaveBeenCalled();
          expect(localSnapshot.file).toEqual({ version: 1, agents: {} });
          expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
        } else {
          await command;
          expect(updateExecApprovals).toHaveBeenCalledTimes(1);
          expect(localSnapshot.file.defaults).toEqual({ security: "deny" });
          expect(requireRecord(writtenJson().file, "JSON approvals file").defaults).toEqual({
            security: "deny",
          });
        }
      } finally {
        Object.defineProperty(process, "stdin", originalStdin);
      }
    },
  );

  it("rejects a file that grows past the limit after opening", async () => {
    const dir = tempDirs.make("openclaw-approvals-file-growth-");
    const filePath = path.join(dir, "growing.json");
    fs.writeFileSync(filePath, Buffer.alloc(1024 * 1024, "x"));
    const open = fs.promises.open.bind(fs.promises);
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      fs.appendFileSync(filePath, "x");
      return handle;
    });

    try {
      await expect(runNativeApprovalsFileCommand(filePath)).rejects.toThrow(
        "File exceeds 1048576 bytes",
      );
    } finally {
      openSpy.mockRestore();
    }

    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(runtimeErrors).toEqual([expect.stringContaining("File exceeds 1048576 bytes")]);
    expect(callGatewayFromCli).toHaveBeenCalledTimes(1);
  });
});

describe("exec approvals login rule management", () => {
  beforeEach(resetExecApprovalsCliMocks);
  it("previews the live effects and saves or removes only the selected rule's consent", async () => {
    let platform = "linux";
    const node = vi
      .mocked(resolveCliNode)
      .mockImplementation(async () => ({ nodeId: "node-1", platform }));
    const entry = { id: "echo", pattern: "/usr/bin/echo", argPattern: "^[a-z]+$" };
    const snapshot = {
      exists: true,
      hash: "initial",
      path: "/state",
      file: { version: 1, agents: { main: { allowlist: [entry] } } },
    };
    const binding = "ab".repeat(32);
    let example = "/bin/echo ok";
    let scriptPath: string | undefined;
    let unique = true;
    const prompt = vi.spyOn(await import("./prompt.js"), "promptText");
    const writes: unknown[] = [];
    const choose = [
      "approvals",
      "allowlist",
      "login",
      entry.pattern,
      "--agent",
      "main",
      "--node",
      "linux",
    ];
    const review = [...choose, "--example", example, "--cwd", "/work"];
    const mock = async (method: string, _opts: unknown, params?: unknown) => {
      if (method === "config.get") {
        return { config: {} };
      }
      if (method === "exec.approvals.node.get") {
        return snapshot;
      }
      if (method === "node.invoke") {
        expect(params).toMatchObject({
          nodeId: "node-1",
          command: "system.run.prepare",
          params: { command: ["/bin/sh", "-lc", example], cwd: "/work", agentId: "main" },
        });
        return {
          payload: {
            plan: {
              agentId: "main",
              cwd: "/work",
              commandText: example,
              argv: ["/bin/sh", "-lc", example],
              loginOperation: "aa".repeat(32),
            },
            loginRule: { id: entry.id, binding, active: false, unique, scriptPath },
            execPolicy: { security: "allowlist", ask: "on-miss" },
          },
        };
      }
      if (method === "exec.approvals.node.set") {
        const { file } = requireRecord(params, "write");
        writes.push(params);
        return { ...snapshot, file };
      }
      throw new Error(method);
    };
    try {
      await callGatewayFromCli.withImplementation(mock, async () => {
        await expect(runApprovalsCommand([...choose, "--revoke"])).rejects.toThrow("__exit__:1");
        expect(runtimeErrors.join(" ")).toContain("No visible login permission");
        expect(writes).toHaveLength(0);
        await expect(
          runApprovalsCommand([...review, "--env", "REPORT_MODE=summary"]),
        ).rejects.toThrow("__exit__:1");
        expect(runtimeErrors.join(" ")).toContain("REPORT_MODE");
        expect(prompt).not.toHaveBeenCalled();
        await expect(runApprovalsCommand([...review, "--pty"])).rejects.toThrow("__exit__:1");
        expect(runtimeErrors.join(" ")).toContain("No eligible login permission");
        expect(prompt).not.toHaveBeenCalled();
        prompt.mockResolvedValueOnce("n");
        await runApprovalsCommand([...review, "--env", "LANG=C"]);
        expect(loggedOutput()).toContain("without a terminal");
        expect(loggedOutput()).toContain("LANG");
        expect(loggedOutput()).toContain("agent can edit");
        expect(loggedOutput()).toContain("--revoke");
        expect(writes).toHaveLength(0);
        prompt.mockResolvedValueOnce("yes");
        await runApprovalsCommand(review);
        const allowed = { ...entry, loginStartup: { binding } };
        expect(writes).toEqual([
          {
            nodeId: "node-1",
            baseHash: "initial",
            file: { version: 1, agents: { main: { allowlist: [allowed] } } },
          },
        ]);
        const other = { ...entry, id: "narrow", argPattern: "^two$" };
        snapshot.file.agents.main.allowlist = [allowed];
        platform = "macos";
        prompt.mockResolvedValue("yes");
        await expect(runApprovalsCommand(review)).rejects.toThrow("__exit__:1");
        expect(prompt).toHaveBeenCalledTimes(2);
        platform = "linux";
        expect(runtimeErrors.join(" ")).toContain("Linux node");
        expect(writes).toHaveLength(1);
        const ambiguous = [allowed, { ...other, loginStartup: { binding } }];
        snapshot.file.agents.main.allowlist = ambiguous;
        await expect(runApprovalsCommand([...choose, "--revoke"])).rejects.toThrow("__exit__:1");
        expect(runtimeErrors.join(" ")).toContain("loginStartup");
        expect(runtimeErrors.join(" ")).toContain(
          "approvals set --node NODE --file approvals.json",
        );
        await runApprovalsCommand([...review, "--json"]);
        expect(writtenJson().preview).toContain("approvals get");
        expect(writtenJson().preview).toContain("approvals set");
        expect(writtenJson().preview).not.toContain("--revoke");
        expect(writes).toHaveLength(1);
        snapshot.file.agents.main.allowlist = [other, allowed];
        platform = "macos";
        await runApprovalsCommand([...choose, "--revoke"]);
        platform = "linux";
        expect(writes[1]).toEqual({
          nodeId: "node-1",
          baseHash: "initial",
          file: { version: 1, agents: { main: { allowlist: [other, entry] } } },
        });
        snapshot.file.agents.main.allowlist = [other, entry];
        unique = false;
        await expect(runApprovalsCommand(review)).rejects.toThrow("__exit__:1");
        expect(writes).toHaveLength(2);
        unique = true;
        prompt.mockResolvedValueOnce("yes");
        await runApprovalsCommand(review);
        expect(writes[2]).toMatchObject({
          file: { agents: { main: { allowlist: [other, allowed] } } },
        });
        defaultRuntime.writeJson.mockClear();
        entry.pattern = "/usr/bin/dash";
        entry.argPattern = "^.*report[.]sh$";
        snapshot.file.agents.main.allowlist = [entry];
        example = "/bin/sh ./report.sh";
        scriptPath = "/work/report.sh";
        const scriptArgs = [
          "approvals",
          "allowlist",
          "login",
          entry.pattern,
          "--node",
          "linux",
          "--agent",
          "main",
          "--example",
          example,
          "--cwd",
          "/work",
        ];
        prompt.mockResolvedValueOnce("n");
        await runApprovalsCommand(scriptArgs);
        await runApprovalsCommand([...scriptArgs, "--json"]);
        for (const preview of [loggedOutput(), writtenJson().preview]) {
          expect(preview).toContain("/work/report.sh");
          expect(preview).toContain("unchanged contents");
          expect(preview).toContain("same script spelling and argument position");
        }
        expect(writes).toHaveLength(3);
      });
    } finally {
      node.mockReset();
      prompt.mockRestore();
    }
  });
});

describe("exec approvals allowlist JSON no-ops", () => {
  beforeEach(resetExecApprovalsCliMocks);

  it.each([
    ["local", [], null],
    ["gateway", ["--gateway"], "exec.approvals.get"],
  ] as const)(
    "reports JSON no-ops without saving on the %s target",
    async (_target, args, method) => {
      for (const operation of ["add", "remove"] as const) {
        const socketPath = "/tmp/noop-exec-approvals.sock";
        setLocalSocket(socketPath, "fixture-noop-token");
        localSnapshot.file = {
          version: 1,
          ...(operation === "add"
            ? { agents: { "*": { allowlist: [{ pattern: "/usr/bin/uptime", lastUsedAt: 123 }] } } }
            : {}),
        };
        const snapshot = {
          path: localSnapshot.path,
          exists: localSnapshot.exists,
          hash: localSnapshot.hash,
          file: {
            ...localSnapshot.file,
            socket: { path: socketPath, token: "fixture-noop-token" },
          },
        };
        const before = structuredClone(snapshot);
        const updateExecApprovals = vi.mocked(execApprovals.updateExecApprovals);
        updateExecApprovals.mockClear();
        callGatewayFromCli.mockClear();
        defaultRuntime.log.mockClear();
        runtimeLogs.length = 0;
        defaultRuntime.writeJson.mockClear();
        if (method) {
          callGatewayFromCli.mockResolvedValueOnce(snapshot);
        }

        await runApprovalsCommand([
          "approvals",
          "allowlist",
          operation,
          "/usr/bin/uptime",
          ...args,
          "--json",
        ]);

        expect(defaultRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(
          { ...before, file: { ...before.file, socket: { path: socketPath } } },
          0,
        );
        const output = defaultRuntime.writeJson.mock.calls[0]?.[0];
        expect(output).not.toHaveProperty("raw");
        expect(JSON.stringify(output)).not.toContain("fixture-noop-token");
        expect(snapshot).toEqual(before);
        expect(updateExecApprovals).not.toHaveBeenCalled();
        expect(callGatewayFromCli.mock.calls.map(([called]) => called)).toEqual(
          method ? [method] : [],
        );
        expect(loggedOutput()).not.toContain("Writing approvals for this state root.");
        expect(defaultRuntime.exit).not.toHaveBeenCalled();
        expect(runtimeErrors).toHaveLength(0);
      }
    },
  );
});
