import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Chalk } from "chalk";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import {
  resolveConfiguredAgentId,
  resolveDefaultAgentId,
  type AgentSelectionContext,
} from "../agents/agent-scope-config.js";
import { GatewayTransportError } from "../gateway/transport-error.js";
import { ExitError } from "../runtime.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import type { SkillStatusEntry, SkillStatusReport } from "../skills/discovery/status.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-schema-versions.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { formatCliFailureLines, formatCliJsonFailure } from "./failure-output.js";
import { registerSkillsCli } from "./skills-cli.js";
import { createCliTtyMock } from "./test-runtime-capture.js";

const { set: setTty, restore: restoreTty } = createCliTtyMock();
const mocks = await vi.hoisted(async () => {
  const { skill, runtimeFixture } = await import("./skills-cli.test-support.js");
  const report: SkillStatusReport = {
    workspaceDir: "/tmp/workspace",
    managedSkillsDir: "/tmp/workspace/skills",
    skills: [skill("calendar", { primaryEnv: "CALENDAR_API_KEY" })],
  };
  return {
    ...runtimeFixture(false, true),
    report,
    gateway: vi.fn(),
    config: vi.fn((_options?: unknown) => ({})),
    bestEffortConfig: vi.fn(
      (_options?: Parameters<typeof import("../config/config.js").readBestEffortConfig>[0]) => ({}),
    ),
    defaultAgent: vi.fn((_config: unknown, _context?: AgentSelectionContext) => "main"),
    inferredAgent: vi.fn((_config: unknown, _cwd: string): string | undefined => undefined),
    explicitAgent: vi.fn((_config: unknown, agent: string) => agent),
    workspace: vi.fn((_config: unknown, _agent: string) => "/tmp/workspace"),
    install: vi.fn(),
    sourceInstall: vi.fn(),
    update: vi.fn(),
    tracked: vi.fn(),
    target: vi.fn(),
    verify: vi.fn(),
    card: vi.fn(),
    status: vi.fn((_workspace: string, _options?: unknown) => report),
  };
});
vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: mocks.runtime,
}));
vi.mock("./one-shot-exit.js", () => ({
  exitCliAfterOutput: (runtime: typeof mocks.runtime, code: number) => runtime.exit(code),
}));
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway: mocks.gateway,
}));
vi.mock("../utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils.js")>()),
  CONFIG_DIR: "/tmp/openclaw-config",
}));
// mock-isolation: Skill command fixtures own workspace selection and config without host state.
vi.mock("../config/config.js", async () => {
  const { createTestConfigReadMocks } = await import("../commands/test-runtime-config-helpers.js");
  return {
    ...createTestConfigReadMocks(mocks, "config"),
    readBestEffortConfig: mocks.bestEffortConfig,
  };
});
// mock-isolation: Skill CLI fixtures own agent and workspace selection without host configuration.
vi.mock("../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-scope.js")>()),
  listAgentIds: () => ["main"],
  resolveAgentIdByWorkspacePath: mocks.inferredAgent,
  resolveConfiguredAgentId: mocks.explicitAgent,
  resolveDefaultAgentId: mocks.defaultAgent,
  resolveAgentWorkspaceDir: mocks.workspace,
}));
// mock-isolation: Command fixtures own registry results and never download or install real skills.
vi.mock("../skills/lifecycle/clawhub.js", () => ({
  installSkillFromClawHub: mocks.install,
  updateSkillsFromClawHub: mocks.update,
  readTrackedClawHubSkillSlugs: mocks.tracked,
  readVerifiedClawHubSkillSourceUrl: () => undefined,
  resolveClawHubSkillVerificationTarget: mocks.target,
  verifySkillWithClawHub: mocks.verify,
}));
vi.mock("../infra/clawhub-skills.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/clawhub-skills.js")>()),
  fetchClawHubSkillCard: mocks.card,
}));
// mock-isolation: Exercise command routing without filesystem or network skill installation.
vi.mock("../skills/lifecycle/source-install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../skills/lifecycle/source-install.js")>()),
  installSkillFromSource: mocks.sourceInstall,
}));
vi.mock("../skills/discovery/status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../skills/discovery/status.js")>()),
  prepareWorkspaceSkillStatus: async (workspace: string, options?: unknown) => ({
    report: mocks.status(workspace, options),
    files: [],
  }),
}));
const { runtime, stdout, errors } = mocks;

function transportError(code = 1006) {
  return new GatewayTransportError({
    kind: "closed",
    code,
    reason: "unavailable",
    message: `gateway closed (${code}): unavailable`,
    connectionDetails: { url: "ws://127.0.0.1:18789", urlSource: "local loopback", message: "" },
  });
}
function primeVerification(overrides: Record<string, unknown> = {}) {
  mocks.verify.mockResolvedValue({
    ok: true,
    value: {
      ok: true,
      decision: "pass",
      ...overrides,
    },
  });
}
async function run(input: string | string[]) {
  const argv = typeof input === "string" ? input.split(" ") : input;
  const program = new Command().exitOverride();
  await registerSkillsCli(program);
  return await program.parseAsync(["skills", ...argv], { from: "user" });
}

async function expectFailure(argv: string | string[], message?: string) {
  await expect(run(argv)).rejects.toThrow("__exit__:1");
  if (message) {
    expect(errors).toContain(message);
  }
}
const expectUnused = (...functions: unknown[]) =>
  functions.forEach((fn) => expect(fn).not.toHaveBeenCalled());
function expectOptions(fn: unknown, options: Record<string, unknown>) {
  expect(fn).toHaveBeenCalledWith(expect.objectContaining(options));
}
function setUnreadySkill(overrides: Partial<SkillStatusEntry>) {
  const readiness = { eligible: false, modelVisible: false, commandVisible: false };
  const report = {
    ...mocks.report,
    skills: mocks.report.skills.map((skill) => ({ ...skill, ...readiness, ...overrides })),
  };
  mocks.status.mockReturnValue(report);
  return report;
}

function installedCalendar(targetDir = "/tmp/workspace/skills/calendar") {
  return { ok: true, slug: "calendar", version: "1.2.3", targetDir };
}

const systemAgentConfig = {
  agents: {
    ownership: "explicit",
    entries: { writer: {}, reader: {} },
    defaults: { systemAgent: { agentId: "reader" } },
  },
} as const;

describe("skills cli commands", () => {
  it("shows how to retry an empty lint path in terminal and JSON output", async () => {
    const message =
      "Project directory must not be empty. Pass a directory or omit it to check the agent workspace.";
    const argv = ["node", "openclaw", "skills", "lint", ""];
    const error = await run(["lint", ""]).catch((err: unknown) => err);
    expect(
      formatCliFailureLines({ title: "The CLI command failed.", error, argv, env: {} }),
    ).toEqual([message]);

    const jsonError = await run(["lint", "", "--json"]).catch((err: unknown) => err);
    expect(formatCliJsonFailure(jsonError, { argv: [...argv, "--json"], env: {} })).toEqual({
      ok: false,
      error: { type: "cli_error", message },
    });
  });

  it("reports the lint input to correct instead of suggesting Doctor", async () => {
    await withTestDir({ prefix: "skills-lint-" }, async (workspace) => {
      const missing = path.join(workspace, "missing");
      for (const [args, message] of [
        [[missing], `Cannot find the execution workspace directory: ${JSON.stringify(missing)}`],
        [["--agent", " "], "--agent must not be blank"],
      ] as const) {
        const argv = ["node", "openclaw", "skills", "lint", ...args];
        const error = await run(["lint", ...args]).catch((err: unknown) => err);
        expect
          .soft(formatCliFailureLines({ title: "The CLI command failed.", error, argv, env: {} }))
          .toEqual([message]);
      }
    });
  });

  it("lints the selected agent’s skills across non-Git source directories", async () => {
    await withTestDir({ prefix: "skills-lint-" }, async (workspace) => {
      const extra = path.join(workspace, "installed");
      const skillDir = path.join(extra, "sample");
      const peer = path.join(extra, "peer");
      const installed = path.join(workspace, "skills", "sample");
      const file = path.join(installed, "SKILL.md");
      mocks.workspace.mockReturnValue(workspace);
      const otherCheckout = path.join(workspace, "other-checkout");
      mocks.bestEffortConfig.mockReturnValue({
        agents: { entries: { reader: { skills: ["sample", "peer", "foreign"] } } },
        plugins: { enabled: false },
        skills: { load: { extraDirs: [extra], allowSymlinkTargets: [skillDir] } },
      });
      mocks.explicitAgent.mockReturnValue("reader");
      const bundled = path.join(otherCheckout, "skills");
      vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", bundled);
      await fs.mkdir(path.join(bundled, "foreign"), { recursive: true });
      await fs.writeFile(path.join(otherCheckout, "package.json"), '{"name":"openclaw"}');
      await fs.mkdir(path.join(otherCheckout, "src"));
      await fs.writeFile(path.join(otherCheckout, "src", "foreign.ts"), "");
      await fs.writeFile(
        path.join(bundled, "foreign", "SKILL.md"),
        "---\nname: foreign\ndescription: Foreign.\n---\nRead `src/foreign.ts`.",
      );
      await fs.mkdir(skillDir, { recursive: true });
      await fs.mkdir(path.dirname(installed), { recursive: true });
      await fs.symlink(skillDir, installed, "junction");
      await fs.writeFile(path.join(path.dirname(installed), "installed.md"), "");
      await fs.writeFile(path.join(skillDir, "guide"), "");
      await fs.writeFile(path.join(skillDir, "guide#v2.md"), "");
      await fs.writeFile(path.join(skillDir, "guide.md"), "# Guide\n\n## Setup\n");
      await fs.mkdir(path.join(skillDir, "directory.md"));
      await fs.mkdir(path.join(peer, "scripts"), { recursive: true });
      await fs.mkdir(path.join(workspace, "src"));
      await fs.writeFile(path.join(workspace, "src", "present.ts"), "");
      await fs.writeFile(path.join(peer, "scripts", "tool.rb"), "");
      await fs.writeFile(path.join(peer, "SKILL.md"), "---\nname: peer\ndescription: Peer.\n---\n");
      await fs.writeFile(
        file,
        [
          "---",
          "name: sample",
          "description: Sample.",
          "---",
          "Read [peer](../peer/SKILL.md), `src/present.ts`, and `peer`’s `scripts/tool.rb`.",
          "Use **that directory's** `scripts/external.py`. Inspect&#10;src/missing.ts.",
          "Read ./settings.json, `./helpers/check.sh`, and `src/foreign.ts`.",
          "[missing](../gone/SKILL.md)",
          "Generate the file at `./diagram.html` using `./scripts/render.py`.",
          "Config default: `./config/example.json`.",
          "Read [installed](../installed.md) and `{baseDir}/guide#v2.md`. Read `./guide#v2.md` in peer.",
          "Read [directory](directory.md). Read `referencez/gone.md`.",
          "[Examples](directory.md/#examples) [missing](gone/) [not a folder](SKILL.md/)",
          "![icon][assets]",
          "",
          "[assets]: directory.md/",
          "",
          "See [setup](./guide.md#setup), `./guide.md#setup`, and `{baseDir}/guide.md#setup`.",
          "Also see `./missing.md#setup`.",
          "Read `{baseDir}/guide#v3.md` and `./guide.md#v2.md`.",
        ].join("\r\n"),
      );
      await expectFailure(["lint", "--agent", "reader", "--json"]);
      expect(JSON.parse(stdout.join(""))).toEqual({
        skills: 3,
        findings: [
          { skill: "sample", file, line: 6, target: "src/missing.ts" },
          { skill: "sample", file, line: 7, target: "./settings.json" },
          { skill: "sample", file, line: 7, target: "./helpers/check.sh" },
          { skill: "sample", file, line: 7, target: "src/foreign.ts" },
          { skill: "sample", file, line: 8, target: "../gone/SKILL.md" },
          { skill: "sample", file, line: 9, target: "./scripts/render.py" },
          { skill: "sample", file, line: 12, target: "directory.md" },
          { skill: "sample", file, line: 13, target: "gone/" },
          { skill: "sample", file, line: 13, target: "SKILL.md/" },
          { skill: "sample", file, line: 16, target: "directory.md/" },
          { skill: "sample", file, line: 19, target: "./missing.md#setup" },
          { skill: "sample", file, line: 20, target: "{baseDir}/guide#v3.md" },
          { skill: "sample", file, line: 20, target: "./guide.md#v2.md" },
        ],
      });
    });
  });

  it.each(["check --json", "info calendar"])("keeps interrupted %s quiet", async (args) => {
    const work = new AsyncWorkScope();
    mocks.gateway.mockImplementation(async (options) => {
      work.beginClose();
      options.signal?.throwIfAborted();
      return mocks.report;
    });
    await work.run(() => run(args));
    expect([...stdout, ...errors]).toEqual([]);
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it.each([
    ["install skills-sh/invalid", "Invalid skills.sh skill reference: skills-sh/invalid", false],
    ["install . --global --agent main --json", "Use either --global or --agent, not both.", true],
    ["install . --json", "source install disabled in test", true],
    ["install blocked --json", "Blocked", true, 1],
    ["update", "Provide a skill slug or use --all.", false],
    ["update --json", "Provide a skill slug or use --all.", true],
    ["update calendar --all --json", "Use either a skill slug or --all.", true],
    ["verify weather --global --agent main", "Use either --global or --agent, not both.", true],
  ])("preserves terminal failures for %s", async (argv, message, json, installs = 0) => {
    setTty(true);
    mocks.install.mockResolvedValue({
      ok: false,
      code: "clawhub_download_blocked",
      warning: "Audit",
      error: "Blocked",
    });
    const exit = new ExitError(1);
    await runtime.exit.withImplementation(
      () => {
        throw exit;
      },
      () => expect(run(argv)).rejects.toBe(exit),
    );
    expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(errors).toEqual(json ? [] : [message]);
    expect(stdout).toEqual(
      json ? [JSON.stringify({ ok: false, error: { type: "cli_error", message } }, null, 2)] : [],
    );
    expectUnused(mocks.gateway, mocks.update, mocks.verify, mocks.target);
    expect(mocks.install).toHaveBeenCalledTimes(installs);
  });

  beforeEach(() => {
    stdout.length = 0;
    errors.length = 0;
    for (const mock of Object.values(mocks)) {
      if (vi.isMockFunction(mock)) {
        mock.mockReset();
      }
    }
    Object.values(runtime).forEach((mock) => mock.mockClear());
    vi.stubEnv("OPENCLAW_PROFILE", "");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", "");
    mocks.gateway.mockRejectedValue(transportError());
    mocks.install.mockResolvedValue({ ok: false, error: "install disabled in test" });
    mocks.sourceInstall.mockRejectedValue(new Error("source install disabled in test"));
    mocks.update.mockResolvedValue([]);
    mocks.tracked.mockResolvedValue([]);
    mocks.target.mockResolvedValue({ ok: true, slug: "agentreceipt", resolution: {} });
    primeVerification();
  });
  afterEach(() => {
    restoreTty();
    vi.unstubAllEnvs();
  });

  it("installs a versioned ClawHub skill globally with interactive confirmation", async () => {
    setTty(true);
    mocks.gateway.mockResolvedValue(mocks.report);
    mocks.install.mockResolvedValue(installedCalendar("/tmp/openclaw-config/skills/calendar"));
    await run("install calendar --version 1.2.3 --global --force-install");
    expectOptions(mocks.install, {
      workspaceDir: "/tmp/openclaw-config",
      slug: "calendar",
      version: "1.2.3",
      force: false,
      forceInstall: true,
      confirmInstall: expect.any(Function),
      onInstallPolicyWarning: expect.any(Function),
    });
    expect(mocks.workspace).not.toHaveBeenCalled();
    expect(runtime.log).toHaveBeenCalledWith(
      "Installed calendar@1.2.3 -> /tmp/openclaw-config/skills/calendar",
    );
    expectOptions(mocks.gateway, {
      method: "skills.status",
      params: { agentId: "main", refresh: true },
    });
  });
  it.each([
    [
      "skills-sh:openclaw/skills/weather --version 1.2.3",
      "--version is not supported for skills-sh references.",
    ],
    ["git:owner/tools --version 1.2.3", "--version is only supported for ClawHub skill installs."],
    [
      "./local-skill --force-install",
      "--force-install is only supported for ClawHub skill installs.",
    ],
  ])("rejects invalid install arguments: %s", async (args, error) => {
    await expectFailure(`install ${args}`, error);
    expectUnused(mocks.install, mocks.sourceInstall);
  });
  it.each([
    ["./local-skill", ""],
    ["git:owner/tools", "   "],
    ["@owner/calendar", ""],
  ])("rejects a blank --as before a forced install of %s", async (spec, alias) => {
    await expectFailure(["install", spec, "--as", alias, "--force"], "--as must not be blank");
    expectUnused(mocks.install, mocks.sourceInstall);
  });
  it.each([
    ["./local-skill", ""],
    ["@owner/calendar", "   "],
  ])("rejects a blank --version before a forced install of %s", async (spec, version) => {
    await expectFailure(
      ["install", spec, "--version", version, "--force"],
      "--version must not be blank",
    );
    expectUnused(mocks.install, mocks.sourceInstall);
  });
  it.each([
    ["@owner/calendar", "--version", ""],
    ["@owner/calendar", "--version", "   "],
    ["@owner/calendar", "--tag", ""],
    ["@owner/calendar", "--tag", "   "],
  ])("rejects a blank %s %s before verifying a skill", async (slug, flag, value) => {
    const expected =
      flag === "--version" ? "--version must not be blank" : "--tag must not be blank";
    await expectFailure(["verify", slug, flag, value]);
    expect(stdout.join("\n")).toContain(expected);
    expectUnused(mocks.target, mocks.verify);
  });

  it.each([
    ["git:owner/tools", "git"],
    [".", "path"],
    ["..", "path"],
  ])("installs %s under --as with noninteractive policy acknowledgement", async (spec, source) => {
    setTty(false);
    mocks.sourceInstall.mockResolvedValue({
      slug: "tools",
      source,
      targetDir: "/tmp/workspace/skills/tools",
    });
    await run(`install ${spec} --as tools --acknowledge-install-policy-warning`);
    expectOptions(mocks.sourceInstall, {
      workspaceDir: "/tmp/workspace",
      spec,
      slug: "tools",
      force: false,
      onInstallPolicyWarning: expect.any(Function),
    });
    expect(mocks.install).not.toHaveBeenCalled();
    expect(runtime.log).toHaveBeenCalledWith(
      `Installed tools from ${source} -> /tmp/workspace/skills/tools`,
    );
    expect(runtime.log).toHaveBeenCalledWith(
      expect.stringContaining("Skill files changed, but local Gateway refresh failed:"),
    );
    expect(runtime.exit).not.toHaveBeenCalled();
  });
  it("reports local and ClawHub installs as JSON without prompting", async () => {
    setTty(true);
    const local = { slug: "tools", source: "path", targetDir: "/tmp/workspace/skills/tools" };
    mocks.sourceInstall.mockResolvedValue(local);
    await run("--json install . --as tools");
    expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith({ ok: true, ...local });
    expect(mocks.sourceInstall.mock.calls[0]?.[0]).not.toHaveProperty("onInstallPolicyWarning");

    runtime.writeJson.mockClear();
    mocks.install.mockResolvedValue(installedCalendar());
    await run("install calendar --json");
    expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith(installedCalendar());
    const call = mocks.install.mock.calls[0]?.[0];
    expect(call?.confirmInstall).toBeUndefined();
    call?.logger?.info("Audit notice");
    expect(runtime.log).toHaveBeenCalledWith("Audit notice");
    expect(runtime.error).not.toHaveBeenCalled();
  });
  it("keeps a local install from refreshing a configured remote Gateway", async () => {
    mocks.config.mockReturnValue({ gateway: { mode: "remote" } });
    mocks.install.mockResolvedValue(installedCalendar());
    await run("install calendar");
    expect(mocks.gateway).not.toHaveBeenCalled();
    expect(runtime.log).toHaveBeenCalledWith(
      "Installed calendar@1.2.3 -> /tmp/workspace/skills/calendar",
    );
  });
  it("prints a blocked install failure when no trust warning was emitted", async () => {
    const error =
      'ClawHub blocked artifact download for "calendar@1.2.3"; install was not started.';
    mocks.install.mockResolvedValue({ ok: false, code: "clawhub_download_blocked", error });
    await expectFailure("install calendar", error);
  });
  it("handles JSON update reports, force hints, interrupts, and acknowledgements", async () => {
    const expectJson = (value: unknown) => {
      expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith(value);
      runtime.writeJson.mockClear();
    };
    await run("--json update --all");
    expectJson({ ok: true, results: [] });
    expectUnused(mocks.update, runtime.log);
    setTty(true);
    const forced = { ok: false, code: "force_required", error: "Local skill files changed." };
    mocks.tracked.mockResolvedValue(["calendar", "notes"]);
    mocks.update.mockResolvedValue([installedCalendar(), forced]);
    runtime.exit.mockImplementationOnce(() => {
      throw new ExitError(1);
    });
    await expect(run("update --all --json")).rejects.toMatchObject({ code: 1 });
    expect(mocks.update.mock.calls[0]?.[0]).not.toHaveProperty("onInstallPolicyWarning");
    expectJson({
      ok: false,
      results: [
        installedCalendar(),
        { ...forced, hint: expect.stringMatching(/--force.*discards local changes/) },
      ],
    });
    runtime.exit.mockClear();
    const scope = new AsyncWorkScope();
    mocks.update.mockImplementationOnce(async () => {
      scope.beginClose(new DOMException("interrupted", "AbortError"));
      return [installedCalendar()];
    });
    await scope.run(() => run("update --all --json"));
    expectJson({ ok: false, interrupted: true, results: [installedCalendar()] });
    expect(runtime.exit).not.toHaveBeenCalled();
    setTty(false);
    mocks.update.mockRejectedValue(new Error("Update failed"));
    await expectFailure("--json update calendar --acknowledge-install-policy-warning");
    expectOptions(mocks.update, { onInstallPolicyWarning: expect.any(Function) });
    expectJson({ ok: false, error: { type: "cli_error", message: "Update failed" } });
  });
  it("updates tracked skills with the requested force options", async () => {
    mocks.tracked.mockResolvedValue(["calendar"]);
    mocks.update.mockResolvedValue([
      { ...installedCalendar(), previousVersion: "1.2.2", changed: true },
    ]);
    await run("update --all --force --force-install");
    expectOptions(mocks.update, {
      workspaceDir: "/tmp/workspace",
      force: true,
      forceInstall: true,
    });
    expect(runtime.log).toHaveBeenCalledWith("Updated calendar: 1.2.2 -> 1.2.3");
    expect(errors).toEqual([]);
  });
  it("refreshes the Gateway after reinstalling the same skill version", async () => {
    mocks.update.mockResolvedValue([
      { ...installedCalendar(), previousVersion: "1.2.3", changed: false },
    ]);
    mocks.gateway.mockResolvedValue(mocks.report);
    await run("update @owner/calendar --force");
    expectOptions(mocks.gateway, {
      method: "skills.status",
      params: { agentId: "main", refresh: true },
    });
    expect(runtime.log).toHaveBeenCalledWith("Reinstalled calendar@1.2.3");
  });
  it("does not bootstrap configured skills during update all", async () => {
    mocks.config.mockReturnValueOnce({ agents: { defaults: { skills: ["apple-notes"] } } });
    await run("update --all");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(runtime.log).toHaveBeenCalledWith("No tracked ClawHub skills to update.");
    expect(errors).toEqual([]);
  });
  it.each([
    [
      "force_required",
      "Local skill files changed.",
      "Local skill files changed. Re-run with --force to update it anyway.",
    ],
    [
      undefined,
      "blocked by install policy: calendar is not approved",
      "blocked by install policy: calendar is not approved",
    ],
  ])("exits nonzero for update failure %s", async (code, error, expected) => {
    mocks.tracked.mockResolvedValue(["calendar"]);
    mocks.update.mockResolvedValue([{ ok: false, code, error }]);
    await expectFailure("update calendar", expected);
    expect(runtime.log).not.toHaveBeenCalled();
  });

  it.each([
    [{ available: false }, "Skill Card is not available."],
    [null, "ClawHub verification response did not include a Skill Card URL."],
    [{ available: true }, "ClawHub verification response did not include a Skill Card URL."],
  ])("rejects verified Skill Card metadata %s", async (card, error) => {
    primeVerification({ card });
    await expectFailure("verify agentreceipt --card", error);
    expectUnused(mocks.card, runtime.writeJson);
  });
  it.each([
    { label: "unknown decision", ok: true, decision: "quarantined" },
    { label: "non-boolean ok", ok: "false", decision: "pass" },
  ])("fails closed for verification envelopes with $label", async ({ ok, decision }) => {
    primeVerification({ ok, decision });
    await expectFailure("verify agentreceipt");
    expect(JSON.parse(stdout.at(-1) ?? "{}")).toMatchObject({ ok, decision });
    expect(errors).toEqual([]);
  });
  it.each([
    { label: "default", argv: ["--json"] },
    { label: "check", argv: ["check", "--json"] },
  ])("writes $label JSON from the selected workspace to stdout", async ({ label, argv }) => {
    mocks.config.mockRejectedValue(new Error("Invalid config: unrelated setting"));
    mocks.inferredAgent.mockReturnValue("main");
    mocks.workspace.mockImplementation((_config, id) => `/tmp/workspace-${id}`);
    await run(argv);
    expect(mocks.status).toHaveBeenCalledWith(
      "/tmp/workspace-main",
      expect.objectContaining({ config: {} }),
    );
    expect(runtime.writeStdout).toHaveBeenCalledOnce();
    expectUnused(mocks.explicitAgent, runtime.writeJson, runtime.log, runtime.exit);
    expect(errors).toEqual([]);
    const payload = JSON.parse(stdout[0] ?? "{}");
    if (label === "check") {
      expect(payload.summary).toMatchObject({ total: 1, eligible: 1 });
    } else {
      expect(payload.skills).toHaveLength(1);
      expect(payload.skills[0].name).toBe("calendar");
    }
  });
  it.each([false, true])("exits nonzero for missing skill info (JSON: %s)", async (json) => {
    await expectFailure(["info", "missing-skill", ...(json ? ["--json"] : [])]);
    const error = { type: "cli_error", message: 'Skill "missing-skill" not found.' };
    expect(stdout).toEqual([
      json
        ? JSON.stringify({ ok: false, error, skill: "missing-skill" }, null, 2)
        : 'Skill "missing-skill" not found. Run `openclaw skills list` to see available skills.\n\nTip: use `openclaw skills search`, `openclaw skills install`, and `openclaw skills update` for ClawHub-backed skills.',
    ]);
    expect(errors).toEqual([]);
    expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
  });
  it("renders sanitized colored skill names with normalized and fallback emoji", async () => {
    setTty(false);
    vi.stubEnv("TERM", "dumb");
    const baseSkill = mocks.report.skills[0]!;
    mocks.gateway.mockResolvedValue({
      ...mocks.report,
      skills: [
        { ...baseSkill, name: "\u001b[31mcalendar\u001b[0m\u009f", emoji: "🎛\uFE0E" },
        { ...baseSkill, name: "plain", emoji: undefined },
      ],
    });
    using _ = vi.spyOn(theme, "command").mockImplementation(new Chalk({ level: 1 }).cyan);

    await run("list");
    expect(stdout).toHaveLength(1);
    expect(stdout[0]).toContain("🎛\uFE0F \u001b[36mcalendar\u001b[39m");
    expect(stdout[0]).toContain("\u001b[36mplain\u001b[39m");
    expect(stdout[0]).not.toContain("\u009f");
    expect(stdout[0]).not.toContain("📦");
  });
  it.each([
    ["weather", "skills.entries.weather.apiKey"],
    ["acme.weather", `'skills.entries["acme.weather"].apiKey'`],
  ])("prints a copyable API-key setup path for %s", async (skillKey, configPath) => {
    setUnreadySkill({
      skillKey,
      missing: { ...mocks.report.skills[0]!.missing, env: ["CALENDAR_API_KEY"] },
    });
    await run("info calendar");
    expect(stdout).toHaveLength(1);
    expect(stdout[0]).toContain(`Save via CLI: openclaw config set ${configPath} YOUR_KEY`);
  });
  it("renders one status per alternative group", async () => {
    const report = setUnreadySkill({
      requirements: {
        bins: ["present-bin", "missing-bin"],
        anyBins: ["node", "missing-runtime"],
        env: ["PRESENT_ENV", "MISSING_ENV"],
        config: ["present.config", "missing.config"],
        os: ["linux", "darwin"],
      },
      missing: {
        bins: ["missing-bin"],
        anyBins: [],
        env: ["MISSING_ENV"],
        config: ["missing.config"],
        os: [],
      },
    });
    await run("info calendar");
    expect(stdout).toHaveLength(1);
    expect(stdout[0]).toContain("Any binaries: ✓ (any of: node, missing-runtime)");
    expect(stdout[0]).toContain(`OS: ✓ (linux, darwin)`);
    expect(stdout[0]).toContain("Binaries: ✓ present-bin, ✗ missing-bin");
    expect(stdout[0]).toContain("Environment: ✓ PRESENT_ENV, ✗ MISSING_ENV");
    expect(stdout[0]).toContain("Config: ✓ present.config, ✗ missing.config");
    await run("info calendar --json");
    expect(stdout[1]).toBe(JSON.stringify(report.skills[0], null, 2));
  });

  it.each(["--json", "list", "info calendar", "check"])(
    "requests the system agent's inventory from a neutral cwd (%s)",
    async (argv) => {
      mocks.bestEffortConfig.mockReturnValue(systemAgentConfig);
      mocks.gateway.mockResolvedValue(mocks.report);
      await run(argv);
      expectOptions(mocks.gateway, { method: "skills.status", params: { agentId: "reader" } });
    },
  );
  it.each(["install calendar", "update calendar", "verify calendar"])(
    "still requires a workspace owner for %s from a neutral cwd",
    async (argv) => {
      mocks.config.mockReturnValue(systemAgentConfig);
      mocks.defaultAgent.mockImplementation((_config, context) =>
        resolveDefaultAgentId(systemAgentConfig, context),
      );
      await expectFailure(argv);
      expect([...errors, ...stdout].join("\n")).toContain("Pass --agent <id>.");
      expectUnused(mocks.install, mocks.update, mocks.target, mocks.verify);
    },
  );
  it("uses Gateway skills.status for a canonical --agent instead of local status", async () => {
    mocks.explicitAgent.mockImplementation((_config, agent) =>
      resolveConfiguredAgentId({ agents: { entries: { main: {}, writer: {} } } }, agent),
    );
    mocks.gateway.mockResolvedValue({
      ...mocks.report,
      agentId: "writer",
      workspaceDir: "/gateway/workspace-writer",
    });
    await run(["check", "--agent", " Writer ", "--json"]);
    expect(mocks.explicitAgent).toHaveBeenCalledWith({}, "writer");
    expectOptions(mocks.gateway, { method: "skills.status", params: { agentId: "writer" } });
    expect(JSON.parse(stdout.at(-1) ?? "{}")).toMatchObject({
      workspaceDir: "/gateway/workspace-writer",
      eligible: ["calendar"],
      missingRequirements: [],
    });
  });
  it.each([
    ["list --agent research --json", { agentId: "research" }],
    ["list --json", {}],
  ] as const)("lets the remote Gateway select its inventory: %s", async (argv, params) => {
    const config = { gateway: { mode: "remote" }, agents: { entries: { client: {} } } } as const;
    mocks.bestEffortConfig.mockReturnValue(config);
    mocks.explicitAgent.mockImplementation((_config, id) => resolveConfiguredAgentId(config, id));
    mocks.gateway.mockResolvedValue({ ...mocks.report, workspaceDir: "/gateway/research" });

    await run(argv);

    expectOptions(mocks.gateway, { method: "skills.status", params });
    expect(JSON.parse(stdout.at(-1) ?? "{}").workspaceDir).toBe("/gateway/research");
  });
  it("lists Gateway skills without reading newer local plugin metadata", async () => {
    await withOpenClawTestState({ label: "skills-gateway-newer-schema" }, async (state) => {
      await state.writeConfig({
        gateway: { mode: "local", auth: { mode: "token", token: "test-token" } },
        agents: { ownership: "explicit", entries: { main: { workspace: state.workspaceDir } } },
        models: {
          providers: {
            example: { baseUrl: "https://example.invalid/v1", models: [] },
          },
        },
      });
      const databasePath = resolveOpenClawStateSqlitePath(state.env);
      await fs.mkdir(path.dirname(databasePath), { recursive: true });
      {
        using database = new DatabaseSync(databasePath);
        database.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION + 2}`);
      }
      const before = await fs.readFile(databasePath);
      const { readBestEffortConfig } =
        await vi.importActual<typeof import("../config/config.js")>("../config/config.js");
      mocks.bestEffortConfig.mockImplementation(readBestEffortConfig);
      mocks.gateway.mockResolvedValue({ ...mocks.report, workspaceDir: "/gateway/inventory" });

      await run("list --json");

      expect(JSON.parse(stdout.at(-1) ?? "{}")).toMatchObject({
        workspaceDir: "/gateway/inventory",
        skills: [{ name: "calendar" }],
      });
      expectOptions(mocks.gateway, { method: "skills.status", params: { agentId: "main" } });
      expect(mocks.status).not.toHaveBeenCalled();
      expect(await fs.readFile(databasePath)).toEqual(before);
    });
  });
  it.each([
    [new Error("Gateway not reachable: ws://127.0.0.1:9"), false, true],
    [
      new GatewayClientRequestError({
        code: "INVALID_REQUEST",
        message: 'invalid skills.status params: unknown agent id "retired"',
      }),
      false,
      false,
    ],
    [transportError(1008), true, false],
  ] as const)(
    "never replaces failed Gateway data with local skills: %s",
    async (error, root, remote) => {
      if (remote) {
        mocks.bestEffortConfig.mockReturnValue({
          gateway: { mode: "remote", remote: { url: "ws://127.0.0.1:9" } },
        });
      }
      mocks.gateway.mockRejectedValue(error);
      const command = run("list --json");
      if (root) {
        await expect(command).rejects.toBe(error);
        expect(errors).toEqual([]);
      } else {
        await expect(command).rejects.toThrow("__exit__:1");
        expect(errors).toEqual([error.message]);
      }
      expect(stdout).toEqual([]);
      expect(mocks.status).not.toHaveBeenCalled();
    },
  );
  it("rejects an unknown agent before resolving a skills workspace", async () => {
    mocks.explicitAgent.mockImplementation((_config, agent) =>
      resolveConfiguredAgentId({ agents: { entries: { main: {}, writer: {} } } }, agent),
    );
    await expectFailure("list --agent nope-agent");
    expect(errors).toEqual([
      'Unknown agent id "nope-agent". Run openclaw agents list to see configured agents.',
    ]);
    expect(mocks.workspace).not.toHaveBeenCalled();
  });
  it("redacts secrets from rendered skills CLI errors", async () => {
    const secret = "sk-abcdefghijklmnopqrstuv";
    mocks.defaultAgent.mockImplementationOnce(() => {
      throw new Error(`Skill lookup failed with token=${secret}`);
    });
    await expectFailure("list");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Skill lookup failed");
    expect(errors[0]).not.toContain(secret);
  });

  const INVALID_SKILLS_STATUS_REPLY =
    "Gateway skills.status reply did not include a valid skills report. Try again, or contact the Gateway admin if the problem persists.";
  const malformedReplies = [
    null,
    undefined,
    {},
    [],
    "report",
    { ...mocks.report, skills: "stale" },
    { ...mocks.report, workspaceDir: 42 },
    { ...mocks.report, managedSkillsDir: null },
    { ...mocks.report, skills: [null] },
    { ...mocks.report, skills: [{ ...mocks.report.skills[0], missing: null }] },
    { ...mocks.report, skills: [{ ...mocks.report.skills[0], install: "stale" }] },
    { ...mocks.report, skills: [{ ...mocks.report.skills[0], eligible: "yes" }] },
  ];
  it.each([["list"], ["list", "--json"], ["check", "--json"], ["info", "calendar"]])(
    "rejects malformed skills.status replies before rendering: %s",
    async (...argv) => {
      for (const reply of malformedReplies) {
        mocks.gateway.mockReset();
        mocks.gateway.mockResolvedValue(reply);
        const error = await run(argv).catch((err: unknown) => err);
        expect(error).toMatchObject({
          name: "ExpectedCliError",
          message: INVALID_SKILLS_STATUS_REPLY,
          humanOutput: INVALID_SKILLS_STATUS_REPLY,
          machineOutput: INVALID_SKILLS_STATUS_REPLY,
        });
        expect(stdout).toEqual([]);
        expect(errors).toEqual([]);
      }
    },
  );
  it("preserves a valid empty skills.status report", async () => {
    mocks.gateway.mockResolvedValue({
      workspaceDir: "/tmp/workspace",
      managedSkillsDir: "/tmp/workspace/skills",
      skills: [],
    });
    await run(["list", "--json"]);
    expect(JSON.parse(stdout.at(-1) ?? "{}")).toEqual({
      workspaceDir: "/tmp/workspace",
      managedSkillsDir: "/tmp/workspace/skills",
      skills: [],
    });
  });
});
