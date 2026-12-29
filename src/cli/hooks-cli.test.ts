import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withContendedConfigMutation } from "../../test/helpers/config-mutation-lock.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as bridge from "../agents/harness/native-hook-relay-client.js";
import { buildNativeHookRelayCommandPlan } from "../agents/harness/native-hook-relay-plan.js";
import * as config from "../config/config.js";
import * as dispatchConfig from "../config/gateway-dispatch-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as gateway from "../gateway/call.js";
import type { HookStatusEntry, HookStatusReport } from "../hooks/hooks-status.js";
import { buildWorkspaceHookStatus } from "../hooks/hooks-status.js";
import { defaultRuntime } from "../runtime.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { makeHookStatusEntry } from "./cli-fixtures.test-support.js";
import { registerHooksCli } from "./hooks-cli.js";
import * as oneShotExit from "./one-shot-exit.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const escape = "\u001b]0;untrusted-title\u0007\u009f";
const untrusted = (text: string) => `${text}${escape}`;
const descriptorConfig = { plugins: { enabled: false } };
const runPluginInstallCommandMock = vi.hoisted(() => vi.fn());
const runPluginUpdateCommandMock = vi.hoisted(() => vi.fn());

vi.mock("./plugins-install-command.js", () => ({
  runPluginInstallCommand: runPluginInstallCommandMock,
}));

vi.mock("./plugins-update-command.js", () => ({
  runPluginUpdateCommand: runPluginUpdateCommandMock,
}));

const hook = makeHookStatusEntry({
  emoji: "💾",
  homepage: "https://docs.openclaw.ai/automation/hooks#session-memory",
});
function withHook(overrides: Partial<HookStatusEntry> = {}): HookStatusReport {
  return {
    workspaceDir: "/tmp/workspace",
    managedHooksDir: "/tmp/hooks",
    hooks: [{ ...hook, ...overrides }],
  };
}
const eventlessHook = {
  events: [],
  loadable: false,
  blockedReason: "no events defined",
} satisfies Partial<HookStatusEntry>;
const eventless = withHook(eventlessHook);
const hookAgent = (workspace: string) => ({
  ownership: "explicit" as const,
  entries: { fixture: { workspace } },
  defaults: { systemAgent: { agentId: "fixture" } },
});

function hooksProgram() {
  const program = new Command().enablePositionalOptions().exitOverride();
  registerHooksCli(program);
  return program;
}

beforeEach(() => {
  runPluginInstallCommandMock.mockReset();
  runPluginUpdateCommandMock.mockReset();
});

async function runHooksReport(statusReport: unknown, args: string[], output: string[] = []) {
  const fixtureConfig: OpenClawConfig = {
    agents: hookAgent("/tmp/workspace"),
  };
  const reader = Object.assign(async () => fixtureConfig, { assertCurrent() {} });
  const spies = [
    vi.spyOn(config, "captureRuntimeConfigAsyncReader").mockReturnValue(reader),
    vi.spyOn(gateway, "callGateway").mockResolvedValue(statusReport),
    vi.spyOn(defaultRuntime, "log").mockImplementation((value) => output.push(String(value))),
    vi.spyOn(defaultRuntime, "writeStdout").mockImplementation((value) => output.push(value)),
    vi.spyOn(oneShotExit, "requestExitAfterOneShotOutput").mockReturnValue(true),
  ];
  try {
    await hooksProgram().parseAsync(["hooks", ...args], { from: "user" });
    return output.join("\n");
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
}

it.each([
  {
    configured: undefined,
    registration: undefined,
    flag: [],
    expected: 5_000,
    expectedRegistration: 100,
  },
  { configured: 15_000, registration: 40, flag: [], expected: 15_000, expectedRegistration: 40 },
  { configured: 15_000, registration: 800, flag: [], expected: 15_000, expectedRegistration: 800 },
  { configured: 15_000, registration: 0, flag: [], expected: 15_000, expectedRegistration: 100 },
  {
    configured: 15_000,
    registration: undefined,
    flag: ["--timeout", "3000"],
    expected: 3_000,
    expectedRegistration: 100,
  },
  {
    configured: 15_000,
    registration: undefined,
    flag: ["--timeout", "3000", "--registration-timeout", "800"],
    expected: 3_000,
    expectedRegistration: 800,
  },
  {
    configured: 15_000,
    registration: undefined,
    flag: ["--timeout", "200", "--registration-timeout", "800"],
    expected: 200,
    expectedRegistration: 175,
  },
  { configured: 200, registration: 400, flag: [], expected: 200, expectedRegistration: 175 },
])(
  "gives the relay $expected ms and registration $expectedRegistration ms",
  async ({ configured, registration, flag, expected, expectedRegistration }) => {
    const read = vi.spyOn(dispatchConfig, "readGatewayDispatchConfig").mockReturnValue({
      timeouts: {
        ...(configured === undefined ? {} : { "cli.native-hook-relay-cli": configured }),
        ...(registration === undefined
          ? {}
          : { "cli.native-hook-bridge-registration": registration }),
      },
    });
    const invoke = vi.spyOn(bridge, "invokeNativeHookRelayBridge").mockResolvedValue({
      stdout: "",
      stderr: "",
      exitCode: 0,
    });
    const clock = vi.spyOn(performance, "now").mockReturnValue(25);
    const input = vi
      .spyOn(process.stdin, Symbol.asyncIterator)
      .mockImplementation(() => Readable.from(["{}"])[Symbol.asyncIterator]());
    const exit = vi.spyOn(oneShotExit, "requestExitAfterOneShotOutput").mockReturnValue(true);
    try {
      await hooksProgram().parseAsync(
        [
          "hooks",
          "relay",
          "--provider",
          "fixture",
          "--relay-id",
          "relay",
          "--event",
          "post_tool_use",
          ...flag,
        ],
        { from: "user" },
      );
      expect(invoke).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          timeoutMs: expected - 25,
          registrationTimeoutMs: expectedRegistration,
        }),
      );
      expect(exit).toHaveBeenCalledWith(defaultRuntime, 0);
      if (flag.length) {
        expect(read).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of [read, invoke, clock, input, exit]) {
        spy.mockRestore();
      }
    }
  },
);

it("carries the originating registration preference into the generated local relay command", () => {
  const plan = buildNativeHookRelayCommandPlan({
    config: { timeouts: { "cli.native-hook-bridge-registration": 800 } },
    provider: "codex",
    agentId: "agent",
    sessionKey: "session",
    relayId: "relay",
    generation: "generation",
    command: { executable: "openclaw" },
  });
  expect(plan.commandForEvent("post_tool_use", { timeoutMs: 200 })).toContain(
    "--registration-timeout 800",
  );
  expect(
    plan.commandForEvent("post_tool_use", { remoteCredentialPath: "/fixture/remote" }),
  ).not.toContain("--registration-timeout");
});

it("keeps the selected agent in the empty eligible list hint", async () => {
  const output = await runHooksReport(eventless, ["--agent", "fixture", "list", "--eligible"]);
  expect(output).toContain(" hooks list --agent fixture`");
});

describe("hooks report against a remote Gateway", () => {
  const remoteConfig: OpenClawConfig = {
    agents: { entries: { main: {} } },
    gateway: { mode: "remote", remote: { url: "ws://gateway.test", token: "fixture-token" } },
  };

  async function runRemoteHooks(args: string[]) {
    const reader = Object.assign(async () => remoteConfig, { assertCurrent() {} });
    const callGateway = vi.spyOn(gateway, "callGateway").mockResolvedValue(withHook());
    const spies = [
      vi.spyOn(config, "captureRuntimeConfigAsyncReader").mockReturnValue(reader),
      vi.spyOn(gateway, "isImplicitLocalGatewayTarget").mockResolvedValue(false),
      vi.spyOn(defaultRuntime, "log").mockImplementation(() => {}),
      vi.spyOn(defaultRuntime, "writeStdout").mockImplementation(() => {}),
      vi.spyOn(oneShotExit, "requestExitAfterOneShotOutput").mockReturnValue(true),
    ];
    try {
      await hooksProgram().parseAsync(["hooks", ...args], { from: "user" });
      return callGateway.mock.calls.map((call) => call[0]);
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
      callGateway.mockRestore();
    }
  }

  it("forwards an agent configured only on the Gateway instead of validating the local roster", async () => {
    const calls = await runRemoteHooks(["--agent", "work", "list", "--json"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "hooks.status", params: { agentId: "work" } });
  });

  it("keeps the locally resolved default agent when none is requested", async () => {
    const calls = await runRemoteHooks(["list", "--json"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "hooks.status", params: { agentId: "main" } });
  });

  it.each([
    { selector: "   ", message: "--agent must not be blank" },
    { selector: "main!?", message: 'Unknown agent id "main!?"' },
  ])("still rejects an unusable --agent selector", async ({ selector, message }) => {
    await expect(runRemoteHooks(["--agent", selector, "list"])).rejects.toThrow(message);
  });
});

it("retains raw hook descriptor metadata in JSON", async () => {
  const workspaceDir = tempDirs.make("hook-terminal-");
  const directory = path.join(workspaceDir, "hooks", "terminal-fixture");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "HOOK.md"),
    `---\nname: terminal-fixture\ndescription: ${JSON.stringify(untrusted("Readable description\nsecond\tline"))}\nmetadata: ${JSON.stringify(
      {
        openclaw: {
          emoji: untrusted("🔗"),
          homepage: untrusted("https://example.com/hook"),
          events: ["command:new", untrusted("unknown:event")],
          requires: { env: [untrusted("MISSING_HOOK_ENV")] },
        },
      },
    )}\n---\nHook fixture.\n`,
  );
  await fs.writeFile(path.join(directory, "handler.js"), 'throw new Error("must not load");\n');
  const report = buildWorkspaceHookStatus(workspaceDir, {
    config: descriptorConfig,
  });
  const output = JSON.parse(await runHooksReport(report, ["info", "terminal-fixture", "--json"]));
  expect(output).toMatchObject({
    emoji: untrusted("🔗"),
    description: untrusted("Readable description\nsecond\tline"),
  });
});

describe("hooks cli formatting", () => {
  it.each<
    [args: string, overrides: Partial<HookStatusEntry>, includes: string[], excludes?: string[]]
  >([
    ["list --verbose", eventlessHook, ["0/1 ready", "no events defined"], ["missing requirements"]],
    [
      "list --verbose",
      {
        enabledByConfig: false,
        loadable: false,
        blockedReason: "workspace hook (disabled by default)",
      },
      ["disabled"],
      ["workspace hook"],
    ],
    [
      "list",
      { source: "openclaw-plugin", pluginId: "voice-call", managedByPlugin: true },
      ["plugin:voice-call"],
    ],
    [
      "info session-memory",
      eventlessHook,
      ["No events defined", "Blocked reason: no events defined"],
      ["Missing requirements"],
    ],
    [
      "info session-memory",
      {
        requirementsSatisfied: false,
        loadable: false,
        blockedReason: "missing requirements",
        requirements: { ...hook.requirements, env: ["DEMO_HOOK_TOKEN"] },
        missing: { ...hook.missing, env: ["DEMO_HOOK_TOKEN"] },
      },
      ["Missing requirements", "DEMO_HOOK_TOKEN"],
    ],
    [
      "info typo-hook",
      { name: "typo-hook", events: ["command:nwe", "command:new"], unknownEvents: ["command:nwe"] },
      ["Event not emitted by core (likely typo): command:nwe"],
    ],
    ["check", eventlessHook, ["Ready: 0", "Not ready: 1", "session-memory - no events defined"]],
  ])("formats %s with %j", async (args, overrides, includes, excludes = []) => {
    const output = await runHooksReport(withHook(overrides), args.split(" "));
    for (const text of includes) {
      expect(output).toContain(text);
    }
    for (const text of excludes) {
      expect(output).not.toContain(text);
    }
  });

  it("classifies eventless hooks as not eligible in JSON check output", async () => {
    expect(JSON.parse(await runHooksReport(eventless, ["check", "--json"]))).toMatchObject({
      total: 1,
      eligible: 0,
      hooks: { notEligible: [{ name: "session-memory", blockedReason: "no events defined" }] },
    });
  });
  it.each(["list", "info demo", "check --json"])("rejects malformed %s replies", async (args) => {
    const message =
      "Gateway hooks.status reply did not include a hooks array. Try again, or contact the Gateway admin if the problem persists.";
    const failure = { humanOutput: `Error: ${message}`, machineOutput: message };
    const output: string[] = [];
    const replies = [null, undefined, 0, [], {}, { hooks: null }, { hooks: "none" }, { hooks: {} }];
    for (const reply of replies) {
      await expect(runHooksReport(reply, args.split(" "), output)).rejects.toMatchObject(failure);
    }
    expect(output).toEqual([]);
  });
  it("accepts an empty hooks array", async () => {
    expect(await runHooksReport({ hooks: [] }, ["list"])).toBe("No hooks found.");
  });
  it.each(["list", "info session-memory", "check --json"])("drops interrupted %s", async (args) => {
    const work = new AsyncWorkScope();
    work.beginClose();
    expect(await work.run(() => runHooksReport(withHook(), args.split(" ")))).toBe("");
    expect(await work.run(() => runHooksReport(null, args.split(" ")))).toBe("");
  });

  it.each([
    {
      args: ["install", "npm:demo-hooks", "--force"],
      mock: runPluginInstallCommandMock,
      expected: {
        raw: "npm:demo-hooks",
        allowInstallPolicyWarningPrompt: true,
        opts: expect.objectContaining({ force: true, acknowledgeInstallPolicyWarning: true }),
        invalidateRuntimeCache: false,
      },
    },
    {
      args: ["update", "demo-hooks"],
      mock: runPluginUpdateCommandMock,
      expected: {
        ids: ["demo-hooks"],
        opts: expect.objectContaining({ acknowledgeInstallPolicyWarning: true }),
      },
    },
  ])(
    "forwards install-policy acknowledgement through deprecated $args",
    async ({ args, mock, expected }) => {
      mock.mockResolvedValueOnce(undefined);
      await hooksProgram().parseAsync(["hooks", ...args, "--acknowledge-install-policy-warning"], {
        from: "user",
      });
      expect(mock).toHaveBeenCalledWith(expected);
    },
  );
});

it("preserves env references while disable waits for the write lock", async () => {
  await withOpenClawTestState(
    {
      label: "hook-write-env",
      env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", OPENCLAW_TEST_HOOK_PREFIX: "before-lock" },
    },
    async (state) => {
      const hookDir = path.join(state.workspaceDir, "hooks", "fixture-hook");
      await fs.mkdir(hookDir, { recursive: true });
      await fs.writeFile(
        path.join(hookDir, "HOOK.md"),
        '---\nname: fixture-hook\ndescription: Fixture hook\nmetadata: {"openclaw":{"events":["command:new"]}}\n---\n',
      );
      await fs.writeFile(path.join(hookDir, "handler.js"), "export default async function () {}\n");
      await state.writeConfig({
        messages: { responsePrefix: "${OPENCLAW_TEST_HOOK_PREFIX}" },
        agents: hookAgent(state.workspaceDir),
        hooks: { internal: { enabled: true, entries: { "fixture-hook": { enabled: true } } } },
      });
      const raw = await fs.readFile(state.configPath, "utf8");
      const program = hooksProgram();
      await withContendedConfigMutation(
        state.configPath,
        () =>
          program.parseAsync(["hooks", "disable", "fixture-hook", "--agent", "fixture"], {
            from: "user",
          }),
        async () => {
          expect(await fs.readFile(state.configPath, "utf8")).toBe(raw);
          process.env.OPENCLAW_TEST_HOOK_PREFIX = "after-lock";
        },
      );
      expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toMatchObject({
        messages: { responsePrefix: "${OPENCLAW_TEST_HOOK_PREFIX}" },
        hooks: { internal: { entries: { "fixture-hook": { enabled: false } } } },
      });
      expect(await config.readConfigFileSnapshot()).toMatchObject({
        valid: true,
        sourceConfig: { messages: { responsePrefix: "after-lock" } },
      });
    },
  );
});
