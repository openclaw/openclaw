import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onAgentEvent } from "../infra/agent-events.js";
import { registerCronRunExecSource } from "../infra/cron-run-exec-source.js";
import { saveExecApprovals } from "../infra/exec-approvals-store.test-support.js";
import type { ExecAutoReviewer } from "../infra/exec-auto-review.js";
import { buildCwdBoundHashedArgPattern } from "../infra/exec-command-resolution.js";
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

  function installConsoleFixtures() {
    fs.symlinkSync("/bin/sh", path.join(binDir, "console"));
    for (const interpreter of [
      "julia",
      "deno",
      "jshell",
      "irb",
      "irb3.3",
      "gdb",
      "gdb-multiarch",
      "lldb",
    ]) {
      fs.symlinkSync("/bin/echo", path.join(binDir, interpreter));
    }
  }

  function makeTool(mode: "auto" | "ask" | "full", strictInlineEval = false) {
    return createExecTool({
      agentId: "main",
      host: "gateway",
      mode,
      strictInlineEval,
      safeBins: [],
      autoReviewer,
      cwd: root,
      pathPrepend: [binDir, "/usr/bin", "/bin"],
      runId: "dispatch-binding-run",
      sessionId: "dispatch-session",
      messageProvider: "webchat",
    });
  }

  it.each(["child", "pty", "wrapped", "durable", "fallback"])(
    "binds a bare shell before applying command prefixes for %s",
    async (mode) => {
      vi.stubEnv("SHELL", "bash");
      fs.symlinkSync("/bin/sh", path.join(binDir, "bash"));
      const reviewed = fs.existsSync("/usr/bin/bash") ? "/usr/bin/bash" : "/bin/bash";
      vi.mocked(callGatewayTool).mockImplementation(async (method) =>
        method === "exec.approval.request"
          ? { status: "accepted", id: "login-path" }
          : { decision: "allow-once" },
      );
      const tool = createExecTool({
        host: "gateway",
        agentId: "main",
        mode: "ask",
        cwd: root,
        messageProvider: "webchat",
        pathPrepend: [binDir],
        preparedRunEnvironment:
          mode === "wrapped"
            ? {
                credentialScrubEnv: {},
                localIdentityEnv: { GH_CONFIG_DIR: root },
                managedLocalIdentity: true,
                excludedStoreNames: [],
              }
            : undefined,
      });
      const durable = await import("./bash-process-durable.js");
      using available = vi
        .spyOn(durable, "canStartDurableExecProcess")
        .mockResolvedValue(mode === "durable");
      using launch = vi
        .spyOn(durable, "startDurableExecProcess")
        .mockImplementation(async (_, input) => runtimeManagedRun(input));
      const background = mode === "durable" || mode === "fallback";
      await tool.execute("login-path", {
        command: "/bin/bash -lc true",
        pty: mode === "pty",
        background,
      });
      expect(available).toHaveBeenCalledTimes(background ? 1 : 0);
      expect(launch).toHaveBeenCalledTimes(mode === "durable" ? 1 : 0);
      expect(spawn).toHaveBeenCalledTimes(mode === "durable" ? 0 : 1);
      const input = launch.mock.calls[0]?.[1] ?? spawn.mock.calls[0]?.[0];
      expect(input?.env?.OPENCLAW_PREPEND_PATH).toBe(binDir);
      const shell = [reviewed, "--noprofile", "--norc", "-c", expect.any(String)];
      if (mode === "child" || mode === "fallback") {
        expect(input).toMatchObject({ mode: "child", argv: shell, argv0: "bash" });
      } else {
        const named = [...shell, "bash"];
        const argv = input && "argv" in input ? input.argv : [];
        expect(argv.slice(-named.length)).toEqual(named);
      }
    },
  );

  it.for([
    { registered: true, available: true },
    { registered: true, available: false },
    { registered: false, available: false },
    { registered: false, available: true },
  ])(
    "offers scheduled login decisions only with job authority and disclosure ($registered, $available)",
    async ({ registered, available }, test) => {
      const runId = "review-report";
      if (registered) {
        test.onTestFinished(
          registerCronRunExecSource(runId, {
            agentId: "main",
            jobId: "nightly",
            jobConfigRevision: "revision",
            jobName: "Nightly report",
          }),
        );
      }
      const scope = {
        kind: "standing-grant",
        automation: "Nightly report",
        command: "report",
        expiresInDays: 7,
      };
      vi.mocked(callGatewayTool).mockImplementation(async (method) =>
        method === "exec.approval.request"
          ? { status: "accepted", scope: available ? scope : undefined }
          : { decision: "deny" },
      );
      const tool = createExecTool({
        host: "gateway",
        agentId: "main",
        trigger: "cron",
        runId,
        approvalFollowupMode: "agent",
        security: "allowlist",
        ask: "on-miss",
        cwd: root,
        messageProvider: "webchat",
      });
      const result = await tool.execute("review-report", { command: "/bin/sh -lc '/bin/echo ok'" });
      expect(result.details.status).toBe("approval-pending");
      const content = result.content[0];
      const text = content?.type === "text" ? content.text : "";
      if (!registered) {
        expect(callGatewayTool).toHaveBeenCalledWith(
          "exec.approval.request",
          expect.anything(),
          expect.objectContaining({
            unavailableDecisions: expect.arrayContaining(["allow-always"]),
          }),
          { expectFinal: false },
        );
      }
      if (registered && available) {
        expect(text).toContain('for "Nightly report" without asking, for 7 days');
        expect(result.details).toMatchObject({
          allowedDecisions: expect.arrayContaining(["allow-always"]),
        });
        expect(text).toContain("Open the full request in OpenClaw to save this permission.");
        expect(text).toContain(" allow-once");
        expect(text).not.toContain(" allow-always");
      } else {
        expect(text).toContain("Review the full request");
        expect(text).not.toContain("allow-always");
        expect(text).not.toContain("allow-once");
      }
      expect(text).toContain(" deny");
    },
  );

  it("reuses saved login consent only in the original working directory", async () => {
    const cwd = path.join(root, "work");
    const original = path.join(root, "original");
    fs.mkdirSync(cwd);
    vi.mocked(callGatewayTool).mockImplementation(async (method) =>
      method === "exec.approval.request"
        ? { status: "accepted", id: "save-login" }
        : { decision: "allow-always" },
    );
    const run = async (id: string, nonInteractiveApproval = true, pty = false) => {
      const tool = createExecTool({
        host: "gateway",
        agentId: "main",
        security: "allowlist",
        ask: "on-miss",
        cwd,
        messageProvider: "webchat",
        nonInteractiveApproval,
      });
      return (await tool.execute(id, { command: "/bin/sh -lc '/bin/echo ok'", pty })).details
        .status;
    };
    expect(await run("save", false)).toBe("completed");
    vi.mocked(callGatewayTool).mockClear();
    fs.writeFileSync(path.join(cwd, "note"), "updated");
    expect(await run("repeat")).toBe("completed");
    expect(await run("terminal", true, true)).toBe("failed");
    fs.renameSync(cwd, original);
    fs.mkdirSync(cwd);
    expect(await run("replacement")).toBe("failed");
    expect(spawn).toHaveBeenCalledTimes(2);
    fs.renameSync(cwd, path.join(root, "replacement"));
    fs.renameSync(original, cwd);
    expect(await run("restore")).toBe("completed");
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("stops a terminal login before falling back to pipes after approval", async () => {
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "allow-once" });
    spawn.mockRejectedValueOnce(new Error("PTY unavailable"));
    await expect(
      makeTool("ask").execute("terminal-only", {
        command: "/bin/sh -lc '/bin/echo ok'",
        pty: true,
      }),
    ).rejects.toThrow("Retry with a terminal");
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ mode: "pty" }));
  });

  it.each([
    "/bin/bash -l",
    "tcsh -l",
    "/bin/sh -lc 'tcsh -l'",
    "/bin/sh -lc 'gdb -q'",
    "/bin/sh -lc 'gdb-multiarch -q'",
    "/bin/sh -lc 'gdb -ex --batch'",
    "/bin/sh -lc lldb",
    "/bin/sh -lc 'lldb -b'",
    "/bin/sh -lc 'lldb -o --batch'",
    "/bin/sh -lc /bin/sh",
    "/bin/sh -lc '/usr/bin/env /bin/sh'",
    "/bin/sh -lc '/bin/sh -c /bin/sh'",
    "/bin/sh -lc /usr/bin/python3",
    "/bin/sh -lc '/usr/bin/python3 -'",
    "/bin/sh -lc '/usr/bin/python3 - -c pass'",
    "/bin/sh -lc '/usr/bin/python3 -X -c'",
    "/bin/sh -lc '/usr/bin/python3 -W ignore'",
    "/bin/sh -lc '/usr/bin/python3 -BW ignore'",
    "/bin/sh -lc '/usr/bin/python3 -BX dev -- -'",
    "/bin/sh -lc '/usr/bin/python3 -BiW ignore -c pass'",
    "/bin/sh -lc '/usr/bin/python3 -i -c pass'",
    "/bin/sh -lc '/usr/bin/env PYTHONINSPECT=1 /usr/bin/python3 -c pass'",
    "/bin/sh -lc 'PYTHONINSPECT=1 /usr/bin/python3 -c pass'",
    "/bin/sh -lc '/usr/bin/env PYTHONINSPECT=1 /usr/bin/python3 -c pass -E'",
    "/bin/sh -lc '/usr/bin/env PYTHONINSPECT=1 /usr/bin/python3 -Ei -c pass'",
    "/bin/sh -lc '/usr/bin/python3 -m code'",
    "/bin/sh -lc '/usr/bin/python3 -Bmcode'",
    "/bin/sh -lc '/usr/bin/python3 -W ignore -m asyncio'",
    "/bin/sh -lc '/usr/bin/node --title report'",
    "/bin/sh -lc '/usr/bin/node --title=report'",
    "/bin/sh -lc '/usr/bin/node -C development'",
    "/bin/sh -lc '/usr/bin/node --print --interactive --eval=0'",
    "/bin/sh -lc '/usr/bin/node --eval=0 -i'",
    "/bin/sh -lc '/usr/bin/node --eval=0 --interactive'",
    "/bin/sh -lc '/usr/bin/lua -i -e a=1'",
    "/bin/sh -lc '/usr/bin/lua -e a=1 -l math -i'",
    "/bin/sh -lc '/usr/bin/lua -e a=1 -'",
    "/bin/sh -lc '/usr/bin/lua5.4 -ea=1 -i'",
    "/bin/sh -lc '/usr/local/bin/lua-5.4 -i -e a=1'",
    "/bin/sh -lc /usr/bin/node-22",
    "/bin/sh -lc /usr/bin/pypy3",
    "/bin/sh -lc /usr/bin/luajit",
    "/bin/sh -lc '/usr/bin/luajit -j off'",
    "/bin/sh -lc /usr/local/bin/python3.13t",
    "/bin/sh -lc julia",
    "/bin/sh -lc 'julia -i -e 1'",
    "/bin/sh -lc 'julia -O2 -i -e 1'",
    "/bin/sh -lc 'julia --debug-info -i -qE 1'",
    "/bin/sh -lc 'julia -e 1 -i'",
    "/bin/sh -lc 'deno repl'",
    "/bin/sh -lc irb",
    "/bin/sh -lc irb3.3",
    "/bin/sh -lc jshell",
    "/bin/sh -lc 'jshell --execution local --no-startup'",
    "/bin/sh -lc 'jshell -'",
    "/bin/sh -lc 'jshell -v hello.jsh'",
    "/bin/sh -lc 'jshell --show-version'",
    "/bin/sh -lc console",
    "/bin/sh -lc '/usr/bin/env LANG=C console'",
    "/bin/sh -lc '/usr/bin/env python3 -u'",
  ])("offers a writable login shell for one run only: %s", async (command) => {
    fs.writeFileSync(path.join(root, "hello.jsh"), "1");
    fs.symlinkSync("/bin/sh", path.join(binDir, "tcsh"));
    installConsoleFixtures();
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "deny" });
    await makeTool("ask").execute("login-terminal", {
      command,
      pty: true,
    });
    expect(callGatewayTool).toHaveBeenCalledWith(
      "exec.approval.request",
      expect.anything(),
      expect.objectContaining({
        unavailableDecisions: expect.arrayContaining(["allow-always"]),
        loginInput: "terminal",
        warningText: expect.stringContaining("The agent can enter additional commands"),
      }),
      { expectFinal: false },
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    { command: "/bin/sh -lc /usr/bin/python3", pty: false },
    { command: "/bin/sh -lc 'gdb -q'", pty: false },
    { command: "/bin/sh -lc 'gdb -q --batch'", pty: true },
    { command: "/bin/sh -lc 'gdb-multiarch -q --batch'", pty: true },
    { command: "/bin/sh -lc 'gdb --version'", pty: true },
    { command: "/bin/sh -lc 'lldb --version'", pty: true },
    { command: "/bin/sh -lc 'lldb -b -o help'", pty: true },
    { command: "/bin/sh -lc lldb", pty: false },
    { command: "/bin/sh -lc irb", pty: false },
    { command: "/bin/sh -lc 'irb --version'", pty: true },
    { command: "/bin/sh -lc jshell", pty: false },
    { command: "/bin/sh -lc julia", pty: false },
    { command: "/bin/sh -lc 'julia -e 1'", pty: true },
    { command: "/bin/sh -lc 'julia -e -i'", pty: true },
    { command: "/bin/sh -lc 'deno repl'", pty: false },
    { command: "/bin/sh -lc 'deno eval 1'", pty: true },
    { command: "/bin/sh -lc console", pty: false },
    { command: "/bin/sh -lc '/usr/bin/env LANG=C console'", pty: false },
    { command: "/bin/sh -lc 'jshell --version'", pty: true },
    { command: "/bin/sh -lc '/usr/bin/env LANG=C console -c true'", pty: true },
    { command: "/bin/sh -lc '/usr/bin/luajit -e a=1'", pty: true },
    { command: "/bin/sh -lc '/usr/bin/luajit -j off'", pty: false },
    { command: "/bin/sh -lc '/usr/local/bin/python3.13t -c pass'", pty: true },
    { command: "/bin/sh -lc /usr/bin/luajit", pty: false },
    { command: "/bin/sh -lc '/usr/bin/lua -e a=1'", pty: true },
    { command: "/bin/sh -lc '/usr/bin/lua -ea=1'", pty: true },
    { command: "/bin/sh -lc '/usr/local/bin/lua-5.4 -e a=1'", pty: true },
    { command: "/bin/sh -lc '/usr/local/bin/lua-5.4 -i -e a=1'", pty: false },
    { command: "/bin/sh -lc '/usr/bin/python3 -c pass'", pty: true },
    { command: "/bin/sh -lc '/usr/bin/python3 -m timeit pass'", pty: true },
    ...["-E", "-BI"].map((flag) => ({
      command: `/bin/sh -lc '/usr/bin/env PYTHONINSPECT=1 /usr/bin/python3 ${flag} -c pass'`,
      pty: true,
    })),
    {
      command: "/bin/sh -lc '/usr/bin/env PYTHONINSPECT=1 PYTHONINSPECT= /usr/bin/python3 -c pass'",
      pty: true,
    },
    { command: "/bin/sh -lc '/usr/bin/env PYTHONINSPECT=1 /usr/bin/python3 -c pass'", pty: false },
    { command: "/bin/sh -lc '/usr/bin/node --title report'", pty: false },
    { command: "/bin/sh -lc '/usr/bin/node --print 42'", pty: true },
    { command: "/bin/sh -lc '/usr/bin/node --title report -e 0'", pty: true },
    { command: "/bin/sh -lc '/usr/bin/node --eval=0 -- -i'", pty: true },
    { command: "/bin/sh -lc '/usr/bin/node --eval=0 - -i'", pty: true },
  ])("keeps exact consent for a fixed login operation $command", async ({ command, pty }) => {
    vi.mocked(callGatewayTool).mockImplementation(async (method) =>
      method === "exec.approval.request"
        ? { status: "accepted", id: "fixed-login" }
        : { decision: "allow-always" },
    );
    installConsoleFixtures();
    const tool = makeTool("ask");
    await tool.execute("fixed-save", { command, pty });
    vi.mocked(callGatewayTool).mockClear();
    await tool.execute("fixed-reuse", { command, pty });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it.each(
    (
      [
        ["node --no-warnings report.js input.txt", "report.js"],
        ["runner --title example report.js input.txt", "report.js"],
        ["./bin/runner --title example report.js input.txt", "report.js"],
        ["/usr/bin/env LANG=C runner report.js input.txt", "report.js"],
        ["node report.js input.txt && /bin/echo ok", "report.js"],
        ["/bin/echo ok && python3 -u report.py input.txt", "report.py"],
        ["python3 -u report.py input.txt", "report.py"],
        ["node --check report.js", "report.js"],
        ["perl -w report.pl input.txt", "report.pl"],
        ["perl -w report.pl input.txt && /bin/echo ok", "report.pl"],
        ["ruby3.1 report.rb input.txt", "report.rb"],
        ["php-run --file=report.php input.txt", "report.php"],
        ["php-run -freport.php input.txt", "report.php"],
        ["php-run --file report.php input.txt", "report.php"],
        ["php-run -f report.php input.txt", "report.php"],
        ["php-run -f report.php -- -d input.txt", "report.php"],
        ["php-run --file=report.php -- --define input.txt", "report.php"],
        ["gdb --batch -x commands.gdb", "commands.gdb"],
        ['gdb --batch -x commands.gdb -ex "echo done"', "commands.gdb"],
        ["gdb --command=commands.gdb --batch", "commands.gdb"],
        ["lldb -b -s commands.lldb", "commands.lldb"],
        ["jshell -v hello.jsh", "hello.jsh"],
        ["julia report.jl input.txt", "report.jl"],
        ["julia -t 2 report.jl input.txt", "report.jl"],
        ["julia --optimize report.jl input.txt", "report.jl"],
        ["julia -g2 report.jl input.txt", "report.jl"],
        ["julia -O 2 report.jl input.txt", "report.jl"],
        ["julia --threads 2 -- report.jl -i", "report.jl"],
      ] as const
    ).flatMap(([payload, script]) =>
      [true, false].map((changed) => ({ payload, script, changed })),
    ),
  )(
    "binds the script separately from data for $payload (script changed $changed)",
    async ({ payload, script, changed }) => {
      const node = path.join(binDir, "node");
      fs.writeFileSync(node, "#!/bin/sh\n", { mode: 0o755 });
      fs.symlinkSync(node, path.join(binDir, "runner"));
      fs.symlinkSync(path.join(binDir, "php8.2"), path.join(binDir, "php-run"));
      for (const interpreter of ["perl", "ruby3.1", "jshell", "julia", "php8.2", "gdb", "lldb"]) {
        fs.copyFileSync(node, path.join(binDir, interpreter));
      }
      fs.writeFileSync(path.join(root, script), "original");
      if (/^julia -[Ot] 2 /u.test(payload)) {
        fs.writeFileSync(path.join(root, "2"), "other");
      }
      fs.writeFileSync(path.join(root, "input.txt"), "input");
      vi.mocked(callGatewayTool).mockImplementation(async (method) => {
        if (method === "exec.approval.request") {
          return { status: "accepted", id: "node-files" };
        }
        const data = /^julia -[Ot] 2 /u.test(payload) ? "2" : "input.txt";
        fs.writeFileSync(path.join(root, changed ? script : data), "changed");
        return { decision: "allow-once" };
      });
      const result = await makeTool("ask").execute("node-files", {
        command: `/bin/sh -lc '${payload}'`,
      });
      if (changed) {
        expect(result.content[0]).toMatchObject({
          text: expect.stringContaining("script operand changed"),
        });
      }
      expect(result.details.status).toBe(changed ? "failed" : "completed");
      expect(spawn).toHaveBeenCalledTimes(changed ? 0 : 1);
    },
  );

  it.each([
    ["node", "--unknown report.js input.txt"],
    ["gdb", "--batch -x first -x second"],
    ["gdb", '--batch -ex "cd sub" -x first'],
    ["gdb", '--batch -x first -iex "cd sub"'],
    ["php", "--file=first --define auto_prepend_file=second"],
    ["php", "-l first second"],
    ["php", "--syntax-check -f first second"],
    ["php", "--syntax-check -d precision=7 first"],
    ["php", "-f first -d precision=7"],
    ["php", "-r pass -d precision=7"],
  ])("stops unverified login options before consent for %s %s", async (runtime, args) => {
    if (runtime === "node") {
      fs.symlinkSync(process.execPath, path.join(binDir, runtime));
    } else {
      fs.writeFileSync(path.join(binDir, runtime), "#!/bin/sh\n", { mode: 0o755 });
    }
    fs.writeFileSync(path.join(root, "first"), "original");
    fs.writeFileSync(path.join(root, "second"), "other");
    const result = await makeTool("ask").execute("unbound", {
      command: `/bin/sh -lc '${runtime} ${args}'`,
    });
    expect(result.details.status).toBe("failed");
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("launches the reviewed outer shell when a preferred shell appears during approval", async () => {
    vi.stubEnv("SHELL", undefined);
    const reviewed = fs.existsSync("/usr/bin/bash") ? "/usr/bin/bash" : "/bin/bash";
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      if (method === "exec.approval.request") {
        return { status: "accepted", id: "login-shell" };
      }
      fs.symlinkSync("/bin/sh", path.join(binDir, "bash"));
      return { decision: "allow-once" };
    });
    const result = await makeTool("ask").execute("login-shell", { command: "/bin/bash -lc true" });
    expect(result.details.status).toBe("completed");
    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        argv: [reviewed, "--noprofile", "--norc", "-c", expect.any(String)],
      }),
    );
  });

  it.each(
    [
      { command: "/bin/sh ./direct.sh && /bin/sh -lc '/bin/echo ok'" },
      { command: "/bin/bash -l ./direct.sh" },
      { command: "/bin/bash -lc ./direct.sh" },
      { command: "/bin/bash -lc 'report ok'", pathHelper: true },
      { command: "/bin/bash -lc 'command report ok'", pathHelper: true },
      { command: "node -p 17 && command /bin/bash -l ./direct.sh", strict: true },
      { command: "node -p 17 && /bin/bash -l ./direct.sh", strict: true },
    ].flatMap(({ command, strict = false, pathHelper = false }) =>
      (strict
        ? ["script", "directory", "none"]
        : pathHelper
          ? ["script", "create", "none"]
          : ["script", "none"]
      ).map((change) => ({
        command,
        strict,
        pathHelper,
        change,
      })),
    ),
  )(
    "protects the script and directory for $command (change=$change)",
    async ({ command, change, strict, pathHelper }) => {
      if (strict) {
        fs.symlinkSync(process.execPath, path.join(binDir, "node"));
        saveExecApprovals({
          version: 1,
          defaults: { security: "full", ask: "off", askFallback: "deny" },
          agents: {},
        });
      }
      const workdir = path.join(root, "work");
      fs.mkdirSync(workdir);
      const script = pathHelper ? path.join(binDir, "report") : path.join(workdir, "direct.sh");
      if (change !== "create") {
        fs.writeFileSync(script, "#!/bin/sh\necho original\n", { mode: 0o755 });
      }
      vi.mocked(callGatewayTool).mockImplementation(async (method) => {
        if (method === "exec.approval.request") {
          return { status: "accepted", id: "mixed-login" };
        }
        if (change === "script" || change === "create") {
          fs.writeFileSync(script, "echo changed", { mode: 0o755 });
        } else if (change === "directory") {
          fs.renameSync(workdir, path.join(root, "old"));
          fs.mkdirSync(workdir);
          fs.copyFileSync(path.join(root, "old", "direct.sh"), script);
        }
        return { decision: "allow-once" };
      });
      const result = await makeTool(strict ? "full" : "ask", strict).execute("mixed-login-call", {
        command,
        workdir,
      });
      expect(callGatewayTool).toHaveBeenCalledWith(
        "exec.approval.request",
        expect.anything(),
        expect.objectContaining({
          command,
          host: "gateway",
          loginOperation: expect.stringMatching(/^[a-f0-9]{64}$/u),
          loginInput: "closed",
          warningText: expect.stringContaining("even if what runs at startup changes."),
        }),
        { expectFinal: false },
      );
      expect(spawn).toHaveBeenCalledTimes(change === "none" ? 1 : 0);
      expect(result.details.status).toBe(change === "none" ? "completed" : "failed");
      if (change === "create") {
        const retry = await makeTool("ask").execute("fresh-login-call", { command, workdir });
        expect(retry.details.status).toBe("completed");
        expect(spawn).toHaveBeenCalledTimes(1);
      }
      if (change !== "none") {
        expect(result.content[0]).toMatchObject({
          text: expect.stringContaining(
            change === "directory" ? "cwd changed" : "script operand changed",
          ),
        });
      }
    },
  );

  it("refuses login review before an ordinary transport can accept it", async () => {
    const transport = {
      observeToolAttempts: false,
      bindExecution: vi.fn(),
      assertExecution: vi.fn(),
      review: vi.fn(),
      request: vi.fn(async ({ id }: { id: string }) => ({ id, expiresAtMs: Date.now() + 60_000 })),
      waitDecision: vi.fn(async () => ({ decision: "allow-once" })),
    };
    const tool = createExecTool({
      agentId: "main",
      host: "gateway",
      mode: "ask",
      cwd: root,
      safeBins: [],
      createApprovalTransport: () => transport,
    });
    await expect(tool.execute("login", { command: "/bin/sh -lc 'echo ok'" })).rejects.toThrow(
      "cannot review shell startup",
    );
    expect(transport.request).not.toHaveBeenCalled();
    expect(transport.waitDecision).not.toHaveBeenCalled();
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();

    const result = await tool.execute("regular", { command: "/bin/echo ok" });
    expect(transport.request).toHaveBeenCalledOnce();
    expect(transport.waitDecision).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
    expect(result.details.status).toBe("completed");
  });

  it("preserves independent full access on-miss through a directory change before login", async () => {
    saveExecApprovals({
      version: 1,
      defaults: { security: "full", ask: "on-miss", askFallback: "deny" },
      agents: {},
    });
    const tool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "on-miss",
      cwd: root,
      strictInlineEval: false,
    });
    const result = await tool.execute("full-login", {
      command: "cd /tmp && /bin/bash -lc 'echo ok'",
    });
    expect(result.details.status).toBe("completed");
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce();
  });

  it.each([
    "/bin/bash -l",
    "/bin/bash --login",
    "/bin/sh -c '/bin/bash -lc true'",
    `sh -c "sh -c 'bash -l'"`,
  ])("shows login startup before running %s", async (command) => {
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "deny" });
    await makeTool("ask").execute("login-startup", { command });
    expect(callGatewayTool).toHaveBeenCalledWith(
      "exec.approval.request",
      expect.anything(),
      expect.objectContaining({
        command,
        loginOperation: expect.any(String),
        warningText: expect.stringContaining("even if what runs at startup changes."),
      }),
      { expectFinal: false },
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    "node -e 0",
    "echo ready && node -e 1",
    "/usr/bin/env LANG=C /usr/bin/nice runtime -e 0",
  ])("requires strict inline review through a selected login shell for %s", async (payload) => {
    const node = path.join(binDir, "node");
    fs.writeFileSync(node, "#!/bin/sh\n", { mode: 0o755 });
    fs.symlinkSync(node, path.join(binDir, "runtime"));
    const shell = path.join(binDir, "runner");
    fs.symlinkSync("/bin/bash", shell);
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "deny" });
    const command = `${shell} -lc '${payload}'`;
    saveExecApprovals({
      version: 1,
      defaults: { security: "full", ask: "off", askFallback: "deny" },
      agents: {},
    });
    await makeTool("full", true).execute("strict-shell", { command });
    expect(callGatewayTool).toHaveBeenCalledWith(
      "exec.approval.request",
      expect.anything(),
      expect.objectContaining({ command, loginOperation: expect.any(String) }),
      { expectFinal: false },
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it("distinguishes login startup through a shell alias from ordinary execution", async () => {
    const shell = path.join(binDir, "runner");
    fs.symlinkSync("/bin/bash", shell);
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
      agents: { main: { allowlist: [{ pattern: fs.realpathSync(shell) }] } },
    });
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "deny" });
    const tool = makeTool("ask");
    const command = `${shell} -lc true`;
    await tool.execute("login-alias", { command });
    expect(spawn).not.toHaveBeenCalled();
    expect(callGatewayTool).toHaveBeenCalledWith(
      "exec.approval.request",
      expect.anything(),
      expect.objectContaining({ command, loginOperation: expect.any(String) }),
      { expectFinal: false },
    );
    vi.mocked(callGatewayTool).mockClear();
    await tool.execute("ordinary-alias", { command: `${shell} -c true` });
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("requires review beside an authorized login only when the neighbor needs rewriting", async () => {
    const cwd = fs.realpathSync(root);
    const shell = fs.realpathSync("/bin/sh");
    const echo = fs.realpathSync("/bin/echo");
    const login = [shell, "-lc", "echo sample"];
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
      agents: {
        main: {
          allowlist: [
            { pattern: echo },
            {
              pattern: shell,
              argPattern: buildCwdBoundHashedArgPattern(login, cwd),
            },
          ],
        },
      },
    });
    vi.mocked(callGatewayTool).mockImplementation(async (method) =>
      method === "exec.approval.request"
        ? { status: "accepted", id: "chain" }
        : { decision: "deny" },
    );
    const tool = createExecTool({
      agentId: "main",
      host: "gateway",
      security: "allowlist",
      ask: "on-miss",
      cwd,
      safeBins: [],
      messageProvider: "webchat",
    });
    const chain = (child: string) => `/usr/bin/env ${child} first && ${shell} -lc 'echo sample'`;
    const command = chain("echo");
    const result = await tool.execute("chain", { command });
    expect(callGatewayTool).toHaveBeenCalledWith(
      "exec.approval.request",
      expect.anything(),
      expect.objectContaining({
        command,
        warningText: expect.stringContaining("even if what runs at startup changes."),
      }),
      { expectFinal: false },
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(result.details.status).toBe("failed");

    vi.mocked(callGatewayTool).mockClear();
    const unchanged = chain(echo);
    const allowed = await tool.execute("unchanged", { command: unchanged });
    expect(allowed.details.status).toBe("completed");
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[0].env?.OPENCLAW_EXEC_SCRIPT).toBe(unchanged);
  });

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
