import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onAgentEvent } from "../infra/agent-events.js";
import { loadExecApprovals } from "../infra/exec-approvals-store.js";
import { saveExecApprovals } from "../infra/exec-approvals-store.test-support.js";
import type { ExecAutoReviewer } from "../infra/exec-auto-review.js";
import { buildCwdBoundHashedArgPattern } from "../infra/exec-command-resolution.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import * as mutableFilePolicy from "../infra/system-run-mutable-file-policy.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import type { ProcessSupervisor } from "../process/supervisor/types.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { wrapToolWithAbortSignal } from "./agent-tools.abort.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import * as hostShared from "./bash-tools.exec-host-shared.js";
import * as hostSpawn from "./bash-tools.exec-host-spawn.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { runtimeManagedRun } from "./bash-tools.exec-runtime.test-support.js";
import {
  endLoopbackToolWaitsUntilRead,
  runLoopbackTool,
} from "./cli-runner/loopback-tool-interruption.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";
import { collectToolAuditEvents } from "./tool-attempt-events.test-support.js";
import { callGatewayTool } from "./tools/gateway.js";

const spawn = vi.hoisted(() => vi.fn<ProcessSupervisor["spawn"]>());
const autoReviewer = vi.fn<ExecAutoReviewer>();
vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({ spawn }),
}));
vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

describe.skipIf(process.platform === "win32")("gateway dispatch executable binding", () => {
  let root: string;
  let binDir: string;

  beforeEach(() => {
    vi.stubEnv("BASH_ENV", undefined);
    vi.stubEnv("ENV", undefined);
    root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-dispatch-binding-"));
    binDir = path.join(root, "bin");
    fs.mkdirSync(binDir);
    for (const name of ["HOME", "USERPROFILE", "OPENCLAW_HOME"]) {
      vi.stubEnv(name, root);
    }
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("PATH", `${binDir}:/usr/bin:/bin`);
    vi.stubEnv("SHELL", "/bin/sh");
    resetProcessRegistryForTests();
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
      agents: {},
    });
    vi.mocked(callGatewayTool).mockReset();
    autoReviewer.mockReset().mockResolvedValue({
      decision: "allow-once",
      risk: "low",
      rationale: "list fixture files",
    });
    spawn.mockReset().mockImplementation(async (input) => runtimeManagedRun(input));
  });

  afterEach(async () => {
    try {
      resetProcessRegistryForTests();
      // Registry retirement can still read plugin metadata from this fixture's state database.
      await clearActivePluginRegistry();
      await closeStateDatabaseForTest();
    } finally {
      vi.unstubAllEnvs();
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  function makeTool(mode: "auto" | "ask") {
    return createExecTool({
      agentId: "main",
      host: "gateway",
      mode,
      safeBins: [],
      autoReviewer,
      cwd: root,
      pathPrepend: [binDir, "/usr/bin", "/bin"],
      runId: "dispatch-binding-run",
      sessionId: "dispatch-session",
      messageProvider: "webchat",
    });
  }

  it.each([
    ["bash.exe", "allowlist"],
    ["sh.exe", "allowlist"],
    ["report.exe", "allowlist"],
    ["timeout.exe", "allowlist"],
    ["bash.exe", "full"],
    ["timeout.exe", "full"],
  ] as const)(
    "keeps first Windows consent bound to the selected %s transport under %s",
    async (name, security) => {
      const cwd = fs.realpathSync(root);
      const program = path.join(cwd, "bin", name);
      const script = "./job.sh";
      fs.writeFileSync(program, "", { mode: 0o755 });
      fs.writeFileSync(path.join(cwd, script), "# inert");
      const shell = path.join(cwd, "bin", "bash.exe");
      if (name === "timeout.exe") {
        fs.writeFileSync(shell, "", { mode: 0o755 });
      }
      const command =
        name === "timeout.exe"
          ? `${program} 5 ${shell} ${script} ok " " ""`
          : `${program} ${script} ok ""`;
      const ask = security === "full" ? "always" : "on-miss";
      saveExecApprovals({
        version: 1,
        defaults: { security, ask, askFallback: "deny" },
        agents: {},
      });
      const tool = createExecTool({
        agentId: "main",
        host: "gateway",
        security,
        ask,
        cwd,
        safeBins: [],
        messageProvider: "webchat",
      });
      await withMockedPlatform("win32", async () => {
        vi.mocked(callGatewayTool).mockResolvedValue({ decision: "deny" });
        expect((await tool.execute("deny", { command })).details.status).toBe("failed");
        expect(spawn).not.toHaveBeenCalled();
        vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
        expect((await tool.execute("allow", { command })).details.status).toBe("completed");
      });
      expect(spawn).toHaveBeenCalledOnce();
      const input = spawn.mock.calls[0]?.[0];
      expect(input && "argv" in input ? input.argv.at(-1) : undefined).toBe(
        name === "report.exe"
          ? command
          : name === "timeout.exe"
            ? `$PSNativeCommandArgumentPassing='Legacy'; & ${program} --% "5" "${shell}" "${script}" "ok" " " ""`
            : `$PSNativeCommandArgumentPassing='Legacy'; & ${program} --% "${script}" "ok" ""`,
      );
    },
  );

  it("refuses a Windows Bash script with an ambiguous mount path before approval", async () => {
    const cwd = fs.realpathSync(root);
    const shell = path.join(cwd, "bin", "bash.exe");
    const script = path.join(cwd, "job.sh");
    fs.writeFileSync(shell, "", { mode: 0o755 });
    fs.writeFileSync(script, "# inert");
    const tool = makeTool("ask");
    await withMockedPlatform("win32", async () => {
      vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
      const result = await tool.execute("mount", { command: `${shell} ${script} ok ""` });
      expect(result.details).toMatchObject({ status: "failed", code: "SYSTEM_RUN_DENIED" });
      expect(callGatewayTool).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  it.each(["bash.exe", "sh.exe"])(
    "refuses a Windows %s launcher hidden by path normalization before consent",
    async (name) => {
      const cwd = fs.realpathSync(root);
      const requested = path.join(cwd, "requested");
      fs.mkdirSync(requested);
      const shell = path.join(cwd, "bin", name);
      fs.writeFileSync(shell, "", { mode: 0o755 });
      for (const dir of [cwd, requested]) {
        fs.writeFileSync(path.join(dir, "job.sh"), "# inert");
      }
      saveExecApprovals({
        version: 1,
        defaults: { security: "full", ask: "always", askFallback: "deny" },
        agents: {},
      });
      const tool = createExecTool({
        agentId: "main",
        host: "gateway",
        security: "full",
        ask: "always",
        cwd,
        safeBins: [],
        messageProvider: "webchat",
      });
      await withMockedPlatform("win32", async () => {
        vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
        for (const command of [
          `${shell}/. ./job.sh blue`,
          `pwsh -NoProfile -WorkingDirectory ${requested} -Command '${shell}/. ./job.sh blue'`,
        ]) {
          const result = await tool.execute("normalized-shell", { command });
          expect(result.details).toMatchObject({ status: "failed", code: "SYSTEM_RUN_DENIED" });
          expect(callGatewayTool).not.toHaveBeenCalled();
          expect(spawn).not.toHaveBeenCalled();
          expect(result.content[0]).toMatchObject({
            text: expect.stringMatching(
              /No approval request was created.*bash\.exe.*sh\.exe.*directly by name.*workdir/,
            ),
          });
        }
      });
    },
  );

  it.each(["cmd.exe", "pwsh.exe"])(
    "keeps opaque program review required when %s resolves to Windows Bash",
    async (name) => {
      const cwd = fs.realpathSync(root);
      const shell = path.join(cwd, "bin", "bash.exe");
      const alias = path.join(cwd, "bin", name);
      fs.writeFileSync(shell, "", { mode: 0o755 });
      fs.symlinkSync(shell, alias);
      fs.writeFileSync(path.join(cwd, "job.mjs"), "");
      fs.writeFileSync(path.join(cwd, "other.mjs"), "");
      saveExecApprovals({
        version: 1,
        defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
        agents: { main: { allowlist: [{ pattern: "*" }] } },
      });
      const tool = createExecTool({
        agentId: "main",
        host: "gateway",
        security: "allowlist",
        ask: "on-miss",
        cwd,
        safeBins: [],
        messageProvider: "webchat",
      });
      await withMockedPlatform("win32", async () => {
        vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
        const result = await tool.execute("opaque-shell", {
          command: `${alias} -c 'node ./job.mjs' ./other.mjs`,
        });
        expect(result.details).toMatchObject({ status: "failed", code: "SYSTEM_RUN_DENIED" });
        expect(callGatewayTool).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
      });
    },
  );

  it("rejects an ambiguous Windows PowerShell script before requesting approval", async () => {
    const shell = path.join(binDir, "pwsh.exe");
    const script = path.join(root, "approved.ps1");
    fs.writeFileSync(shell, "", { mode: 0o755 });
    fs.writeFileSync(path.join(root, "-alternate.ps1"), "'alternate'");
    fs.writeFileSync(script, "'approved'");
    const tool = makeTool("ask");
    const run = (options: string) =>
      tool.execute("file", {
        command: `& "${shell}" -NoProfile ${options} -File ./approved.ps1 blue`,
      });
    await withMockedPlatform("win32", async () => {
      vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
      const ambiguous = await run("-alternate.ps1");
      expect(ambiguous.details).toMatchObject({ status: "failed", code: "SYSTEM_RUN_DENIED" });
      expect(callGatewayTool).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();

      vi.mocked(callGatewayTool).mockImplementationOnce(async () => {
        fs.writeFileSync(script, "'changed'");
        return { decision: "allow-once" };
      });
      const changed = await run("-NonInteractive");
      expect(changed.content[0]).toMatchObject({
        text: expect.stringContaining("approval script operand changed before execution"),
      });
      expect(spawn).not.toHaveBeenCalled();
      fs.writeFileSync(script, "'approved'");
      expect((await run("-NonInteractive")).details.status).toBe("completed");
      expect(spawn).toHaveBeenCalledOnce();
    });
  });

  it("runs only the enforced script after a full-policy timeout falls back to the allowlist", async () => {
    const cwd = fs.realpathSync(root);
    const script = path.join(cwd, "job.sh");
    const shell = path.join(binDir, "sh");
    fs.symlinkSync("/bin/sh", shell);
    fs.writeFileSync(script, "# inert");
    fs.writeFileSync(path.join(cwd, "nice"), "# inert", { mode: 0o755 });
    saveExecApprovals({
      version: 1,
      defaults: { security: "full", ask: "always", askFallback: "allowlist" },
      agents: { main: { allowlist: [{ pattern: script, argPattern: "^report$" }] } },
    });
    vi.mocked(callGatewayTool).mockImplementation(async (method) =>
      method === "exec.approval.request"
        ? { status: "accepted", id: "timeout" }
        : { decision: null },
    );
    const tool = createExecTool({
      agentId: "main",
      host: "gateway",
      security: "full",
      ask: "always",
      cwd,
      safeBins: [],
      messageProvider: "webchat",
    });
    const run = (arg: string) => tool.execute(arg, { command: `./nice ./bin/sh ./job.sh ${arg}` });
    expect((await run("changed")).details.status).toBe("failed");
    expect(spawn).not.toHaveBeenCalled();
    expect((await run("report")).details.status).toBe("completed");
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[0].env?.OPENCLAW_EXEC_SCRIPT).toBe(
      `${fs.realpathSync(shell)} ./job.sh report`,
    );
  });

  it("checks quoted arguments using the shell selected for dispatch", async () => {
    const program = path.join(binDir, "itemtool");
    fs.writeFileSync(program, "", { mode: 0o755 });
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
      agents: { main: { allowlist: [{ pattern: program, argPattern: "^apple$" }] } },
    });
    const tool = createExecTool({ agentId: "main", host: "gateway", mode: "allowlist", cwd: root });
    const command = program + " \"app\"$'le'";
    vi.stubEnv("SHELL", "/bin/dash");
    await expect(tool.execute("dash", { command })).rejects.toThrow("allowlist miss");
    expect(spawn).not.toHaveBeenCalled();
    vi.stubEnv("SHELL", "/bin/bash");
    const approved = await tool.execute("bash", { command });
    expect(approved.details).toMatchObject({ status: "completed" });
    expect(spawn).toHaveBeenCalledOnce();
  });

  it.each([
    "python3 -I --version",
    "python3 -m pip --version",
    "env python3 -I --version",
    "env python3 -m pip --version",
  ])("keeps login approval for %s without a script operand", async (payload) => {
    const command = `/bin/bash -lc '${payload}'`;
    const tool = makeTool("ask");
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "deny" });
    expect((await tool.execute("deny", { command })).details.status).toBe("failed");
    expect(vi.mocked(callGatewayTool).mock.calls.map(([method]) => method)).toContain(
      "exec.approval.request",
    );
    expect(spawn).not.toHaveBeenCalled();
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
    expect((await tool.execute("allow", { command })).details.status).toBe("completed");
    expect(spawn).toHaveBeenCalledOnce();
  });

  function customShell(command = "/usr/bin/printf blue", name = "bash") {
    const cwd = fs.realpathSync(root);
    const shell = path.join(cwd, "bin", name);
    fs.writeFileSync(shell, "", { mode: 0o755 });
    vi.stubEnv("SHELL", shell);
    return { cwd, shell, command, argv: [shell, "--noprofile", "--norc", "-c", command] };
  }

  function expectBashLaunch(shell: string, command: string, cwd: string, managed = false) {
    const input = spawn.mock.calls[0]?.[0];
    const noScript = expect.not.stringContaining(command);
    const wrapper = managed ? ["/bin/sh", "-c", noScript, "openclaw-github-exec"] : [];
    expect(input).toMatchObject({
      cwd,
      argv: [...wrapper, shell, "--noprofile", "--norc", "-c", noScript],
    });
    expect(input?.env?.OPENCLAW_EXEC_SCRIPT).toBe(command);
  }

  it.each([
    ["tcsh", "python3 -c 'print(1)'"],
    ["bash", 'handler="node -p 17"; trap "$handler" EXIT'],
  ])(
    "keeps strict review active for the requested command under private %s",
    async (name, command) => {
      const { cwd } = customShell(command, name);
      saveExecApprovals({
        version: 1,
        defaults: { security: "full", ask: "off", askFallback: "deny" },
      });
      const exec = createExecTool({
        host: "gateway",
        mode: "full",
        strictInlineEval: true,
        nonInteractiveApproval: true,
        cwd,
      });
      expect((await exec.execute("inline", { command })).details).toMatchObject({
        status: "failed",
        failureKind: "approval_required",
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(
        (await exec.execute("literal", { command: "/usr/bin/printf blue" })).details.status,
      ).toBe("completed");
      expect(spawn).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "excludes command-only grants for a custom shell (timeout=%s)",
    async (timeout) => {
      const { cwd, command, shell, argv } = customShell();
      const security = timeout ? "full" : "allowlist";
      const ask = timeout ? "always" : "off";
      const exact = {
        pattern: shell,
        argPattern: buildCwdBoundHashedArgPattern(argv, cwd, process.platform, "shell"),
        source: "allow-always" as const,
      };
      const digest = crypto.createHash("sha256").update(command).digest("hex").slice(0, 16);
      const marker = { pattern: `=command:${digest}`, source: "allow-always" as const };
      saveExecApprovals({
        version: 1,
        defaults: { security, ask, askFallback: "allowlist" },
        agents: { main: { allowlist: [marker, exact] } },
      });
      const run = (dir: string) =>
        createExecTool({
          agentId: "main",
          host: "gateway",
          cwd: dir,
          security,
          ask,
          safeBins: [],
          messageProvider: "webchat",
        }).execute("marker", { command });
      vi.mocked(callGatewayTool).mockResolvedValue({ decision: null });
      await expect(run(binDir)).rejects.toThrow(/denied|allowlist miss/i);
      expect(spawn).not.toHaveBeenCalled();
      expect((await run(cwd)).details.status).toBe("completed");
      expect(spawn).toHaveBeenCalledOnce();
      expectBashLaunch(shell, command, cwd);
      expect(callGatewayTool).toHaveBeenCalledTimes(timeout ? 2 : 0);
    },
  );

  it("keeps a one-time approved script out of the custom shell's arguments", async () => {
    const { shell, command } = customShell();
    const tool = makeTool("ask");
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "deny" });
    expect((await tool.execute("deny", { command })).details.status).toBe("failed");
    expect(vi.mocked(callGatewayTool).mock.calls.map(([method]) => method)).toContain(
      "exec.approval.request",
    );
    expect(spawn).not.toHaveBeenCalled();
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
    expect((await tool.execute("allow", { command })).details.status).toBe("completed");
    expect(spawn).toHaveBeenCalledOnce();
    expectBashLaunch(shell, command, root);
  });

  it.each([
    ["shell", false],
    ["working directory", false],
    ["shell", true],
    ["working directory", true],
  ] as const)(
    "explains approved %s drift without dispatch (deferred=%s)",
    async (target, deferred) => {
      const { cwd, command } = customShell();
      const recordDeferredOutcome = vi.fn(async () => {});
      using followup = vi
        .spyOn(hostShared, "sendExecApprovalFollowupResult")
        .mockResolvedValue(undefined);
      const prepare = hostSpawn.prepareHostExecSpawn;
      using prepareSpy = vi.spyOn(hostSpawn, "prepareHostExecSpawn");
      vi.mocked(callGatewayTool).mockImplementationOnce(async () => {
        if (target === "shell") {
          vi.stubEnv("SHELL", "/bin/bash");
        } else {
          prepareSpy.mockImplementationOnce(async (params) => ({
            ...(await prepare(params)),
            cwd: binDir,
          }));
        }
        return { decision: "allow-once" };
      });
      const result = await createExecTool({
        agentId: "main",
        host: "gateway",
        mode: "ask",
        cwd,
        messageProvider: "webchat",
        approvalFollowupMode: deferred ? "agent" : undefined,
        admitShellCall: async (callId) => ({
          callId,
          key: "test",
          runId: "run",
          recordDeferredOutcome,
        }),
      }).execute("changed", { command });
      if (deferred) {
        expect(result.details.status).toBe("approval-pending");
        await vi.waitFor(() => expect(followup).toHaveBeenCalledOnce());
        expect(recordDeferredOutcome).toHaveBeenCalledExactlyOnceWith({ kind: "not-dispatched" });
      } else {
        expect(result.details).toMatchObject({
          status: "failed",
          code: "SYSTEM_RUN_DENIED",
          reason: "not-dispatched",
        });
      }
      const content = result.content[0];
      const text = deferred
        ? followup.mock.calls[0]?.[1]
        : content?.type === "text"
          ? content.text
          : undefined;
      expect(text).toContain("approved " + target + " changed");
      expect(text).toContain("submit again for approval");
      expect(text).not.toContain(command);
      expect(text).not.toContain(cwd);
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("launches exactly the custom shell invocation authorized for this directory", async () => {
    const { cwd, shell, command, argv } = customShell();
    const tool = createExecTool({
      agentId: "main",
      host: "gateway",
      mode: "allowlist",
      cwd,
      safeBins: [],
    });
    const authorize = (invocation: string[]) => {
      const rule = {
        pattern: invocation[0]!,
        source: "allow-always" as const,
        argPattern: buildCwdBoundHashedArgPattern(
          invocation,
          cwd,
          process.platform,
          invocation[0] === shell ? "shell" : "command",
        ),
      };
      saveExecApprovals({
        version: 1,
        defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
        agents: { main: { allowlist: [rule] } },
      });
    };
    authorize(["/usr/bin/printf", "blue"]);
    await expect(tool.execute("inner", { command })).rejects.toThrow("allowlist miss");
    authorize(argv);
    await expect(tool.execute("changed", { command: "/usr/bin/printf grey" })).rejects.toThrow(
      "allowlist miss",
    );
    expect(spawn).not.toHaveBeenCalled();
    expect((await tool.execute("outer", { command })).details.status).toBe("completed");
    expect(spawn).toHaveBeenCalledOnce();
    expectBashLaunch(shell, command, cwd);
  });

  it.each(["none", "wildcard", "argument"])(
    "recovers an exact private shell rule with %s overlap",
    async (overlap) => {
      const { cwd, shell, command, argv } = customShell();
      const legacy = {
        pattern: shell,
        source: "allow-always" as const,
        argPattern: buildCwdBoundHashedArgPattern(argv, cwd),
      };
      const rules = [
        legacy,
        ...(overlap === "none"
          ? []
          : [overlap === "wildcard" ? { pattern: "*" } : { pattern: shell, argPattern: ".*" }]),
      ];
      saveExecApprovals({
        version: 1,
        defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny", allowAlways: true },
        agents: { main: { allowlist: rules } },
      });
      const tool = makeTool("ask");
      vi.mocked(callGatewayTool).mockResolvedValue({ decision: "deny" });
      expect((await tool.execute("legacy", { command })).details.status).toBe("failed");
      expect(spawn).not.toHaveBeenCalled();
      const lastApprovalRequest = () =>
        vi
          .mocked(callGatewayTool)
          .mock.calls.findLast(([method]) => method === "exec.approval.request")?.[2];
      expect(lastApprovalRequest()).toMatchObject({ unavailableDecisions: ["allow-always"] });
      const checkMutable = mutableFilePolicy.pathLooksMutableForShellPayload;
      const immutableShell = vi
        .spyOn(mutableFilePolicy, "pathLooksMutableForShellPayload")
        .mockImplementation((file) =>
          file === shell ? Promise.resolve(false) : checkMutable(file),
        );
      try {
        vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-always" });
        expect((await tool.execute("new", { command })).details.status).toBe("completed");
        expect(lastApprovalRequest()).not.toHaveProperty("unavailableDecisions");
      } finally {
        immutableShell.mockRestore();
      }
      expect(loadExecApprovals().agents?.main?.allowlist).toMatchObject([
        ...rules,
        {
          ...legacy,
          argPattern: buildCwdBoundHashedArgPattern(argv, cwd, process.platform, "shell"),
        },
      ]);
      vi.mocked(callGatewayTool).mockReset();
      expect((await tool.execute("replay", { command })).details.status).toBe("completed");
      expect(callGatewayTool).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(2);
    },
  );

  it("checks the selected shell before wrapping a managed GitHub launch", async () => {
    const { cwd, shell, command } = customShell();
    const tool = createExecTool({
      agentId: "main",
      host: "gateway",
      mode: "ask",
      cwd,
      safeBins: [],
      config: { tools: { github: { profileId: "ghp_" + "1".repeat(32) } } },
    });
    vi.mocked(callGatewayTool).mockImplementationOnce(async () => {
      vi.stubEnv("SHELL", "/bin/bash");
      return { decision: "allow-once" };
    });
    expect((await tool.execute("changed", { command })).details).toMatchObject({
      code: "SYSTEM_RUN_DENIED",
      reason: "not-dispatched",
    });
    expect(spawn).not.toHaveBeenCalled();
    vi.stubEnv("SHELL", shell);
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
    expect((await tool.execute("unchanged", { command })).details.status).toBe("completed");
    expectBashLaunch(shell, command, cwd, true);
  });

  it("selects the full custom shell grant including the original final newline and directory", async () => {
    const { cwd: folder, shell, command, argv } = customShell("/usr/bin/printf blue\n");
    const nested = path.join(folder, "team", "app");
    const literal = path.join(folder, "team\\app");
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(literal);
    const run = (cwd: string) =>
      createExecTool({
        agentId: "main",
        host: "gateway",
        mode: "allowlist",
        cwd,
        safeBins: [],
      }).execute("custom", { command });
    for (const [cwd, other] of [
      [nested, literal],
      [literal, nested],
    ] as const) {
      const exact = {
        pattern: shell,
        source: "allow-always" as const,
        argPattern: buildCwdBoundHashedArgPattern(argv, cwd, process.platform, "shell"),
      };
      for (const first of [{ pattern: "*" }, { pattern: shell, argPattern: ".*" }]) {
        saveExecApprovals({
          version: 1,
          defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
          agents: { main: { allowlist: [first, exact] } },
        });
        spawn.mockClear();
        expect((await run(cwd)).details.status).toBe("completed");
        expectBashLaunch(shell, command, cwd);
        await expect(run(other)).rejects.toThrow("allowlist miss");
        expect(spawn).toHaveBeenCalledOnce();
      }
    }
  });

  function allowNodeChain(name = "node") {
    const node = path.join(binDir, name);
    fs.writeFileSync(node, "", { mode: 0o755 });
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
      agents: {
        main: {
          allowlist: ["/bin/echo", node].map((file) => ({ pattern: fs.realpathSync(file) })),
        },
      },
    });
  }

  it.each([
    "bash -c 'RANDOM=2; PATH=bin; sh main.mjs'",
    "bash -c 'x=ok; PATH=bin; sh main.mjs'",
    "bash -c 'PATH=bin; sh main.mjs'",
  ])("rejects the unbound lookup before approval for %s", async (command) => {
    fs.writeFileSync(path.join(root, "main.mjs"), "");
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
    const result = await makeTool("ask").execute("assignment", { command });
    expect(result.details.status).toBe("failed");
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    "bash -c 'RANDOM=2; sh main.mjs'",
    "bash -c 'x=ok; sh main.mjs'",
    "zsh -b ./main.mjs",
    "/bin/bash -lc 'node --trace-warnings ./main.mjs -r'",
    "echo start && node --trace-uncaught ./main.mjs",
    "echo start && node --trace-gc-nvp ./main.mjs",
    "echo start && node --inspect-port=9230 ./main.mjs",
    "echo start && node --inspect-port 9230 ./main.mjs --require",
    "zsh -oxtrace ./main.mjs",
    "echo start && node --cpu-prof --cpu-prof-dir=. ./main.mjs",
    "echo start && node --cpu-prof --cpu-prof-dir decoy ./main.mjs -r --version",
    "echo start && node --max-old-space-size=4096 ./main.mjs -r",
    "echo start && node --conditions dev ./main.mjs --version",
  ])("rechecks the script after approval for %s", async (command) => {
    allowNodeChain();
    fs.writeFileSync(path.join(binDir, "zsh"), "", { mode: 0o755 });
    const script = path.join(root, "main.mjs");
    fs.writeFileSync(script, "");
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "deny" });
    expect((await makeTool("ask").execute("denied", { command })).details.status).toBe("failed");
    expect(spawn).not.toHaveBeenCalled();
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      if (method === "exec.approval.request") {
        return { status: "accepted", id: "login-approval" };
      }
      if (method === "exec.approval.waitDecision") {
        fs.writeFileSync(script, "true");
        return { decision: "allow-once" };
      }
      return { ok: true };
    });
    const result = await makeTool("ask").execute("login", { command });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining("approval script operand changed before execution"),
    });
    expect(spawn).not.toHaveBeenCalled();
    fs.writeFileSync(script, "");
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
    const restored = await makeTool("ask").execute("restored", { command });
    expect(restored.details.status).toBe("completed");
    expect(spawn).toHaveBeenCalledOnce();
  });

  it.each(["node", "nodejs", "node24", "node-24", "node24.1.2"])(
    "withholds a chained %s startup file from automatic execution",
    async (name) => {
      allowNodeChain(name);
      fs.writeFileSync(path.join(root, "setup.env"), "");
      fs.writeFileSync(path.join(root, "main.mjs"), "");
      const command = "echo start && " + name + " --env-file=setup.env main.mjs";
      expect((await makeTool("ask").execute("startup", { command })).details.status).toBe("failed");
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it.each([
    "--trace-gc-nvp missing.mjs",
    "--unknown-option main.mjs -c",
    "--import=./init.mjs main.mjs",
    "--env-file-if-exists=missing.env main.mjs",
    "--env-file-if-exists=missing.env --import=./init.mjs main.mjs",
  ])("does not skip required review when the script cannot be pinned for node %s", async (args) => {
    allowNodeChain();
    fs.writeFileSync(path.join(root, "init.mjs"), "");
    fs.writeFileSync(path.join(root, "main.mjs"), "");
    const command = "echo start && node " + args;
    expect((await makeTool("ask").execute("unsafe", { command })).details.status).toBe("failed");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("explains a missing launcher before approval and accepts the corrected path after consent", async () => {
    const tool = makeTool("ask");
    const denied = await tool.execute("missing-launcher", { command: "./missing/env ls" });
    expect(denied.details).toMatchObject({ status: "failed", code: "SYSTEM_RUN_DENIED" });
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(denied.content[0]).toMatchObject({
      text: expect.stringMatching(/correct launcher path.*directly only if/),
    });

    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
    const retry = await tool.execute("correct-launcher", { command: "/usr/bin/env ls" });
    expect(retry.details.status).toBe("completed");
    expect(callGatewayTool).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("explains how to retry a script refused for an expanding option", async () => {
    fs.writeFileSync(path.join(root, "stable"), "true\n");
    const denied = await makeTool("ask").execute("script-option", {
      command: "bash -o * ./stable",
    });
    expect(denied.details).toMatchObject({ status: "failed", code: "SYSTEM_RUN_DENIED" });
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(denied.content[0]).toMatchObject({
      text: expect.stringMatching(
        /No approval request was created[^\n]*explicit script path[^\n]*literal values/,
      ),
    });
  });

  it("denies a cwd-changing command before approval and approves the workdir retry", async () => {
    const workdir = fs.realpathSync(root);
    const subdir = path.join(workdir, "sub");
    fs.mkdirSync(subdir);
    const tool = createExecTool({
      agentId: "main",
      host: "gateway",
      security: "allowlist",
      ask: "on-miss",
      safeBins: [],
      cwd: workdir,
    });
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      if (method === "exec.approval.request") {
        return { status: "accepted", id: "workdir-approval" };
      }
      if (method === "exec.approval.waitDecision") {
        return { decision: "allow-once" };
      }
      return { ok: true };
    });

    const denied = await tool.execute("cwd-change", { command: "cd sub && ls" });
    expect(denied.details).toMatchObject({ status: "failed", code: "SYSTEM_RUN_DENIED" });
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(denied.content[0]).toMatchObject({
      text: expect.stringMatching(/No approval request was created[^\n]*workdir/),
    });

    const approved = await tool.execute("workdir-retry", { command: "ls", workdir: "sub" });
    expect(callGatewayTool).toHaveBeenCalledWith(
      "exec.approval.request",
      expect.anything(),
      expect.objectContaining({ command: "ls", cwd: subdir }),
      expect.anything(),
    );
    expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: subdir }));
    expect(approved.details).toMatchObject({ status: "completed", exitCode: 0 });
  });

  it.each([
    { approval: "human", outcome: "allowed" },
    { approval: "auto", outcome: "allowed" },
    { approval: "auto", outcome: "denied" },
    { approval: "auto", outcome: "permissions changed" },
  ] as const)(
    "a Claude CLI message during $approval approval leaves the decision alone ($outcome)",
    async ({ approval, outcome }) => {
      const permissions = new AbortController();
      const tool = wrapToolWithAbortSignal(
        makeTool(approval === "auto" ? "auto" : "ask"),
        permissions.signal,
      );
      const steer = () => {
        endLoopbackToolWaitsUntilRead("steered-run")();
        if (outcome === "permissions changed") {
          permissions.abort(new Error("permissions changed"));
        }
      };
      autoReviewer.mockImplementation(async () => {
        steer();
        return {
          decision: outcome === "denied" ? "deny" : "allow-once",
          risk: "low",
          rationale: "reviewed",
        };
      });
      vi.mocked(callGatewayTool).mockImplementation(async (method) => {
        if (method === "exec.approval.waitDecision") {
          steer();
          return { decision: "allow-once" };
        }
        return { status: "accepted", id: "steered-approval" };
      });

      const result = await runLoopbackTool(tool, "steered-run", "steered", {
        command: "ls",
      }).catch(String);
      const ran = outcome === "allowed";
      expect(JSON.stringify(result).includes("do not start it again")).toBe(ran);
      expect(spawn).toHaveBeenCalledTimes(ran ? 1 : 0);
    },
  );

  it("starts a command before a message sent at the same moment ends its wait", async () => {
    const tool = createLazyExecTool({
      agentId: "main",
      host: "gateway",
      mode: "auto",
      autoReviewer,
      cwd: root,
      pathPrepend: [binDir, "/usr/bin", "/bin"],
      runId: "steered-run",
      sessionId: "dispatch-session",
      messageProvider: "webchat",
    });
    const running = runLoopbackTool(tool, "steered-run", "steered", { command: "ls" });
    endLoopbackToolWaitsUntilRead("steered-run")();

    expect((await running).interrupted).toBe(true);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("keeps the exact reviewer trigger, denial and transcript ID without exposing the command", async () => {
    using audit = collectToolAuditEvents();
    autoReviewer.mockResolvedValue({ decision: "deny", risk: "high", rationale: "private reason" });
    const tool = makeTool("auto");
    const execute = () => tool.execute("review-id", { command: "ls private-marker" });
    const result = await execute();
    expect(audit.events).toMatchObject([
      {
        sessionId: "dispatch-session",
        runId: "dispatch-binding-run",
        data: {
          name: "exec",
          phase: "review",
          toolCallId: "review-id",
          reviewId: expect.any(String),
          reviewTrigger: "allowlist-miss",
          decision: "deny",
        },
      },
    ]);
    expect(result.details.approvalReviews?.[0]).toMatchObject({
      id: audit.events[0]?.data.reviewId,
      rationale: "private reason",
    });
    expect(JSON.stringify(audit.events[0]?.data)).not.toMatch(/private-marker|private reason/);
    const repeated = await execute();
    expect(audit.events[1]?.data.reviewId).toBe(repeated.details.approvalReviews?.[0]?.id);
    expect(audit.events[1]?.data.reviewId).not.toBe(audit.events[0]?.data.reviewId);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    { approval: "auto", executable: "env", command: "env ls *.txt" },
    { approval: "human", executable: "ls", command: "env ls *.txt" },
  ] as const)(
    "rejects real PATH substitution of $executable after $approval approval of $command before spawn",
    async ({ approval, executable, command }) => {
      fs.writeFileSync(path.join(root, "approved.txt"), "fixture");
      for (const executableName of ["env", "ls"]) {
        const resolved = resolveExecutablePath(executableName, {
          env: process.env,
          useCache: false,
        });
        expect(resolved).toBeDefined();
        expect(await mutableFilePolicy.pathLooksMutableForShellPayload(resolved ?? "")).toBe(false);
      }
      const replacement = path.join(binDir, executable);
      let approved = false;
      const substitute = () => {
        approved = true;
        fs.writeFileSync(replacement, "", { mode: 0o755 });
      };
      const unsubscribe = onAgentEvent((event) => {
        if (
          approval === "auto" &&
          event.runId === "dispatch-binding-run" &&
          event.data.approvalReviewOutcome === "approved"
        ) {
          substitute();
        }
      });
      vi.mocked(callGatewayTool).mockImplementation(async (method) => {
        if (method === "exec.approval.request") {
          return { status: "accepted", id: "dispatch-binding-approval" };
        }
        if (method === "exec.approval.waitDecision") {
          substitute();
          return { decision: "allow-once" };
        }
        return { ok: true };
      });
      const result = await makeTool(approval === "auto" ? "auto" : "ask")
        .execute("dispatch-binding-call", { command })
        .finally(unsubscribe);
      expect(approved).toBe(true);
      expect(resolveExecutablePath(executable, { env: process.env, useCache: false })).toBe(
        replacement,
      );
      expect(spawn.mock.calls.length).toBe(0);
      expect(result.details.status).toBe("failed");
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining("approval script operand changed before execution"),
      });
      if (approval === "auto") {
        expect(autoReviewer).toHaveBeenCalledOnce();
        expect(callGatewayTool).not.toHaveBeenCalled();
      } else {
        expect(autoReviewer).not.toHaveBeenCalled();
        expect(callGatewayTool).toHaveBeenCalledWith(
          "exec.approval.waitDecision",
          expect.anything(),
          expect.objectContaining({ id: expect.any(String) }),
        );
      }
    },
  );

  it("routes unbindable dispatch to human approval without auto-review", async () => {
    const command = "env FOO=bar ls *.txt";
    vi.mocked(callGatewayTool).mockImplementation(async () => {
      fs.writeFileSync(path.join(binDir, "ls"), "", { mode: 0o755 });
      return { decision: "deny" };
    });
    const result = await makeTool("auto").execute("dispatch-human-call", {
      command,
    });
    expect(autoReviewer).not.toHaveBeenCalled();
    expect(callGatewayTool).toHaveBeenCalledWith(
      "exec.approval.request",
      expect.anything(),
      expect.objectContaining({
        command,
        warningText: expect.stringContaining(
          "Exec auto-review skipped: dispatch chain cannot be bound",
        ),
      }),
      expect.anything(),
    );
    expect(result.details.status).toBe("failed");
    expect(spawn.mock.calls.length).toBe(0);
  });

  it.each([
    [
      "busybox sh -c 'ls *.txt'",
      true,
      "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
    ],
    ["ls *.txt", false, "SYSTEM_RUN_DENIED"],
  ] as const)("rejects %s before review or dispatch", async (command, resolved, error) => {
    const wrapperPath = path.join(resolved ? binDir : path.join(root, "missing"), "busybox");
    if (resolved) {
      fs.copyFileSync("/usr/bin/true", wrapperPath);
      expect(resolveExecutablePath("busybox", { env: process.env, useCache: false })).toBe(
        wrapperPath,
      );
    }
    const result = await makeTool("auto").execute("dispatch-unresolved-call", {
      command: resolved ? command : `${wrapperPath} ${command}`,
    });
    expect(result.details.status).toBe("failed");
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining(error) });
    expect(autoReviewer).not.toHaveBeenCalled();
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn.mock.calls.length).toBe(0);
  });
});
