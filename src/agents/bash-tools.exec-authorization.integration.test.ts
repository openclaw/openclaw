import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { applyAllowAlwaysDecision } from "../infra/exec-approvals-allow-always.js";
import { saveExecApprovals } from "../infra/exec-approvals-store.test-support.js";
import { loadExecApprovalsReadOnly } from "../infra/exec-approvals.js";
import type { ExecAutoReviewer } from "../infra/exec-auto-review.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import * as gatewayPath from "../infra/gateway-shell-path.js";
import { usePreparedGatewayShellPath } from "../infra/gateway-shell-path.test-support.js";
import { createProcessSupervisor } from "../process/supervisor/supervisor.js";
import type { ProcessSupervisor } from "../process/supervisor/types.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { callGatewayTool } from "./tools/gateway.js";

usePreparedGatewayShellPath();

const boundary = vi.hoisted(() => ({
  spawn: vi.fn<ProcessSupervisor["spawn"]>(),
  prepare: vi.fn<() => Promise<void>>(),
}));
vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({ spawn: boundary.spawn }),
}));
vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));
vi.mock("./shell-snapshot.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shell-snapshot.js")>();
  return {
    ...actual,
    maybeWrapCommandWithShellSnapshot: async (
      ...args: Parameters<typeof actual.maybeWrapCommandWithShellSnapshot>
    ) => {
      await boundary.prepare();
      return actual.maybeWrapCommandWithShellSnapshot(...args);
    },
  };
});

const tempDirs = createTempDirTracker();
const python3 = resolveExecutablePath("python3", { useCache: false });
const nodeOnPath = resolveExecutablePath("node", { useCache: false });
const nodeBinary = nodeOnPath ? fs.realpathSync(nodeOnPath) : "";

describe.skipIf(process.platform === "win32")("gateway execution authorization boundary", () => {
  let root: string;
  let supervisor: ReturnType<typeof createProcessSupervisor> | undefined;
  beforeEach(() => {
    root = fs.realpathSync(tempDirs.make("exec-authorization-boundary-"));
    for (const key of ["HOME", "USERPROFILE", "OPENCLAW_HOME", "ZDOTDIR"]) {
      vi.stubEnv(key, root);
    }
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("PATH", "/usr/bin:/bin");
    vi.stubEnv("SHELL", "/bin/bash");
    vi.stubEnv("OPENCLAW_EXEC_SHELL_SNAPSHOT", "1");
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
      agents: {},
    });
    resetProcessRegistryForTests();
    boundary.prepare.mockReset().mockResolvedValue(undefined);
    const liveSupervisor = createProcessSupervisor();
    supervisor = liveSupervisor;
    boundary.spawn.mockReset().mockImplementation((input) => liveSupervisor.spawn(input));
    vi.mocked(callGatewayTool).mockReset();
  });
  afterEach(async () => {
    try {
      await supervisor?.shutdown();
      supervisor = undefined;
      resetProcessRegistryForTests();
      await closeStateDatabaseForTest();
      tempDirs.cleanup();
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });
  function tool(
    autoReviewer: ExecAutoReviewer,
    mode: "auto" | "ask" | "allowlist" | "full" = "auto",
    pathPrepend?: string[],
  ) {
    return createExecTool({
      agentId: "main",
      host: "gateway",
      mode,
      pathPrepend,
      safeBins: [],
      autoReviewer,
      cwd: root,
      runId: "boundary-probe-run",
      messageProvider: "webchat",
      nonInteractiveApproval: mode === "auto",
      notifyOnExit: false,
    });
  }
  function reviewer() {
    return vi.fn<ExecAutoReviewer>(async () => ({
      decision: "allow-once",
      risk: "low",
      rationale: "list fixture files",
    }));
  }

  function setPolicy(security: "allowlist" | "deny", ...executables: string[]) {
    const allowlist = executables.map((file) => ({ pattern: fs.realpathSync(file) }));
    saveExecApprovals({
      version: 1,
      defaults: { security, ask: security === "deny" ? "off" : "on-miss", askFallback: "deny" },
      agents: allowlist.length ? { main: { allowlist } } : {},
    });
  }

  function approve(
    decision: "allow-once" | "allow-always" | "deny",
    beforeDecision?: () => void,
    onFollowup?: (payload: unknown) => void,
  ) {
    vi.mocked(callGatewayTool).mockImplementation(async (method, _options, payload) => {
      if (method === "exec.approval.request") {
        return { status: "accepted", id: "fixture-approval" };
      }
      if (method === "exec.approval.waitDecision") {
        beforeDecision?.();
        return { decision };
      }
      if (method === "agent") {
        onFollowup?.(payload);
        return { status: "ok" };
      }
      return { ok: true };
    });
  }

  it("refuses a caller's GitHub token before review or dispatch with a managed identity", async () => {
    const review = reviewer();
    const exec = createExecTool({
      config: { tools: { github: { profileId: "ghp_11111111111111111111111111111111" } } },
      host: "gateway",
      mode: "auto",
      safeBins: [],
      cwd: root,
      autoReviewer: review,
    });
    await expect(
      exec.execute("caller-token", { command: "git status --short", env: { GH_TOKEN: "fixture" } }),
    ).rejects.toThrow(/GH_TOKEN.*forbidden/);
    expect(review).not.toHaveBeenCalled();
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it("does not dispatch a dynamic predicate without approval", async () => {
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
      agents: {},
    });
    const review = reviewer();
    await expect(
      tool(review, "allowlist").execute("dynamic-predicate", {
        command: String.raw`test $'\0\''?v benign`,
      }),
    ).rejects.toThrow("exec denied: allowlist miss");

    expect(review).not.toHaveBeenCalled();
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it.each(["/bin/bash", "/usr/bin/false"])(
    "executes a safe-bin pipeline without synchronous probes (SHELL=%s)",
    async (shell) => {
      vi.stubEnv("SHELL", shell);
      const syncCalls: string[] = [];
      const ownerCall = (method: string) => {
        if (
          /\/(?:exec-safe-bin-trust|exec-command-resolution|executable-path|system-run-(?:cwd-binding|file-snapshot|mutable-file-(?:operand|policy)|approval-binding))\.(?:ts|js):/.test(
            new Error().stack ?? "",
          )
        ) {
          syncCalls.push(method);
        }
      };
      const statSync = fs.statSync;
      const accessSync = fs.accessSync;
      const realpathSync = fs.realpathSync;
      vi.spyOn(fs, "statSync").mockImplementation((file, options) => {
        ownerCall("stat");
        return statSync(file, options);
      });
      vi.spyOn(fs, "accessSync").mockImplementation((file, mode) => {
        ownerCall("access");
        return accessSync(file, mode);
      });
      vi.spyOn(fs, "realpathSync").mockImplementation((file, options) => {
        ownerCall("realpath");
        return realpathSync(file, options);
      });
      const exec = createExecTool({
        agentId: "main",
        host: "gateway",
        mode: "allowlist",
        safeBins: ["wc"],
        cwd: root,
        notifyOnExit: false,
      });
      const result = await exec.execute("safe-bin-pipeline", {
        command: "pwd | wc -l",
      });
      expect(result.details).toMatchObject({
        status: "completed",
        exitCode: 0,
        aggregated: expect.stringMatching(/^\s*1\s*$/),
      });
      expect(boundary.spawn).toHaveBeenCalledTimes(1);
      expect(callGatewayTool).not.toHaveBeenCalled();
      expect(syncCalls).toEqual([]);
    },
  );

  it.each(["PATH=bin", "export PATH=bin", "declare -x PATH=bin"])(
    "checks executable lookup for an exact Gateway grant after %s",
    async (assignment) => {
      const allowlist = ["report", "/bin/echo stable"].map((target) => ({
        pattern: fs.realpathSync("/bin/bash"),
        argPattern: "^-c " + assignment + "; " + target + "$",
      }));
      saveExecApprovals({
        version: 1,
        defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
        agents: { main: { allowlist } },
      });
      const exec = tool(reviewer(), "allowlist");
      const result = await exec.execute("bare", { command: `bash -c '${assignment}; report'` });
      expect(JSON.stringify(result.content)).toContain("absolute paths");
      expect(boundary.spawn).not.toHaveBeenCalled();
      await exec.execute("fixed", { command: `bash -c '${assignment}; /bin/echo stable'` });
      expect(boundary.spawn).toHaveBeenCalledOnce();
    },
  );

  it("gates encoded arithmetic before spawning while literal builtins still run", async () => {
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
      agents: {},
    });
    const exec = tool(reviewer(), "allowlist");
    const control = await exec.execute("literal-builtin", { command: ": benign; pwd" });
    expect(control.details.status).toBe("completed");
    expect(control.details).toMatchObject({ exitCode: 0, aggregated: `${root}\n` });
    expect(boundary.spawn.mock.calls.length).toBe(1);
    boundary.spawn.mockClear();
    const marker = path.join(root, "arithmetic-marker");
    for (const command of [
      String.raw`: "$[ x[$'\x24\x28touch ${marker};printf 0\x29'] ]"`,
      String.raw`: "$(( x[$'\044\050touch ${marker};printf 0\051'] ))"`,
    ]) {
      await expect(exec.execute("arithmetic-builtin", { command })).rejects.toThrow(
        /allowlist|approval/i,
      );
      expect(boundary.spawn.mock.calls.length).toBe(0);
      expect(fs.existsSync(marker)).toBe(false);
    }
  });

  it("blocks commands hidden behind CR, VT, or FF before spawning while ordinary text still runs", async () => {
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
      agents: {},
    });
    const exec = tool(reviewer(), "allowlist");
    const control = await exec.execute("ordinary-whitespace", { command: "true \t# note\npwd" });
    expect(control.details).toMatchObject({
      status: "completed",
      exitCode: 0,
      aggregated: `${root}\n`,
    });
    boundary.spawn.mockClear();
    const marker = path.join(root, "control-byte-marker");
    for (const separator of ["\r", "\v", "\f"]) {
      await expect(
        exec.execute("control-byte", { command: `true${separator}#;touch ${marker}` }),
      ).rejects.toThrow(/unsupported control characters/);
      expect(boundary.spawn).not.toHaveBeenCalled();
      expect(fs.existsSync(marker)).toBe(false);
    }
  });

  it("preserves quoted argument bytes through an allowlisted executable", async () => {
    const touch = fs.realpathSync("/usr/bin/touch");
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
      agents: { main: { allowlist: [{ pattern: touch }] } },
    });
    const data = "é🦞a\rb\vc\fd";
    const result = await tool(reviewer(), "allowlist").execute("literal-data", {
      command: `${touch} 'single-${data}' "double-${data}"`,
    });
    expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
    expect(fs.existsSync(path.join(root, `single-${data}`))).toBe(true);
    expect(fs.existsSync(path.join(root, `double-${data}`))).toBe(true);
    expect(boundary.spawn).toHaveBeenCalledOnce();
  });

  it("tells the model how to retry a command approval cannot bind", async () => {
    const review = reviewer();
    const denied = await tool(review, "ask").execute("unbindable-loop", {
      command: 'for n in 1 2; do echo "$n"; done',
    });
    expect(denied.details.status).toBe("failed");
    const text = denied.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    expect(text).toContain("SYSTEM_RUN_DENIED: approval cannot safely bind this command");
    expect(text).toContain(
      "No approval request was created for this attempt; this is not a user denial. Approval can bind only simple commands. Retry as separate simple commands",
    );
    expect(boundary.spawn).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("uses the selected shell and its startup flags after approval", async () => {
    approve("allow-once", () => vi.stubEnv("SHELL", "/bin/sh"));
    const result = await tool(reviewer(), "ask").execute("selected-shell", { command: "/bin/ls" });
    expect(result.details.status).toBe("completed");
    expect(boundary.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: ["/bin/bash", "--noprofile", "--norc", "-c", expect.any(String)],
      }),
    );
  });

  it("reviews a private shell once and checks it before dispatch", async () => {
    const shell = path.join(root, "sh");
    fs.writeFileSync(shell, '#!/bin/sh\nexec /bin/sh "$@"\n', { mode: 0o755 });
    vi.stubEnv("SHELL", shell);
    const review = reviewer();
    const input = { command: "/bin/ls" };
    setPolicy("allowlist", input.command);
    const denied = await tool(review).execute("child", input);
    expect(denied.details).toMatchObject({
      failureKind: "approval_required",
      aggregated: expect.stringContaining("No rule matches the selected shell"),
    });
    expect(review).not.toHaveBeenCalled();
    expect(boundary.spawn).not.toHaveBeenCalled();

    approve("allow-once", () => fs.appendFileSync(shell, "\n"));
    const changed = await tool(review, "ask").execute("changed", input);
    expect(changed.details.status).toBe("failed");
    expect(boundary.spawn).not.toHaveBeenCalled();
    expect(vi.mocked(callGatewayTool).mock.calls[0]?.[2]).toMatchObject({
      cwd: root,
      commandArgv: [shell, "-c", expect.stringContaining("OPENCLAW_EXEC_SCRIPT")],
      warningText: expect.stringContaining("/bin/ls"),
      unavailableDecisions: ["allow-always"],
    });
    approve("allow-once");
    const fresh = await tool(review, "ask").execute("fresh", input);
    expect(fresh.details.status).toBe("completed");
    expect(boundary.spawn).toHaveBeenCalledOnce();
  });

  it("shows one masked private launch in the initiating approval prompt", async () => {
    const shell = path.join(root, "bash");
    fs.writeFileSync(shell, '#!/bin/sh\nexec /bin/bash "$@"\n', { mode: 0o755 });
    vi.stubEnv("SHELL", shell);
    approve("deny");
    const exec = createExecTool({
      agentId: "main",
      host: "gateway",
      mode: "ask",
      cwd: root,
      messageProvider: "webchat",
      approvalFollowupMode: "direct",
      approvalWarningText: "Keep this warning",
    });
    const result = await exec.execute("prompt", {
      command: `PGPASSWORD=fixture_private /usr/bin/printf ${"a".repeat(9150)}END_MARKER`,
    });
    if (result.details.status !== "approval-pending") {
      throw new Error(`Unexpected exec status: ${result.details.status}`);
    }
    const prompt = result.content[0];
    expect(prompt?.type === "text" && prompt.text.match(/END_MARKER/g)?.length).toBe(1);
    expect(result.details.command).toContain(shell);
    expect(result.details.command).toContain("PGPASSWORD=***");
    expect(result.details.warningText?.trim()).toBe("Keep this warning");
    expect(JSON.stringify(result)).not.toContain("fixture_private");
  });

  it("can save a command independently of an already allowed private shell", async () => {
    const shell = path.join(root, "sh");
    fs.writeFileSync(shell, '#!/bin/sh\nexec /bin/sh "$@"\n', { mode: 0o755 });
    vi.stubEnv("SHELL", shell);
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
      agents: { main: { allowlist: [{ pattern: shell }] } },
    });
    approve("allow-always");
    const input = { command: "/bin/ls" };
    const first = await tool(reviewer(), "ask").execute("first", input);
    expect(first.details.status).toBe("completed");
    vi.mocked(callGatewayTool).mockClear();
    const repeat = await tool(reviewer(), "allowlist").execute("repeat", input);
    expect(repeat.details.status).toBe("completed");
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(boundary.spawn).toHaveBeenCalledTimes(2);
  });

  it("keeps a nested login shell on the human approval path", async () => {
    vi.stubEnv("BASH_ENV", undefined);
    vi.stubEnv("ENV", undefined);
    const review = reviewer();
    review.mockResolvedValue({ decision: "ask", risk: "medium", rationale: "review startup" });
    const result = await tool(review).execute("nested-login", {
      command: "bash -c 'RANDOM=2\nbash -lc true'",
    });
    expect(result.details.status).toBe("failed");
    expect(review).not.toHaveBeenCalled();
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it.each(["x=field; bash -lc true", "RANDOM=2\nbash -lc true"])(
    "registers an ordinary nested login for human approval (%s)",
    async (payload) => {
      vi.stubEnv("BASH_ENV", undefined);
      vi.stubEnv("ENV", undefined);
      setPolicy("allowlist");
      approve("allow-once");
      const review = reviewer();
      const result = await tool(review, "ask").execute("login", {
        command: "bash -c '" + payload + "'",
      });
      expect(vi.mocked(callGatewayTool).mock.calls.map(([method]) => method)).toContain(
        "exec.approval.request",
      );
      expect(result.details.status).toBe("completed");
      expect(boundary.spawn).toHaveBeenCalledOnce();
      expect(review).not.toHaveBeenCalled();
    },
  );

  it.skipIf(!python3).each([
    ["stable", "RANDOM=2\n"],
    ["changed", "RANDOM=2\n"],
    ["startup", "RANDOM=2\n"],
    ["stable", "RANDOM=2; "],
    ["changed", "RANDOM=2; "],
    ["changed", "RANDOM=2+1\n"],
    ["stable", "RANDOM=2+1; "],
    ["changed", "RANDOM=2+1; "],
    ["lookup", "PATH=bin\n"],
  ])(
    "checks the script inside a wrapper before approved dispatch (%s, %j)",
    async (scenario, prefix) => {
      vi.stubEnv("BASH_ENV", scenario === "startup" ? "/dev/null" : undefined);
      vi.stubEnv("ENV", undefined);
      if (!python3) {
        throw new Error("Python is required for the script fixture");
      }
      const script = path.join(root, "task.py");
      fs.writeFileSync(script, "print(1)\n");
      approve(
        "allow-once",
        scenario === "changed" ? () => fs.writeFileSync(script, "print(2)\n") : undefined,
      );
      const result = await tool(reviewer(), "ask", [path.dirname(python3)]).execute("script", {
        command: "bash -c '" + prefix + "python3 task.py'",
      });
      if (scenario === "lookup") {
        expect(callGatewayTool).not.toHaveBeenCalled();
        expect(JSON.stringify(result.content)).toContain("absolute paths");
      } else if (scenario === "startup") {
        expect(callGatewayTool).not.toHaveBeenCalled();
        expect(result.content).toContainEqual(
          expect.objectContaining({
            text: expect.stringContaining("approval cannot safely bind shell startup environment"),
          }),
        );
      } else {
        expect(
          vi
            .mocked(callGatewayTool)
            .mock.calls.filter(([method]) => method === "exec.approval.waitDecision"),
        ).toHaveLength(1);
      }
      expect(result.details.status).toBe(scenario === "stable" ? "completed" : "failed");
      expect(boundary.spawn).toHaveBeenCalledTimes(scenario === "stable" ? 1 : 0);
    },
  );

  it.each([
    { mode: "ask", changed: false },
    { mode: "ask", changed: true },
    { mode: "auto", changed: false },
  ] as const)(
    "rechecks AWK files with the request's cleared AWKPATH ($mode, changed=$changed)",
    async ({ mode, changed }) => {
      vi.stubEnv("AWKPATH", path.join(root, "search"));
      const script = path.join(root, "rules.awk");
      fs.writeFileSync(script, 'BEGIN { print "approved" }\n');
      const review = reviewer();
      if (mode === "ask") {
        approve(
          "allow-once",
          changed ? () => fs.writeFileSync(script, 'BEGIN { print "changed" }\n') : undefined,
        );
      }
      const result = await tool(review, mode).execute("awk", {
        command: "awk -f rules.awk",
        env: { AWKPATH: "" },
      });
      expect(review).toHaveBeenCalledTimes(mode === "auto" ? 1 : 0);
      expect(result.details.status).toBe(changed ? "failed" : "completed");
      expect(JSON.stringify(result.content)).toContain(
        changed ? "script operand changed" : "approved",
      );
      expect(boundary.spawn).toHaveBeenCalledTimes(changed ? 0 : 1);
    },
  );

  it("keeps the Gateway work limit ahead of inline review", async () => {
    const exec = createExecTool({
      host: "gateway",
      mode: "full",
      strictInlineEval: true,
      nonInteractiveApproval: true,
      cwd: root,
    });
    await expect(
      exec.execute("limit", {
        command: `node -p 17; bash -c 'bash -c "command bash -c true"'`,
      }),
    ).rejects.toThrow("command explanation work limit");
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it.each([
    "RANDOM=2 && node -e 0",
    "HOME=${missing:-$(node -e 0)}; true",
    "x=${missing:-$(node -e 0)}; true",
    "x=${missing:-ok}; node -e 0",
    'x=local; sh -c "node -e 0"',
    "x=local; f() { node -e 0; }; f",
    "x=local; f() { node -e 0; }; export -f f; bash -c f",
    "x=local; f() { node -e 0; }; declare -fx f; bash -c f",
    "x=local; set -a; f() { node -e 0; }; set +a; bash -c f",
    "x=local; f() { :; }; export -f f; f() { node -e 0; }; bash -c f",
    'x=f; f() { node -e 0; }; export -f "$x"; bash -c f',
    "x=local; f() { node -e 0; }; export -f f; if false; then export -nf f; fi; bash -c f",
    "x=local; f() { node -p 17; }; export -f f; exec bash -c f",
    'handler="node -p 17"; trap "$handler" EXIT',
    'x=17; trap "node -p $x" EXIT',
    'x=local; set -e; readonly y=1; trap "node -p 17" EXIT; y=2; trap - EXIT',
    'x=local; set -e; readonly y=1; trap "node -p 17" EXIT; unset y; trap - EXIT',
    'x=local; set -e; trap "node -p 17" EXIT; unset UID; trap - EXIT',
    'x=local; set -e; trap "node -p 17" EXIT; y=ok && unset UID; trap - EXIT',
    'x=local; trap "node -p 17" EXIT; exit 0; trap - EXIT',
    "x=local; f() { node -p 17; }; export -f f; command bash -c f",
    "x=local; f() { node -e 0; }; trap f EXIT",
    "x=local; f() { node -e 0; }; trap f ERR; false; trap - ERR",
    "x=local; trap f ERR; f() { node -e 0; }; false; trap - ERR",
    "x=local; f() { g; }; trap f ERR; g() { node -e 0; }; false; trap - ERR",
    "x=local; set -e; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "x=local; set -e; f() { node -e 0; }; trap f EXIT; (false); trap - EXIT",
    "x=local; g() { if false; then local -; fi; set -e; local -; set +e; }; g; f() { node -e 0; }; trap f EXIT; (false); trap - EXIT",
    "x=local; shopt -so errexit; f() { node -e 0; }; trap f EXIT; (false); trap - EXIT",
    "x=local; shopt -o -s errexit; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "x=local; shopt -qso errexit; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "x=local; shopt -pos errexit; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "x=local; g() { local -; set -e; local -; set +e; }; g; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "x=local; set -eu; f() { node -e 0; }; trap f EXIT; x=$1; trap - EXIT",
    "x=local; f() { node -e 0; }; trap f EXIT; x=${1:?missing}; trap - EXIT",
    'x=local; f() { node -e 0; }; trap f EXIT; x="${1?missing}"; trap - EXIT',
    "x=local; set -u; f() { node -e 0; }; trap f EXIT; declare y=$1; trap - EXIT",
    "x=local; f() { node -e 0; }; trap f EXIT; x=$((1/0)); trap - EXIT",
    'x=local; f() { node -e 0; }; trap f EXIT; : "${1:?missing}"; trap - EXIT',
    'x=local; set -u; f() { node -e 0; }; trap f EXIT; : "$1"; trap - EXIT',
    "x=local; f() { node -e 0; }; trap f EXIT; function trap { :; }; trap - EXIT",
    'x=local; zsh -fc "TRAPEXIT() { node -e 0; }; true"',
    "x=local; shopt() { :; }; set -e; shopt -uo errexit; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "x=local; function set { :; }; shopt -so errexit; set +e; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    'x=local; set -o nounset; f() { node -e 0; }; trap f EXIT; x="$1"; trap - EXIT',
    "x=local; set -e; g() { local -; set +e; }; g; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "x=local; g() { local -; set -e; }; g; f() { node -e 0; }; trap f EXIT; (false); trap - EXIT",
    'flag=-f; f() { node -e 0; }; export "$flag" f; bash -c f',
    'flag=-fx; f() { node -e 0; }; declare "$flag" f; bash -c f',
    "x=local; g() { exit 0; }; f() { node -e 0; }; false && g; trap f EXIT; g; trap - EXIT",
    'x=local; f() { node -e 0; }; trap f EXIT; for i in ok "${1:?missing}"; do :; done; trap - EXIT',
    "x=local; f() { node -e 0; }; trap f EXIT; exit 0; trap - EXIT",
    "x=local; trap f EXIT; f() { node -e 0; }",
    'x=f; f() { node -e 0; }; trap "$x" EXIT',
    'flag=-p; trap "node $flag 17" EXIT',
    "RANDOM=2; f() { node -e 0; }; g() { f; }; g",
    'x=local; f() { sh -c "g() { node -e 0; }; g"; }; f',
    "x=local; f() { g; }; g() { node -e 0; }; f",
    "x=local; f() { g() { node -e 0; }; g; }; f",
    "x=local; f() { g() { node -e 0; }; }; f; g",
    "x=local; f() { node -e 0; }; if false; then f() { true; }; fi; f",
    "x=local; f() { node -e 0; }; false && f() { true; }; f",
    "x=local; f() { true; }; for i in 1 2; do f; f() { node -e 0; }; done",
    "x=local; f() { true; }; for i in 1 2; do (f); f() { node -e 0; }; done",
    "x=local; f() { node -e 0; }; g() { return; f() { true; }; }; g; f",
    "x=local; f() { node -e 0; }; g() { for i in 1; do return; done; f() { true; }; }; g; f",
    "x=local; f() { node -e 0; }; g() { for i in 1; do builtin return; done; f() { true; }; }; g; f",
    "x=local; f() { node -e 0; }; g() { command return; f() { true; }; }; g; f",
    'x=local; f() { node -e 0; }; g() { builtin "$1"; f() { true; }; }; g return; f',
    "x=local; f() { true; }; for i in 1; do (for j in 1 2; do f; f() { node -e 0; }; done); done",
    'x=local; f() { node -e 0; }; g() { f() { true; }; }; g "$(f)"',
    "x=local; f() { node -e 0; }; g() { f() { true; }; }; g & wait; f",
    "x=local; f() { true; }; g() { f() { node -e 0; }; }; for i in 1 2; do f; g; done",
    'x=f; f() { node -e 0; }; "$x"',
  ])(
    "requires strict inline approval inside a wrapper with an assignment (%s)",
    async (payload) => {
      saveExecApprovals({
        version: 1,
        defaults: { security: "full", ask: "off", askFallback: "deny" },
      });
      const exec = createExecTool({
        host: "gateway",
        mode: "full",
        strictInlineEval: true,
        nonInteractiveApproval: true,
        cwd: root,
      });
      const result = await exec.execute("inline", { command: "bash -c '" + payload + "'" });
      expect(result.details).toMatchObject({ status: "failed", failureKind: "approval_required" });
      expect(boundary.spawn).not.toHaveBeenCalled();
    },
  );

  it.each([
    "true; true() { node -e 0; }",
    "(true() { node -e 0; }); true",
    "f() { g() { node -e 0; }; }; f; true",
    "f() { node -e 0; }; f() { true; }; f",
    "true() { node -e 0; }; bash -c true",
    "true() { node -e 0; }; export -f true; export -nf true; bash -c true",
    "true() { node -e 0; }; (export -f true); bash -c true",
    "true() { node -e 0; }; export -f true; dash -c true",
    "f() { node -e 0; }; export -f f; bash -c true",
    'flag=-f; true() { node -e 0; }; export "$flag" true; export -nf true; bash -c true',
    'f() { node -e 0; }; trap f EXIT; for i in "${1:-ok}"; do :; done; trap - EXIT',
    "x=local; true() { node -p 17; }; export -f true; exec -c bash -c true",
    'x=local; set -e; y=1; trap "node -p 17" EXIT; unset y; trap - EXIT',
    'x=local; set -e; readonly y=1; trap "node -p 17" EXIT; set +e; unset y; trap - EXIT',
    'x=local; trap "node -p 17" EXIT; trap - EXIT',
    "x=local; f() { node -p 17; }; export -f f; command bash -c true",
    "f() { node -e 0; }; trap f EXIT; trap - EXIT",
    "set -e; f() { node -e 0; }; trap f EXIT; trap - EXIT",
    "set -e; set +e; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "g() { local -; set -e; }; g; set +e; f() { node -e 0; }; trap f EXIT; (false); trap - EXIT",
    "set -e; shopt -uo errexit; f() { node -e 0; }; trap f EXIT; (false); trap - EXIT",
    "shopt -qo errexit; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "set -e; shopt -quo errexit; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "set -eu; set +u; f() { node -e 0; }; trap f EXIT; x=$1; trap - EXIT",
    "set -eu; f() { node -e 0; }; trap f EXIT; x=ready; trap - EXIT",
    "f() { node -e 0; }; trap f EXIT; x=${1:-ready}; trap - EXIT",
    "f() { node -e 0; }; trap f EXIT; function trap { :; }; builtin trap - EXIT",
    "f() { node -e 0; }; trap f EXIT; trap - EXIT; x=$((1/0))",
    "f() { node -e 0; }; trap f EXIT; x=$((1+2)); trap - EXIT",
    'set -u; f() { node -e 0; }; trap f EXIT; : "${1:-ok}"; trap - EXIT',
    'handler="node -p 17"; trap "$handler" EXIT; trap - EXIT',
    'x=17; trap "node -p $x" EXIT; trap - EXIT',
    'flag=-p; trap "node $flag 17" EXIT; trap - EXIT',
    'x=local; set -e; y=1; trap "node -p 17" EXIT; y=2; trap - EXIT',
    "TRAPEXIT() { node -e 0; }; true",
    "set -u; set +u; f() { node -e 0; }; trap f EXIT; declare y=$1; trap - EXIT",
    "function shopt { :; }; set -e; builtin shopt -uo errexit; f() { node -e 0; }; trap f EXIT; false; trap - EXIT",
    "f() { true; }; trap f ERR; g() { node -e 0; }; false; trap - ERR",
    "f() { node -e 0; }; trap f EXIT; trap true EXIT",
    "f() { node -e 0; }; trap true EXIT",
    "f() { node -e 0; }; g() { f() { true; }; }; g; f",
    "f() { true; }; for i in 1 2; do f; (f() { node -e 0; }); done",
    "f() { true; }; g() { f() { node -e 0; }; }; f; g",
    'f() { sh -c "g() { node -e 0; }; g"; }; true',
  ])("keeps inactive functions out of strict inline inspection (%s)", async (payload) => {
    saveExecApprovals({ version: 1, defaults: { security: "full", ask: "off" } });
    const exec = createExecTool({
      host: "gateway",
      mode: "full",
      strictInlineEval: true,
      cwd: root,
    });
    const result = await exec.execute("inactive", {
      command: "bash -c 'x=local; " + payload + "'",
    });
    expect(result.details.status).toBe("completed");
    expect(boundary.spawn).toHaveBeenCalledOnce();
  });

  it("checks possible function calls through eval under strict inline review", async () => {
    saveExecApprovals({ version: 1, defaults: { security: "full", ask: "off" } });
    const exec = createExecTool({
      host: "gateway",
      mode: "full",
      strictInlineEval: true,
      nonInteractiveApproval: true,
      cwd: root,
    });
    const result = await exec.execute("indirect", { command: "f() { node -p 17; }; eval f" });
    expect(result.details).toMatchObject({ status: "failed", failureKind: "approval_required" });
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it("ignores a cleared EXIT handler in a direct assignment command", async () => {
    saveExecApprovals({ version: 1, defaults: { security: "full", ask: "off" } });
    const exec = createExecTool({
      host: "gateway",
      mode: "full",
      strictInlineEval: true,
      cwd: root,
    });
    const result = await exec.execute("cleared", {
      command: 'x=local; trap "node -p 17" EXIT; trap - EXIT',
    });
    expect(result.details.status).toBe("completed");
    expect(boundary.spawn).toHaveBeenCalledOnce();
  });

  function allowEcho() {
    const echoPath = fs.realpathSync("/bin/echo");
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
      agents: { main: { allowlist: [{ pattern: echoPath }] } },
    });
    return echoPath;
  }

  it("executes a directly allowlisted command without prompting", async () => {
    const echoPath = allowEcho();
    const review = reviewer();

    const allowed = await tool(review, "allowlist").execute("direct-echo", {
      command: `${echoPath} static-ok`,
    });
    if (allowed.details.status !== "completed") {
      throw new Error(`Unexpected exec status: ${allowed.details.status}`);
    }
    expect(allowed.details.exitCode).toBe(0);
    expect(allowed.details.aggregated).toBe("static-ok\n");
    expect(boundary.spawn).toHaveBeenCalledOnce();
    expect(review).not.toHaveBeenCalled();
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("blocks standalone assignments and arithmetic loops before process creation", async () => {
    const echoPath = allowEcho();
    const review = reviewer();
    for (const command of [
      `STATIC=value; ${echoPath} static-ok`,
      `for ((; 0; )); do ${echoPath} static-ok; done`,
    ]) {
      boundary.spawn.mockClear();
      const denied = await tool(review, "allowlist").execute("unsupported-shell", { command });
      expect(denied.details.status).toBe("failed");
      expect(boundary.spawn).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
      expect(callGatewayTool).not.toHaveBeenCalled();
    }

    const expectBlocked = async (id: string, command: string, marker: string) => {
      boundary.spawn.mockClear();
      const denied = await tool(review, "ask").execute(id, { command });
      expect(denied.details.status).toBe("failed");
      expect(boundary.spawn).not.toHaveBeenCalled();
      expect(fs.existsSync(marker)).toBe(false);
      expect(review).not.toHaveBeenCalled();
      expect(callGatewayTool).not.toHaveBeenCalled();
    };
    const scalarMarker = path.join(root, "recursive-scalar-assignment-ran");
    await expectBlocked(
      "recursive-scalar-assignment",
      `y='a[$(touch ${JSON.stringify(scalarMarker)})]'; x=$((y)); ${echoPath} unsafe`,
      scalarMarker,
    );
    const compoundMarker = path.join(root, "recursive-compound-assignment-ran");
    await expectBlocked(
      "recursive-compound-assignment",
      `y='a[$(touch ${JSON.stringify(compoundMarker)})]'; x=([y]=1); ${echoPath} unsafe`,
      compoundMarker,
    );
    const compoundAppendMarker = path.join(root, "recursive-compound-append-ran");
    await expectBlocked(
      "recursive-compound-append-assignment",
      `y='a[$(touch ${JSON.stringify(compoundAppendMarker)})]'; x=([y]+=1); ${echoPath} unsafe`,
      compoundAppendMarker,
    );
  });

  for (const shell of ["/bin/bash", "/bin/zsh"]) {
    it.skipIf(!fs.existsSync(shell))(
      `executes bound globs and chains without startup substitutions in ${shell}`,
      async () => {
        const command = "env -- env ls ~/approved.txt | cat && ls *.txt";
        vi.stubEnv("SHELL", shell);
        fs.writeFileSync(path.join(root, "approved.txt"), "fixture");
        fs.writeFileSync(
          path.join(root, shell.endsWith("bash") ? ".bashrc" : ".zshrc"),
          [
            "ls() { printf 'UNREVIEWED_FUNCTION\\n'; }",
            "env() { printf 'UNREVIEWED_WRAPPER\\n'; }",
            "alias cat=false",
            "export PATH=/unreviewed-path",
            "",
          ].join("\n"),
        );
        const review = reviewer();
        const result = await tool(review).execute("bound-dispatch", { command });
        if (result.details.status !== "completed") {
          throw new Error(`Unexpected exec status: ${result.details.status}`);
        }
        expect(review.mock.calls.length).toBe(1);
        expect(review.mock.calls[0]?.[0].command).toBe(command);
        expect(vi.mocked(callGatewayTool).mock.calls.length).toBe(0);
        expect(result.details.exitCode).toBe(0);
        expect(result.details.aggregated).toContain("approved.txt");
        expect(result.details.aggregated).not.toContain("UNREVIEWED");
        expect(boundary.spawn.mock.calls.length).toBe(1);
      },
    );
  }

  it.skipIf(!python3).each([
    { mode: "auto", command: "python probe.py *.txt", shadowed: true },
    { mode: "ask", command: "python probe.py approved.txt", shadowed: false },
  ] as const)(
    "preserves the $mode virtualenv invocation or rejects PATH drift: $command (shadowed=$shadowed)",
    async ({ mode, command, shadowed }) => {
      if (!python3) {
        throw new Error("Python is required for this virtualenv regression");
      }
      const venv = path.join(root, "venv");
      const env = { HOME: root, PATH: "/usr/bin:/bin", PYTHONNOUSERSITE: "1" };
      execFileSync(python3, ["-m", "venv", "--without-pip", "--symlinks", venv], { env });
      const interpreter = path.join(venv, "bin", "python");
      expect(fs.lstatSync(interpreter).isSymbolicLink()).toBe(true);
      const sitePackages = execFileSync(
        interpreter,
        ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"],
        { env, encoding: "utf8" },
      ).trim();
      if (!sitePackages.startsWith(`${venv}${path.sep}`)) {
        throw new Error("The fixture must not write outside its virtualenv");
      }
      fs.writeFileSync(
        path.join(sitePackages, "venv_fixture.py"),
        "VALUE = 'venv-package-loaded'\n",
      );
      fs.writeFileSync(
        path.join(root, "probe.py"),
        "import sys, venv_fixture; print(venv_fixture.VALUE, *sys.argv[1:])\n",
      );
      fs.writeFileSync(path.join(root, "approved.txt"), "fixture");
      expect(
        execFileSync(interpreter, ["probe.py", "approved.txt"], {
          cwd: root,
          env,
          encoding: "utf8",
        }).trim(),
      ).toBe("venv-package-loaded approved.txt");
      const earlierBin = path.join(root, "earlier-bin");
      fs.mkdirSync(earlierBin);
      const review = reviewer();
      if (shadowed && mode === "auto") {
        review.mockImplementation(async () => {
          fs.symlinkSync(fs.realpathSync(interpreter), path.join(earlierBin, "python"));
          return { decision: "allow-once", risk: "low", rationale: "list fixture files" };
        });
      }
      if (mode === "ask") {
        approve("allow-once", () => {
          if (shadowed) {
            fs.symlinkSync(fs.realpathSync(interpreter), path.join(earlierBin, "python"));
          }
        });
      }
      const result = await tool(review, mode, [earlierBin, path.dirname(interpreter)]).execute(
        "venv-review",
        { command },
      );
      expect(review.mock.calls.length).toBe(mode === "auto" ? 1 : 0);
      expect(
        vi
          .mocked(callGatewayTool)
          .mock.calls.filter(([method]) => method === "exec.approval.waitDecision").length,
      ).toBe(mode === "ask" ? 1 : 0);
      if (shadowed) {
        expect(result.details.status).toBe("failed");
        expect(boundary.spawn.mock.calls.length).toBe(0);
        return;
      }
      if (result.details.status !== "completed") {
        throw new Error(`Unexpected exec status: ${result.details.status}`);
      }
      expect(result.details.exitCode).toBe(0);
      expect(result.details.aggregated).toBe("venv-package-loaded approved.txt\n");
    },
  );

  it.each([
    ["missing name", "missing-exec-fixture", true],
    ["missing absolute path", "{root}/missing-exec-fixture", true],
    ["resolution error", "{root}/loop", true],
    ["resolved without a grant", "/bin/ls", false],
    ["satisfied builtin before a missing command", "cd . && missing-exec-fixture", true],
    ["satisfied builtin before an ungranted command", "cd . && /bin/ls", false],
    ["prompt-only wrapper", "env -S missing-exec-fixture", false],
  ] as const)(
    "explains Gateway executable lookup denials: %s",
    async (_name, command, unresolved) => {
      fs.symlinkSync("loop", path.join(root, "loop"));
      saveExecApprovals({
        version: 1,
        defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
        agents: {},
      });
      const review = reviewer();
      await expect(
        tool(review, "allowlist").execute("lookup-denial", {
          command: command.replace("{root}", root),
        }),
      ).rejects.toThrow(
        unresolved
          ? "exec denied: executable could not be resolved; check command spelling and Gateway PATH or use an absolute executable path"
          : "exec denied: allowlist miss",
      );
      expect(boundary.spawn).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
      expect(callGatewayTool).not.toHaveBeenCalled();
    },
  );

  it("keeps current-policy execution pinned when an allowlisted symlink changes", async () => {
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    const commandPath = path.join(bin, "read-approved");
    fs.symlinkSync("/bin/cat", commandPath);
    fs.writeFileSync(path.join(root, "approved.txt"), "approved-content\n");
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
      agents: { main: { allowlist: [{ pattern: fs.realpathSync("/bin/cat") }] } },
    });
    boundary.prepare.mockImplementation(async () => {
      fs.unlinkSync(commandPath);
      fs.symlinkSync("/bin/echo", commandPath);
    });
    const review = reviewer();

    const result = await tool(review, "allowlist", [bin]).execute("allowlist-symlink", {
      command: "read-approved approved.txt",
    });

    expect(review.mock.calls.length).toBe(0);
    expect(vi.mocked(callGatewayTool).mock.calls.length).toBe(0);
    if (result.details.status !== "completed") {
      throw new Error(`Unexpected exec status: ${result.details.status}`);
    }
    expect(result.details.exitCode).toBe(0);
    expect(result.details.aggregated).toBe("approved-content\n");
  });

  function selectPrivateBash() {
    const bash = path.join(root, "bash");
    fs.writeFileSync(bash, '#!/bin/sh\nexec /bin/bash "$@"\n', { mode: 0o755 });
    vi.stubEnv("SHELL", bash);
    return bash;
  }

  it("distinguishes executable lookup from a missing shell rule with prompts off", async () => {
    selectPrivateBash();
    const command = "/bin/ls";
    saveExecApprovals({
      version: 1,
      defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
      agents: { main: { allowlist: [{ pattern: fs.realpathSync(command) }] } },
    });
    const review = reviewer();
    const exec = tool(review, "allowlist");
    await expect(exec.execute("missing", { command: "missing-exec-fixture" })).rejects.toThrow(
      "check command spelling and Gateway PATH or use an absolute executable path",
    );
    await expect(exec.execute("allowed", { command })).rejects.toThrow(
      "No rule matches the selected shell",
    );
    expect(boundary.spawn).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("settles a deferred approval when the shell changes before startup capture", async () => {
    const shell = selectPrivateBash();
    const followup = Promise.withResolvers<unknown>();
    approve("allow-once", undefined, followup.resolve);
    boundary.prepare.mockImplementationOnce(async () => fs.appendFileSync(shell, "\n"));
    const recordDeferredOutcome = vi.fn();
    const exec = createExecTool({
      host: "gateway",
      mode: "ask",
      cwd: root,
      messageProvider: "webchat",
      sessionKey: "agent:main:main",
      approvalFollowupMode: "agent",
      admitShellCall: async (callId) => ({
        runId: "run",
        callId,
        key: "key",
        recordDeferredOutcome,
      }),
    });
    const result = await exec.execute("deferred", { command: "command -v ls && ls" });
    expect(result.details.status).toBe("approval-pending");
    await expect(followup.promise).resolves.toMatchObject({
      message: expect.stringMatching(/shell or script no longer matches.*fresh approval/),
    });
    expect(boundary.spawn).not.toHaveBeenCalled();
    expect(recordDeferredOutcome).toHaveBeenCalledExactlyOnceWith({ kind: "not-dispatched" });
  });

  it("directs a participant to the session creator when only the shell rule is missing", async () => {
    const shell = selectPrivateBash();
    const exec = createExecTool({
      agentId: "main",
      host: "gateway",
      cwd: root,
      participationDenyMisses: true,
      security: "allowlist",
      ask: "on-miss",
      safeBins: [],
    });
    const input = { command: "/bin/ls" };
    setPolicy("allowlist", input.command);
    const denied = await exec.execute("participant", input);
    expect(denied.details).toMatchObject({ status: "failed", code: "SYSTEM_RUN_DENIED" });
    expect(denied.content[0]).toMatchObject({
      text: expect.stringMatching(
        /No rule matches the selected shell.*participant cannot request approval.*session creator/,
      ),
    });
    expect(JSON.stringify(denied.content)).not.toContain(shell);
    expect(boundary.spawn).not.toHaveBeenCalled();
    setPolicy("allowlist", input.command, shell);
    expect((await exec.execute("allowed", input)).details.status).toBe("completed");
    expect(boundary.spawn).toHaveBeenCalledOnce();
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("explains headless lookup and shell misses and keeps custom follow-up", async () => {
    const shell = selectPrivateBash();
    const input = { command: "/bin/ls" };
    setPolicy("allowlist", input.command);
    const exec = createExecTool({
      agentId: "main",
      host: "gateway",
      security: "allowlist",
      ask: "on-miss",
      cwd: root,
      nonInteractiveApproval: true,
      approvalFollowupText: "Report to collector",
    });
    const missing = await exec.execute("lookup", { command: "missing-exec-fixture" });
    expect(missing.details).toMatchObject({ failureKind: "approval_required" });
    expect(missing.content[0]).toMatchObject({
      text: expect.stringMatching(
        /Report to collector[\s\S]*check command spelling and Gateway PATH or use an absolute executable path/,
      ),
    });
    const denied = await exec.execute("headless", input);
    expect(denied.details).toMatchObject({ failureKind: "approval_required" });
    expect(denied.content[0]).toMatchObject({
      text: expect.stringMatching(
        /Report to collector[\s\S]*matching shell rule[\s\S]*Command: \/bin\/ls/,
      ),
    });
    expect(boundary.spawn).not.toHaveBeenCalled();
    setPolicy("allowlist", input.command, shell);
    expect((await exec.execute("restored", input)).details.status).toBe("completed");
    expect(boundary.spawn).toHaveBeenCalledOnce();
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("checks private shell permission before startup for a saved exact command", async () => {
    const shell = selectPrivateBash();
    const marker = path.join(root, "started");
    fs.writeFileSync(
      path.join(root, ".bashrc"),
      'echo started > "$HOME/started"\nls() { printf "CUSTOMIZED\\n"; }\n',
    );
    const command = "ls -a";
    const file = applyAllowAlwaysDecision({
      agentId: "main",
      file: {
        version: 1,
        defaults: { security: "allowlist", ask: "on-miss", allowAlways: true },
        agents: {},
      },
      decision: { kind: "exact-command", commandText: command },
    });
    if (!file) {
      throw new Error("Expected a saved command");
    }
    const withShell = {
      ...file,
      agents: {
        main: { allowlist: [...(file.agents?.main?.allowlist ?? []), { pattern: shell }] },
      },
    };
    saveExecApprovals(withShell);
    boundary.prepare.mockImplementationOnce(async () => saveExecApprovals(file));
    const exec = tool(reviewer(), "allowlist");
    const denied = await exec.execute("revoked", { command });
    expect(denied.details).toMatchObject({ status: "failed", code: "SYSTEM_RUN_DENIED" });
    expect(denied.content[0]).toMatchObject({
      text: expect.stringContaining("shell permission changed"),
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect(boundary.spawn).not.toHaveBeenCalled();
    saveExecApprovals(withShell);
    const result = await exec.execute("saved-startup", { command });
    expect(fs.existsSync(marker)).toBe(true);
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({ status: "completed", aggregated: "CUSTOMIZED\n" });
  });

  it.each([
    ["full", "off"],
    ["full", "on-miss"],
    ["full", "always"],
    ["allowlist", "on-miss"],
  ] as const)(
    "preserves shell startup without an enforced plan for %s with ask=%s",
    async (security, ask) => {
      saveExecApprovals({ version: 1, defaults: { security, ask }, agents: {} });
      if (ask !== "off") {
        selectPrivateBash();
      }
      const needsApproval = ask === "always" || security === "allowlist";
      if (needsApproval) {
        approve("allow-once");
      }
      fs.writeFileSync(path.join(root, ".bashrc"), "ls() { printf 'CUSTOMIZED\\n'; }\n");
      const review = reviewer();
      const result = await tool(review, security).execute("customization", {
        command: needsApproval ? "command -v ls && ls" : "ls *.txt",
      });
      expect(review.mock.calls.length).toBe(0);
      if (result.details.status !== "completed") {
        throw new Error(`Unexpected exec status: ${result.details.status}`);
      }
      if (needsApproval) {
        expect(vi.mocked(callGatewayTool).mock.calls[0]?.[2]).toMatchObject({
          security,
          ask,
          systemRunPlan: { commandText: "command -v ls && ls" },
          warningText: expect.stringContaining("shell startup files"),
        });
      }
      expect(result.details.aggregated).toBe(needsApproval ? "ls\nCUSTOMIZED\n" : "CUSTOMIZED\n");
    },
  );

  it("captures startup with the same bare Bash selected for launch", async () => {
    saveExecApprovals({ version: 1, defaults: { security: "full", ask: "on-miss" }, agents: {} });
    vi.stubEnv("SHELL", "bash");
    vi.mocked(gatewayPath.readGatewayShellPath).mockResolvedValue(root);
    fs.writeFileSync(
      path.join(root, "bash"),
      '#!/bin/sh\nexport SELECTED_BASH=1\nexec /bin/bash "$@"\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(root, ".bashrc"),
      'if [ "$SELECTED_BASH" = 1 ]; then report_status() { printf ready; }; fi\n',
    );
    const result = await tool(reviewer(), "full").execute("startup", { command: "report_status" });
    expect(result.details).toMatchObject({ status: "completed", aggregated: "ready" });
    expect(boundary.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: ["bash", "--noprofile", "--norc", "-c", expect.any(String)],
      }),
    );
  });

  it("finishes an admitted launch when policy is revoked during supervisor admission", async () => {
    fs.writeFileSync(path.join(root, "approved.txt"), "fixture");
    const liveSupervisor = supervisor!;
    boundary.spawn.mockImplementation(async (input) => {
      await Promise.resolve();
      setPolicy("deny");
      return await liveSupervisor.spawn(input);
    });
    const result = await tool(reviewer()).execute("deferred-admission", {
      command: "/bin/ls approved.txt",
    });
    if (result.details.status !== "completed") {
      throw new Error(`Unexpected exec status: ${result.details.status}`);
    }
    expect(result.details.aggregated).toBe("approved.txt\n");
    expect(loadExecApprovalsReadOnly().defaults?.security).toBe("deny");
  });

  it("preserves human allow-always through PTY fallback", async () => {
    fs.writeFileSync(path.join(root, "approved.txt"), "fixture");
    approve("allow-always");
    const liveSupervisor = supervisor!;
    let started = 0;
    boundary.spawn.mockImplementation(async (input) => {
      if (input.mode === "pty") {
        throw new Error("fixture PTY unavailable");
      }
      const run = await liveSupervisor.spawn(input);
      started += 1;
      return run;
    });
    const result = await tool(reviewer(), "ask").execute("pty-revalidation", {
      command: "/bin/ls approved.txt",
      pty: true,
    });
    if (result.details.status !== "completed") {
      throw new Error(`Unexpected exec status: ${result.details.status}`);
    }
    expect(result.details.aggregated).toBe("approved.txt\n");
    expect(started).toBe(1);
    expect((loadExecApprovalsReadOnly().agents?.main?.allowlist ?? []).length).toBeGreaterThan(0);
  });

  describe.skipIf(path.basename(nodeBinary) !== "node")("opaque interpreter programs", () => {
    const command = "echo start && node main.js";
    const unbindableCommands = (dir: string) => [
      `cd ${JSON.stringify(dir)} && node main.js`,
      "cat main.js | node",
    ];
    beforeEach(() => {
      fs.writeFileSync(path.join(root, "main.js"), 'process.stdout.write("program-ran");\n');
    });
    function setApprovals(security: "full" | "allowlist") {
      saveExecApprovals({
        version: 1,
        defaults: {
          security,
          ask: security === "full" ? "off" : "on-miss",
          askFallback: "deny",
        },
        agents:
          security === "allowlist"
            ? {
                main: {
                  allowlist: ["/bin/cat", "/bin/echo"]
                    .map((bin) => ({ pattern: fs.realpathSync(bin) }))
                    .concat({ pattern: nodeBinary }),
                },
              }
            : {},
      });
    }
    function programTool(mode: "full" | "ask" | "auto", autoReviewer?: ExecAutoReviewer) {
      return createExecTool({
        agentId: "main",
        host: "gateway",
        mode,
        pathPrepend: [path.dirname(nodeBinary)],
        safeBins: [],
        autoReviewer,
        cwd: root,
        runId: "opaque-program-run",
        messageProvider: mode === "full" ? undefined : "webchat",
        notifyOnExit: false,
      });
    }
    function expectProgramRan(
      result: Awaited<ReturnType<ReturnType<typeof programTool>["execute"]>>,
    ) {
      if (result.details.status !== "completed") {
        throw new Error(`Unexpected exec status: ${result.details.status}`);
      }
      expect(result.details.exitCode).toBe(0);
      expect(result.details.aggregated).toMatch(/program-ran$/);
    }

    it.each([
      ["without a per-call ask", {}],
      ["when the call asks for approvals", { ask: "on-miss" }],
    ])("runs under full/off %s", async (_name, extra) => {
      setApprovals("full");
      const exec = programTool("full");
      for (const each of [command, ...unbindableCommands(root)]) {
        expectProgramRan(await exec.execute("opaque-full", { command: each, ...extra }));
      }
      expect(callGatewayTool).not.toHaveBeenCalled();
    });

    it("requests approval instead of refusing under an asking policy", async () => {
      setApprovals("allowlist");
      const exec = programTool("ask");
      expectProgramRan(await exec.execute("visible-program", { command: "node main.js" }));
      expect(callGatewayTool).not.toHaveBeenCalled();
      approve("allow-once");
      const result = await exec.execute("opaque-ask", { command });
      expect(vi.mocked(callGatewayTool).mock.calls.map(([method]) => method)).toContain(
        "exec.approval.request",
      );
      expectProgramRan(result);
    });

    it("runs allowlisted programs under an asking policy when approval cannot bind them", async () => {
      setApprovals("allowlist");
      const exec = programTool("ask");
      for (const each of unbindableCommands(root)) {
        expectProgramRan(await exec.execute("opaque-ask-unbindable", { command: each }));
      }
      expect(callGatewayTool).not.toHaveBeenCalled();
    });

    it("sends the program to the auto-reviewer as an allowlist miss", async () => {
      setApprovals("allowlist");
      const review = reviewer();
      expectProgramRan(await programTool("auto", review).execute("opaque-auto", { command }));
      expect(review).toHaveBeenCalledOnce();
      expect(review.mock.calls[0]?.[0]).toMatchObject({
        reason: "allowlist-miss",
        analysis: { parsed: true, allowlistMatched: true },
      });
    });
  });
});
