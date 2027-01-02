import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolAccessDiagnostics } from "../../packages/gateway-protocol/src/schema/tools-catalog.js";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { ConfigReadOnlyError } from "../config/config-write-guard.js";
import type { OpenClawConfig } from "../config/config.js";
import type { AgentEntryConfig } from "../config/types.agents.js";
import { SESSION_EXEC_OVERRIDES_NOTE } from "../infra/exec-approvals-effective.js";
import type { ExecApprovalsFile, ExecApprovalsSnapshot } from "../infra/exec-approvals.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { registerExecPolicyCli } from "./exec-policy-cli.js";

const cautiousDefaults: NonNullable<ExecApprovalsFile["defaults"]> = {
  security: "allowlist",
  ask: "on-miss",
  askFallback: "deny",
};

function approvalsSnapshot(overrides: Partial<ExecApprovalsSnapshot> = {}): ExecApprovalsSnapshot {
  return {
    path: "/tmp/exec-approvals.json",
    exists: true,
    raw: "{}",
    hash: "approvals-hash",
    file: mocks.state.approvals,
    ...overrides,
  };
}

function configSnapshot(path = "/tmp/openclaw.json") {
  return { path, hash: "config-hash-1", config: mocks.state.config };
}

function expectNoPolicyWrites() {
  expect(mocks.replaceConfigFile).not.toHaveBeenCalled();
  expect(mocks.updateExecApprovals).not.toHaveBeenCalled();
}

function expectNoFailureOutput() {
  expect(mocks.defaultRuntime.error).not.toHaveBeenCalled();
  expect(mocks.defaultRuntime.exit).not.toHaveBeenCalled();
  expect(mocks.defaultRuntime.writeJson).not.toHaveBeenCalled();
}

function expectOutput(...fragments: string[]) {
  const output = readOutput();
  for (const fragment of fragments) {
    expect(output).toContain(fragment);
  }
}

function readOutput() {
  return stripAnsi(mocks.defaultRuntime.log.mock.calls.flat().join("\n"));
}

function readLastJsonWrite(): Record<string, unknown> {
  const calls = mocks.defaultRuntime.writeJson.mock.calls;
  const [payload, space] = calls[calls.length - 1] ?? [];
  expect(space).toBe(0);
  if (!payload || typeof payload !== "object") {
    throw new Error("expected JSON write payload object");
  }
  return payload as Record<string, unknown>;
}

const mocks = await vi.hoisted(async () => {
  const { createCliRuntimeMock } = await import("./test-runtime-mock.js");
  const { defaultRuntime, runtimeErrors } = createCliRuntimeMock(vi);
  const state: { config: OpenClawConfig; approvals: ExecApprovalsFile; hash: string } = {
    config: {},
    approvals: { version: 1 },
    hash: "approvals-hash",
  };
  const replaceConfig = async ({
    nextConfig,
  }: {
    nextConfig: OpenClawConfig;
    baseHash?: string;
  }) => {
    state.config = structuredClone(nextConfig);
  };
  return {
    state,
    replaceConfig,
    defaultRuntime,
    runtimeErrors,
    callGateway: vi.fn(),
    replaceConfigFile: vi.fn(replaceConfig),
    readConfigFileSnapshot:
      vi.fn<() => Promise<{ path: string; hash: string; config: OpenClawConfig }>>(),
    readExecApprovalsSnapshot: vi.fn<() => ExecApprovalsSnapshot>(),
    restoreExecApprovalsSnapshot:
      vi.fn<(snapshot: ExecApprovalsSnapshot, baseHash: string) => Promise<boolean>>(),
    updateExecApprovals: vi.fn(
      async ({
        baseHash,
        update,
      }: Parameters<typeof import("../infra/exec-approvals.js").updateExecApprovals>[0]) => {
        if (baseHash !== undefined && baseHash !== state.hash) {
          return null;
        }
        const { applyExecApprovalsUpdate } =
          await import("../infra/exec-approvals-mutation.kernel.js");
        const next = applyExecApprovalsUpdate(structuredClone(state.approvals), update);
        if (next !== null) {
          state.approvals = next;
          state.hash = "written-approvals-hash";
        }
        return { hash: state.hash, file: state.approvals };
      },
    ),
  };
});

vi.mock("../runtime.js", () => ({
  defaultRuntime: mocks.defaultRuntime,
}));

vi.mock("../config/config.js", async () => {
  const actual = await vi.importActual<typeof import("../config/config.js")>("../config/config.js");
  return {
    ...actual,
    readConfigFileSnapshot: mocks.readConfigFileSnapshot,
    replaceConfigFile: mocks.replaceConfigFile,
  };
});

vi.mock("../infra/exec-approvals.js", async () => {
  const actual = await vi.importActual<typeof import("../infra/exec-approvals.js")>(
    "../infra/exec-approvals.js",
  );
  return {
    ...actual,
    readExecApprovalsSnapshotAsync: async () => mocks.readExecApprovalsSnapshot(),
    restoreExecApprovalsSnapshotLocked: mocks.restoreExecApprovalsSnapshot,
    updateExecApprovals: mocks.updateExecApprovals,
  };
});

// mock-isolation: In-memory policy cases omit filesystem ownership; the real CLI boundary is covered by local-state-owner.process.test.ts.
vi.mock("./local-state-owner.js", () => ({
  runWithLocalStateOwner: ({
    runLocal,
  }: {
    runLocal: (scope: { assertCurrent: () => void }) => unknown;
  }) => runLocal({ assertCurrent() {} }),
}));

vi.mock("./gateway-rpc.js", async () => {
  const actual = await vi.importActual<typeof import("./gateway-rpc.js")>("./gateway-rpc.js");
  return { ...actual, callGatewayFromCliWithTransport: mocks.callGateway };
});

describe("exec-policy CLI", () => {
  const runExecPolicyCommand = async (args: string[]) => {
    const program = new Command();
    program.exitOverride();
    registerExecPolicyCli(program);
    await program.parseAsync(["exec-policy", ...args], { from: "user" });
  };

  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    mocks.state.config = { tools: { exec: { host: "auto", mode: "ask" } } };
    mocks.state.approvals = { version: 1, defaults: cautiousDefaults, agents: {} };
    mocks.state.hash = "approvals-hash";
    mocks.runtimeErrors.length = 0;
    mocks.callGateway.mockReset();
    for (const mock of Object.values(mocks.defaultRuntime)) {
      mock.mockClear();
    }
    mocks.replaceConfigFile.mockReset().mockImplementation(mocks.replaceConfig);
    mocks.readConfigFileSnapshot.mockReset().mockImplementation(async () => configSnapshot());
    mocks.readExecApprovalsSnapshot.mockReset().mockImplementation(() => approvalsSnapshot());
    mocks.restoreExecApprovalsSnapshot
      .mockReset()
      .mockImplementation(async (snapshot: ExecApprovalsSnapshot, baseHash: string) => {
        if (baseHash !== "written-approvals-hash") {
          return false;
        }
        mocks.state.approvals = structuredClone(snapshot.file);
        mocks.state.hash = snapshot.hash;
        return true;
      });
    mocks.updateExecApprovals.mockClear();
  });

  it("explains offline tool policy when the agent profile excludes terminal tools", async () => {
    const config: OpenClawConfig = {
      tools: { profile: "full", exec: { host: "gateway", mode: "ask" } },
      agents: { entries: { main: { tools: { profile: "messaging" } } } },
    };
    mocks.state.config = config;

    await runExecPolicyCommand(["show"]);

    expectOutput(
      "TERMINAL ACCESS · main — OFF",
      "exec: Excluded by policy",
      "process: Excluded by policy",
      "Global: full",
      "└─ Agent: messaging ← active",
      "agents.entries.main.tools.profile",
      "agents.entries.main.tools.alsoAllow",
      "COMMAND APPROVALS (LOCAL)",
      "Based on: local configuration",
    );
    expect(mocks.callGateway).not.toHaveBeenCalled();
    expectNoPolicyWrites();
    expect(mocks.state.config).toEqual(config);
  });

  it.each(["main", "remote"])(
    "keeps only known local findings when %s preview fails",
    async (agent) => {
      mocks.state.config = {
        agents: {
          ...(agent === "remote" && { ownership: "explicit" }),
          entries: { main: agent === "main" ? { tools: { profile: "messaging" } } : {} },
        },
      };
      mocks.callGateway.mockRejectedValueOnce(new Error("Gateway unreachable"));

      await runExecPolicyCommand([
        "show",
        "--session",
        `agent:${agent}:main`,
        ...(agent === "remote" ? ["--url", "ws://127.0.0.1:18790"] : []),
      ]);

      const output = readOutput();
      expect(output).toContain(`TERMINAL ACCESS · ${agent} — UNVERIFIED`);
      expect(output).toContain("Session preview: could not retrieve — Gateway unreachable");
      if (agent === "main") {
        expect(output).toContain("Local configuration excludes: exec, process");
        expect(output).toContain("agents.entries.main.tools.profile");
      } else {
        expect(output).toContain("Local tool policy: unavailable");
        expect(output).not.toMatch(/Local configuration allows|Allowed by configuration/);
      }
      expect(output).not.toContain("If terminal access is intended, append");
      expect(mocks.defaultRuntime.exit).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Record<string, AgentEntryConfig>, string, boolean]>([
    ["qualified session without local agents", {}, "agent:remote:main", false],
    ["shared session with multiple local agents", { main: {}, work: {} }, "global", true],
  ])("inspects a %s through the target Gateway", async (_name, entries, sessionKey, json) => {
    mocks.state.config = { agents: { ownership: "explicit", entries } };
    mocks.callGateway.mockResolvedValueOnce({
      agentId: "remote",
      profile: "full",
      groups: [],
      toolAccess: {
        checked: "live-session",
        profiles: [{ profile: "full", source: "tools.profile", active: true }],
        tools: ["exec", "process"].map((id) => ({ id, status: "available", reasons: [] })),
      },
    });

    await runExecPolicyCommand([
      "show",
      "--session",
      sessionKey,
      "--url",
      "ws://127.0.0.1:18790",
      ...(json ? ["--json"] : []),
    ]);

    expect(mocks.callGateway).toHaveBeenCalledWith(
      "tools.effective",
      expect.objectContaining({ url: "ws://127.0.0.1:18790" }),
      expect.objectContaining({ sessionKey }),
      expect.objectContaining({ sharedStateMode: "read-only" }),
    );
    if (json) {
      const payload = readLastJsonWrite();
      expect(payload.toolAccess).toMatchObject({
        agentId: "remote",
        live: {
          status: "verified",
          diagnostics: {
            tools: [
              { id: "exec", status: "available" },
              { id: "process", status: "available" },
            ],
          },
        },
      });
      expect(payload.toolAccess).not.toHaveProperty("local");
    } else {
      const output = readOutput();
      expect(output).toContain("TERMINAL ACCESS · remote — PREVIEW");
      expect(output).toContain("exec: Included in session preview");
      expect(output).toContain("Local tool policy: unavailable");
      expect(output).not.toContain("Allowed by configuration");
    }
    expectNoPolicyWrites();
  });

  it("rejects a different session agent's preview and prints none after Ctrl+C", async () => {
    mocks.state.config = { agents: { entries: { main: {} } } };
    mocks.callGateway.mockResolvedValueOnce({ agentId: "other", profile: "full", groups: [] });

    await runExecPolicyCommand(["show", "--session", "agent:main:main", "--json"]);

    expect(readLastJsonWrite()).toMatchObject({
      toolAccess: {
        agentId: "main",
        live: { status: "unverified", error: expect.stringContaining("different agent") },
      },
    });
    const work = new AsyncWorkScope();
    mocks.callGateway.mockImplementationOnce(async () => work.beginClose());
    await work.run(() => runExecPolicyCommand(["show", "--session", "agent:main:main", "--json"]));
    expect(mocks.defaultRuntime.writeJson).toHaveBeenCalledTimes(1);
  });

  it("explains explicit session denials from a legacy preview", async () => {
    mocks.callGateway.mockResolvedValueOnce({
      agentId: "main",
      profile: "full",
      groups: [
        {
          id: "runtime",
          tools: ["exec", "process"].map((id) => ({ id, deniedBySession: true })),
        },
      ],
    });

    await runExecPolicyCommand(["show", "--session", "agent:main:main"]);

    expectOutput(
      "TERMINAL ACCESS · main — BLOCKED",
      "Denied by this session's tool restrictions",
      "Based on: session preview (saved settings)",
      "COMMAND APPROVALS (LOCAL)",
    );
    expect(readOutput()).not.toContain("If terminal access is intended, append");
  });

  it.each<[string, ToolAccessDiagnostics["tools"] | undefined]>([
    ["PREVIEW", undefined],
    [
      "PARTIAL",
      [
        {
          id: "exec",
          status: "excluded",
          reasons: [{ kind: "profile", label: "messaging profile" }],
          alsoAllowPath: "agents.entries.main.tools.alsoAllow",
        },
        { id: "process", status: "unavailable", reasons: [] },
      ],
    ],
  ])(
    "does not turn %s preview omissions into execution claims or permission recipes",
    async (status, tools) => {
      mocks.callGateway.mockResolvedValueOnce({
        agentId: "main",
        profile: "full",
        groups: [],
        ...(tools && { toolAccess: { checked: "live-session", profiles: [], tools } }),
      });

      await runExecPolicyCommand(["show", "--session", "agent:main:main"]);

      const output = readOutput();
      expect(output).toContain(`TERMINAL ACCESS · main — ${status}`);
      expect(output).toContain("Missing preview tools are not necessarily disabled");
      expect(output).toContain("Based on: session preview (saved settings)");
      expect(output).toContain("execution in a run");
      expect(output).not.toMatch(
        /If terminal access is intended, append|Terminal tools are available|blocking policies/u,
      );
    },
  );

  it.each<[Record<string, AgentEntryConfig>, string, string, Array<[string, string[]]>]>([
    [
      {
        main: { tools: { exec: { mode: "deny" } } },
        work: { tools: { exec: { host: "node", mode: "full" } } },
      },
      "SELECT AGENT",
      "Pass --agent <id>",
      [
        ["agent:main", ["gateway", "deny", "ask on miss", "fallback deny"]],
        ["agent:work", ["node", "unknown", "fallback unknown"]],
      ],
    ],
    [{}, "NO AGENT CONFIGURED", "openclaw agents add", []],
  ])(
    "keeps compact approval facts in an untargeted %s report",
    async (entries, status, hint, scopes) => {
      mocks.state.config = {
        tools: { exec: { host: "gateway", mode: "ask" } },
        agents: { ownership: "explicit", entries },
      };

      await runExecPolicyCommand(["show"]);

      const output = readOutput();
      expect(output).toContain(`TERMINAL ACCESS — ${status}`);
      expect(output).toContain(hint);
      expect(output).toContain("COMMAND APPROVALS (LOCAL)");
      for (const [label, facts] of [
        ["tools.exec", ["gateway", "allowlist", "ask on miss", "fallback deny"]] as const,
        ...scopes,
      ]) {
        const line = output.split("\n").find((candidate) => candidate.includes(label));
        for (const fact of facts) {
          expect(line, label).toContain(fact);
        }
      }
      expect(output).not.toMatch(/Requested|Effective Policy/);
      expect(output).toContain("--verbose");
      expect(mocks.defaultRuntime.exit).not.toHaveBeenCalled();
      expect(mocks.callGateway).not.toHaveBeenCalled();
    },
  );

  it("rejects mismatched explicit agent and session targets", async () => {
    mocks.state.config = { agents: { entries: { main: {}, work: {} } } };

    await expect(
      runExecPolicyCommand(["show", "--agent", "main", "--session", "agent:work:main"]),
    ).rejects.toThrow("__exit__:1");

    expect(mocks.runtimeErrors.join("\n")).toContain("does not match");
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it.each([
    ["客服", []],
    ["---", []],
    ["work 中文", []],
    ["客服", ["--session", "agent:main:main"]],
  ])("rejects invalid --agent %j with %j", async (agent, args) => {
    mocks.state.config = {
      agents: {
        ownership: "explicit",
        entries: {
          main: { tools: { profile: "messaging" } },
          work: { tools: { profile: "full" } },
        },
      },
    };

    await expect(runExecPolicyCommand(["show", "--agent", agent, ...args])).rejects.toThrow(
      "__exit__:1",
    );

    expect(mocks.runtimeErrors).toEqual([
      "Invalid --agent id. Run openclaw agents list to see configured agents.",
    ]);
    expect(mocks.defaultRuntime.log).not.toHaveBeenCalled();
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("matches --agent without regard to case or surrounding spaces", async () => {
    mocks.state.config = { agents: { ownership: "explicit", entries: { main: {}, work: {} } } };

    await runExecPolicyCommand(["show", "--agent", " WORK "]);

    expectOutput("TERMINAL ACCESS · work");
  });

  it("renders an unstored fresh-install policy as defaults instead of missing", async () => {
    mocks.readExecApprovalsSnapshot.mockReturnValueOnce(
      approvalsSnapshot({
        path: "~/.openclaw/state/openclaw.sqlite#exec_approvals_config",
        exists: false,
        raw: null,
        hash: "missing-hash",
        file: { version: 1, agents: {} },
      }),
    );

    await runExecPolicyCommand(["show"]);

    const output = readOutput();
    expect(output).toContain("Approvals State");
    expect(output).toContain("defaults (no stored overrides)");
    expect(output).not.toContain("Approvals File");
    expect(output).not.toContain("missing");
  });

  it.each([
    { args: ["preset", "yolo"], askFallback: "full" },
    {
      args: "set --host gateway --security full --ask off --ask-fallback allowlist".split(" "),
      askFallback: "allowlist",
    },
  ])("synchronizes config and approvals with $args", async ({ args, askFallback }) => {
    await runExecPolicyCommand([...args, "--json"]);

    expect(mocks.state.config.tools?.exec).toEqual({ host: "gateway", mode: "full" });
    expect(mocks.state.approvals.defaults).toEqual({ security: "full", ask: "off", askFallback });
    expect(mocks.replaceConfigFile.mock.calls[0]?.[0]).toMatchObject({ baseHash: "config-hash-1" });
  });

  it.each<[string[], NonNullable<NonNullable<OpenClawConfig["tools"]>["exec"]>, "full"?]>([
    [["set", "--ask", "on-miss"], { mode: "auto" }],
    [["set", "--security", "allowlist"], { mode: "auto" }],
    [["set", "--security", "allowlist", "--ask", "on-miss"], { mode: "auto" }],
    [["preset", "cautious"], { host: "gateway", mode: "auto" }],
    [["set", "--ask", "off"], { mode: "allowlist" }],
    [["set", "--ask", "always"], { security: "allowlist", ask: "always" }],
    [["set", "--ask", "always"], { security: "full", ask: "always" }, "full"],
    [["set", "--security", "deny"], { mode: "deny" }],
    [["set", "--security", "full"], { security: "full", ask: "on-miss" }],
  ])("preserves auto only for unchanged policy: %j", async (args, expected, mode) => {
    mocks.state.config = { tools: { exec: { mode: mode ?? "auto" } } };
    await runExecPolicyCommand([...args, "--json"]);
    expect(mocks.state.config.tools?.exec).toEqual(expected);
  });

  it("sanitizes terminal control content before rendering the text table", async () => {
    mocks.readConfigFileSnapshot.mockImplementationOnce(async () =>
      configSnapshot("/tmp/openclaw.json\u001B[2J\nforged"),
    );
    mocks.readExecApprovalsSnapshot.mockImplementationOnce(() =>
      approvalsSnapshot({
        path: "/tmp/exec-approvals.json\u0007\nforged",
        file: {
          version: 1,
          defaults: { security: "full", ask: "off", askFallback: "full" },
          agents: { "scope\u200Bname": cautiousDefaults },
        },
      }),
    );

    await runExecPolicyCommand(["show", "--verbose"]);

    const output = readOutput();
    expect(output).toContain("/tmp/openclaw.json");
    expect(output).toContain("/tmp/exec-approvals.json");
    expect(output).toContain("scope\\u{200B}name");
    expect(output).toContain(SESSION_EXEC_OVERRIDES_NOTE);
    expect(output).toContain("\\nforged");
    expect(output).not.toMatch(/\\n(?:security|ask|askFallback)=/u);
    expect(output).not.toContain("/tmp/openclaw.json\nforged");
    expect([output.includes("\u001B[2J"), output.includes("\u0007")]).toEqual([false, false]);
  });

  it("reports invalid input once and exits once", async () => {
    await expect(runExecPolicyCommand(["set", "--security", "nope"])).rejects.toThrow("__exit__:1");

    expect(mocks.defaultRuntime.error).toHaveBeenCalledTimes(1);
    expect(mocks.runtimeErrors).toEqual(["Invalid exec security: nope"]);
    expect(mocks.defaultRuntime.exit).toHaveBeenCalledTimes(1);
  });

  it.each<[string[], string]>([
    [["show", "--agent", ""], "--agent must not be blank."],
    [
      ["show", "--agent", "客服"],
      "Invalid --agent id. Run openclaw agents list to see configured agents.",
    ],
    [["preset", "bogus\u001B[2J\nforged\u0007"], "Unknown exec-policy preset: bogus\\nforged"],
    [["set"], "Provide at least one of --host, --security, --ask, or --ask-fallback."],
  ])("delegates JSON failure for %j to the root handler", async (args, message) => {
    await expect(runExecPolicyCommand([...args, "--json"])).rejects.toMatchObject({
      message,
      humanOutput: message,
      machineOutput: message,
      cause: expect.any(Error),
    });

    expectNoFailureOutput();
    expectNoPolicyWrites();
  });

  it("preserves expected JSON failure identity and recovery guidance after rollback", async () => {
    const error = new ConfigReadOnlyError({ configPath: "/tmp/openclaw.json" });
    const originalApprovals = structuredClone(mocks.state.approvals);
    mocks.replaceConfigFile.mockRejectedValueOnce(error);

    await expect(runExecPolicyCommand(["set", "--security", "full", "--json"])).rejects.toBe(error);

    expect(mocks.state.approvals).toEqual(originalApprovals);
    expectNoFailureOutput();
  });

  it("rejects a node host from configuration without writing", async () => {
    mocks.state.config = { tools: { exec: { host: "node", mode: "ask" } } };
    await expect(runExecPolicyCommand(["set", "--security", "full"])).rejects.toThrow("__exit__:1");

    expect(mocks.runtimeErrors).toEqual([
      "Local exec-policy cannot synchronize host=node. Node approvals are fetched from the node at runtime.",
    ]);
    expectNoPolicyWrites();
  });

  it.each<{
    name: string;
    args: string[];
    originalDefaults?: ExecApprovalsFile["defaults"];
    concurrent: Pick<ExecApprovalsFile, "defaults" | "agents">;
    expectedDefaults?: ExecApprovalsFile["defaults"];
    rollbackError?: boolean;
  }>([
    {
      name: "rebases rollback over a newer approvals write",
      args: ["preset", "yolo"],
      concurrent: { defaults: { security: "deny" }, agents: { worker: { security: "deny" } } },
      expectedDefaults: { security: "deny", ask: "on-miss", askFallback: "deny" },
    },
    {
      name: "never loosens a same-valued concurrent policy after losing provenance",
      args: ["preset", "cautious"],
      originalDefaults: { security: "full", ask: "off", askFallback: "full" },
      concurrent: { agents: { worker: { security: "deny" } } },
      expectedDefaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
    },
    {
      name: "clears an applied default that was originally unset",
      args: ["set", "--security", "full"],
      originalDefaults: { ask: "on-miss", askFallback: "deny", autoAllowSkills: false },
      concurrent: { defaults: { autoAllowSkills: true } },
      expectedDefaults: {
        ask: "on-miss",
        askFallback: "deny",
        autoAllowSkills: true,
        security: undefined,
      },
    },
    {
      name: "reports a field-level rollback persistence failure",
      args: ["set", "--security", "full"],
      concurrent: {},
      rollbackError: true,
    },
  ])(
    "$name when the config write fails",
    async ({ args, originalDefaults, concurrent, expectedDefaults, rollbackError }) => {
      const originalApprovals = structuredClone(mocks.state.approvals);
      if (originalDefaults) {
        originalApprovals.defaults = originalDefaults;
        mocks.state.approvals = originalApprovals;
      }
      const originalSnapshot = approvalsSnapshot({
        raw: JSON.stringify(originalApprovals, null, 2),
        hash: "original-hash",
        file: originalApprovals,
      });
      mocks.state.hash = originalSnapshot.hash;
      mocks.readExecApprovalsSnapshot.mockImplementationOnce(() => originalSnapshot);
      mocks.restoreExecApprovalsSnapshot.mockImplementationOnce(async () => {
        const next = structuredClone(mocks.state.approvals);
        next.defaults = { ...next.defaults, ...concurrent.defaults };
        next.agents = { ...next.agents, ...concurrent.agents };
        mocks.state.approvals = next;
        mocks.state.hash = "concurrent-write-hash";
        if (rollbackError) {
          mocks.updateExecApprovals.mockRejectedValueOnce(new Error("approval rollback failed"));
        }
        return false;
      });
      mocks.replaceConfigFile.mockRejectedValueOnce(new Error("config write failed"));

      await expect(runExecPolicyCommand([...args])).rejects.toThrow("__exit__:1");

      if (!rollbackError) {
        expect(mocks.state.approvals).toEqual({
          ...originalApprovals,
          defaults: expectedDefaults,
          agents: { ...originalApprovals.agents, ...concurrent.agents },
        });
      }
      expect(mocks.runtimeErrors).toEqual([
        rollbackError
          ? "Config update failed: config write failed; exec approvals rollback failed: approval rollback failed"
          : "config write failed",
      ]);
    },
  );
});

it.each(["", "help"])("prints help for exec-policy %s", async (subcommand) => {
  mocks.callGateway.mockClear();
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
  registerExecPolicyCli(program);
  try {
    process.exitCode = subcommand ? undefined : 1;
    const parsed = program.parseAsync(subcommand ? ["exec-policy", subcommand] : ["exec-policy"], {
      from: "user",
    });
    if (subcommand) {
      await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
    } else {
      await parsed;
      expect(process.exitCode).toBe(0);
    }
    expect(stdout.join("")).toContain("Usage: openclaw exec-policy [options] [command]");
    expect(stdout.join("")).toContain("  help [command]");
    expect(stderr).toEqual([]);
    expect(mocks.callGateway).not.toHaveBeenCalled();
  } finally {
    process.exitCode = previousExitCode;
  }
});
