import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onAgentEvent } from "../infra/agent-events.js";
import { saveExecApprovals } from "../infra/exec-approvals-store.test-support.js";
import type { ExecAutoReviewer } from "../infra/exec-auto-review.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import { pathLooksMutableForShellPayload } from "../infra/system-run-mutable-file-policy.js";
import { clearActivePluginRegistry } from "../plugins/runtime.js";
import type { ProcessSupervisor } from "../process/supervisor/types.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { wrapToolWithAbortSignal } from "./agent-tools.abort.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { runtimeManagedRun } from "./bash-tools.exec-runtime.test-support.js";
import {
  endLoopbackToolWaitsUntilRead,
  runLoopbackTool,
} from "./cli-runner/loopback-tool-interruption.js";
import { createHostMutationOperations } from "./host-mutation-operations.js";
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

  it("refuses a restricted replacement before review and accepts an independent reinstall", async () => {
    const shell = path.join(binDir, "sh");
    const link = path.join(root, "sh");
    fs.writeFileSync(shell, "original", { mode: 0o500 });
    fs.symlinkSync(shell, link);
    vi.stubEnv("SHELL", link);
    const controller = new AbortController();
    const writer = createHostMutationOperations(binDir, {
      workspaceOnly: true,
      abortSignal: controller.signal,
    });
    await writer.writeFile(shell, "replacement");
    controller.abort();
    const run = () => makeTool("ask").execute("stable", { command: "ls" });
    const denied = await run();
    expect(denied.details.status).toBe("failed");
    expect(denied.content[0]).toMatchObject({ text: expect.stringMatching(/shell/i) });
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    fs.symlinkSync("/bin/sh", shell + ".next");
    fs.renameSync(shell + ".next", shell);
    vi.mocked(callGatewayTool).mockImplementation(async (method) =>
      method === "exec.approval.request"
        ? { status: "accepted", id: "fresh" }
        : { decision: "allow-once" },
    );
    expect((await run()).details.status).toBe("completed");
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("does not let the command directory select a different relative shell", async () => {
    const other = path.join(root, "other");
    fs.mkdirSync(path.join(other, "bin"), { recursive: true });
    for (const dir of [root, other]) {
      fs.writeFileSync(path.join(dir, "bin/sh"), "initial", { mode: 0o700 });
    }
    vi.stubEnv("SHELL", "./bin/sh");
    const result = await makeTool("ask").execute("other", { command: "ls", workdir: other });
    expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/relative.*shell/i) });
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects an outer shell changed during approval even when the command is unchanged", async () => {
    const shell = path.join(binDir, "sh");
    fs.writeFileSync(shell, "first", { mode: 0o700 });
    vi.stubEnv("SHELL", shell);
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      if (method === "exec.approval.request") {
        return { status: "accepted", id: "outer-shell" };
      }
      expect(method).toBe("exec.approval.waitDecision");
      fs.writeFileSync(shell, "other");
      return { decision: "allow-once" };
    });
    const denied = await makeTool("ask").execute("change", { command: "ls" });
    expect(fs.readFileSync(shell, "utf8")).toBe("other");
    expect(denied.details.status).toBe("failed");
    expect(denied.content[0]).toMatchObject({
      text: expect.stringContaining(
        "The Gateway shell changed. Check the shell installation and retry.",
      ),
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["script", "argv", "cwd", "env"] as const)(
    "refuses a changed %s at launch",
    async (field) => {
      vi.mocked(callGatewayTool).mockImplementation(async (method) =>
        method === "exec.approval.request"
          ? { status: "accepted", id: "carrier" }
          : { decision: "allow-once" },
      );
      let original: string | undefined;
      spawn.mockImplementationOnce(async (input) => {
        original = input.env?.OPENCLAW_EXEC_SCRIPT;
        if (field === "script" && input.env) {
          input.env.OPENCLAW_EXEC_SCRIPT = "echo changed";
        } else if (field === "argv") {
          if (!("argv" in input)) {
            throw new Error("Expected a shell argument vector");
          }
          input.argv = ["/bin/sh", "-c", "true"];
        } else if (field === "cwd") {
          input.cwd = binDir;
        } else {
          input.env = { ...input.env, OPENCLAW_EXEC_SCRIPT: "echo changed" };
        }
        input.beforeSpawn?.();
        return runtimeManagedRun(input);
      });
      const denied = await makeTool("ask").execute("carrier", { command: "ls" });
      expect(original).toContain("ls");
      expect(denied.details.status).toBe("failed");
      expect(denied.content[0]).toMatchObject({ text: expect.stringMatching(/shell invocation/i) });
    },
  );

  it("requires and retains the launcher when a timeout falls back to the allowlist", async () => {
    const cwd = fs.realpathSync(root);
    const script = path.join(cwd, "job.sh");
    const shell = path.join(binDir, "sh");
    fs.symlinkSync("/bin/sh", shell);
    fs.writeFileSync(script, "# inert");
    fs.writeFileSync(path.join(cwd, "nice"), "# inert", { mode: 0o755 });
    const save = (...launchers: string[]) =>
      saveExecApprovals({
        version: 1,
        defaults: { security: "full", ask: "always", askFallback: "allowlist" },
        agents: {
          main: {
            allowlist: [
              { pattern: script, argPattern: "^report$" },
              ...launchers.map((pattern) => ({ pattern })),
            ],
          },
        },
      });
    save();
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
    expect((await run("report")).details.status).toBe("failed");
    const launcher = path.join(cwd, "nice");
    save(launcher);
    expect((await run("changed")).details.status).toBe("failed");
    expect(spawn).not.toHaveBeenCalled();
    expect((await run("report")).details.status).toBe("completed");
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[0].env?.OPENCLAW_EXEC_SCRIPT).toBe(
      `${launcher} ${shell} ./job.sh report`,
    );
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
        expect(await pathLooksMutableForShellPayload(resolved ?? "")).toBe(false);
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

  it.each(["--help", "--version", "-h", "-v"])(
    "keeps pwsh %s eligible for one-time review",
    async (option) => {
      const command = `pwsh ${option}`;
      fs.writeFileSync(path.join(binDir, "pwsh"), "# fixture", { mode: 0o755 });
      vi.mocked(callGatewayTool).mockImplementation(async (method) =>
        method === "exec.approval.request"
          ? { status: "accepted", id: "info" }
          : { decision: "allow-once" },
      );
      const result = await makeTool("ask").execute("info", { command });
      expect(callGatewayTool).toHaveBeenCalledWith(
        "exec.approval.request",
        expect.anything(),
        expect.objectContaining({ command }),
        expect.anything(),
      );
      expect(result.details.status).toBe("completed");
      expect(spawn).toHaveBeenCalledOnce();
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
