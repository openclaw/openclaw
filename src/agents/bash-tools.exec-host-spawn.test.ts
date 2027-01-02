import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { sanitizeHostExecEnv, setGatewayCredentialEnvKeys } from "../infra/host-env-security.js";
import { createMainThreadStallMonitor, getMainThreadTaskName } from "../infra/main-thread-stall.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import { bindHostExecShell, prepareHostExecSpawn } from "./bash-tools.exec-host-spawn.js";

vi.mock("./shell-utils.js", async (original) => ({
  ...(await original<typeof import("./shell-utils.js")>()),
  getShellConfig: async () => ({ shell: "/bin/bash", args: ["-c"] }),
}));
vi.mock("./shell-snapshot.js", async (original) => {
  const actual = await original<typeof import("./shell-snapshot.js")>();
  return {
    ...actual,
    maybeWrapCommandWithShellSnapshot: vi.fn(actual.maybeWrapCommandWithShellSnapshot),
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreMocksAndEnvs);

it.each([false, true])("launches the inspected shell with pty=%s", async (usePty) => {
  const { maybeWrapCommandWithShellSnapshot } = await import("./shell-snapshot.js");
  vi.mocked(maybeWrapCommandWithShellSnapshot).mockImplementationOnce(
    async ({ command }) => command,
  );
  const shellArgv = [
    "C:\\PowerShell\\7\\pwsh.exe",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
  ] as const;
  const command = "Write-Output 'two words'";
  const prepared = await prepareHostExecSpawn({
    command,
    shellArgv,
    workdir: tempDirs.make("openclaw-selected-shell-"),
    env: {},
    usePty,
  });
  expect(prepared.argv).toEqual([...shellArgv, command]);
});

it.skipIf(process.platform === "win32")(
  "allows only the newly required credential removal from a pending shell request",
  async () => {
    const home = tempDirs.make("openclaw-credential-reload-");
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
    vi.stubEnv("HOOK_SOURCE", "fixture");
    const env = { OPENCLAW_SHELL: "exec", HOOK_SOURCE: "fixture", LANG: "C" };
    const request = { command: "env", workdir: home, env };
    const shellBinding = await bindHostExecShell(request);
    const spawn = (environment: Record<string, string>) =>
      prepareHostExecSpawn({ ...request, env: environment, shellBinding, usePty: false });
    setGatewayCredentialEnvKeys("host-spawn-test", ["HOOK_SOURCE"]);
    try {
      await expect(spawn({ ...env, LANG: "POSIX" })).rejects.toThrow(/environment changed/i);
      await expect(spawn({ ...env, HOOK_SOURCE: "other" })).rejects.toThrow(/environment changed/i);
      const { maybeWrapCommandWithShellSnapshot } = await import("./shell-snapshot.js");
      vi.mocked(maybeWrapCommandWithShellSnapshot).mockImplementationOnce(
        async ({ command }) => command,
      );
      const prepared = await spawn(env);
      expect(prepared.env).not.toHaveProperty("HOOK_SOURCE");
      expect(prepared.env.LANG).toBe("C");
    } finally {
      setGatewayCredentialEnvKeys("host-spawn-test", []);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps naturally present priority paths available during startup capture",
  async () => {
    const home = tempDirs.make("openclaw-snapshot-priority-");
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "snapshot-hook"),
      "#!/bin/sh\nprintf '%s\\n' 'snapshot_hook_ready() { printf ready; }'\n",
      { mode: 0o700 },
    );
    fs.writeFileSync(path.join(home, ".bashrc"), 'eval "$(snapshot-hook)"\n');
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
    vi.stubEnv("OPENCLAW_EXEC_SHELL_SNAPSHOT", "1");
    vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
    const earlier = path.join(home, "earlier");
    fs.mkdirSync(earlier);
    const login = path.join(home, "login");
    fs.mkdirSync(login);
    fs.symlinkSync("/bin/bash", path.join(login, "bash"));
    vi.stubEnv("SHELL", "bash");
    const request = {
      command: "snapshot_hook_ready",
      workdir: home,
      env: {
        ...sanitizeHostExecEnv({ baseEnv: process.env }),
        PATH: [earlier, login, process.env.PATH].join(path.delimiter),
        OPENCLAW_SHELL: "exec",
      },
      shellPathBaseline: process.env.PATH,
      pathPrepend: [bin],
    };
    const shellBinding = await bindHostExecShell(request);
    expect(shellBinding.config.shell).toBe(path.join(login, "bash"));
    const prepared = await prepareHostExecSpawn({
      ...request,
      shellBinding,
      usePty: false,
    });
    const argv = prepared.argv;
    const result = spawnSync(argv[0]!, argv.slice(1), {
      cwd: prepared.cwd,
      env: prepared.env,
      encoding: "utf8",
    });
    expect({ status: result.status, output: result.stdout }).toEqual({
      status: 0,
      output: "ready",
    });
    shellBinding.assertPinned();
    fs.symlinkSync("/bin/sh", path.join(earlier, "bash"));
    expect(() => shellBinding.assertPinned()).toThrow(/shell changed/i);
  },
);

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "runs an execute-only private shell and refuses a later revision",
  async () => {
    const home = tempDirs.make("openclaw-private-shell-");
    const shell = path.join(home, "sh");
    fs.copyFileSync("/bin/sh", shell);
    fs.chmodSync(shell, 0o111);
    vi.stubEnv("SHELL", shell);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
    const request = {
      command: 'test /proc/$$/exe -ef "$HOME/sh" && printf ready',
      workdir: home,
      env: { HOME: home, OPENCLAW_SHELL: "exec" },
      usePty: false,
    };
    expect(() => fs.accessSync(shell, fs.constants.R_OK)).toThrow();
    const shellBinding = await bindHostExecShell(request);
    const prepare = () =>
      prepareHostExecSpawn({ ...request, shellBinding, execCommand: request.command });
    const launch = await prepare();
    const argv = launch.argv;
    const ran = spawnSync(argv[0]!, argv.slice(1), { env: launch.env, encoding: "utf8" });
    expect(ran).toMatchObject({ status: 0, stdout: "ready" });
    fs.chmodSync(shell, 0o711);
    await expect(prepare()).rejects.toThrow(/shell changed/i);
  },
);

it.skipIf(process.platform === "win32").each([
  { durable: false, github: false },
  { durable: false, github: true },
  { durable: true, github: true },
  { durable: true, github: false },
])(
  "checks the final shell after handoff (durable $durable, GitHub $github)",
  async ({ durable, github }) => {
    const home = tempDirs.make("openclaw-deferred-shell-");
    const shell = path.join(home, "sh");
    const profile = path.join(home, "profile");
    if (github) {
      fs.mkdirSync(profile, { mode: 0o700 });
      fs.writeFileSync(path.join(profile, "hosts.yml"), "github.com:\n  oauth_token: synthetic\n", {
        mode: 0o600,
      });
    }
    fs.symlinkSync("/bin/sh", shell);
    vi.stubEnv("SHELL", shell);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
    const params = {
      command: github ? 'test -n "$GH_TOKEN" && printf ok' : 'test -z "$GH_TOKEN" && printf ok',
      workdir: home,
      env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", OPENCLAW_SHELL: "exec" },
      githubProfileDir: github ? profile : undefined,
      durable,
      usePty: false,
    };
    const shellBinding = await bindHostExecShell(params);
    const launch = await prepareHostExecSpawn({
      ...params,
      shellBinding,
      execCommand: params.command,
    });
    const argv = launch.argv;
    const input = await launch.input?.();
    const run = () =>
      spawnSync(argv[0]!, argv.slice(1), {
        env: launch.env,
        cwd: home,
        input,
        encoding: "utf8",
      });
    expect(run().stdout).toBe("ok");
    fs.unlinkSync(shell);
    fs.writeFileSync(shell, "#!/bin/sh\nprintf changed\n", { mode: 0o700 });
    const blocked = run();
    expect(blocked.stdout).toBe("");
    expect(blocked.stderr).toMatch(/shell changed/);
    expect(blocked.status).toBe(1);
  },
);

it.skipIf(Boolean(process.versions.bun))(
  "attributes a blocked snapshot preparation continuation and restores the caller's context",
  async () => {
    const { maybeWrapCommandWithShellSnapshot } = await import("./shell-snapshot.js");
    let now = 0;
    const monitor = createMainThreadStallMonitor(() => now);
    monitor.setEventLoopSampling(true);
    vi.mocked(maybeWrapCommandWithShellSnapshot).mockImplementationOnce(async ({ command }) => {
      await Promise.resolve();
      expect(getMainThreadTaskName()).toBe("exec:spawn-prepare");
      now += 1_200;
      return command;
    });
    try {
      const prepared = await prepareHostExecSpawn({
        command: "printf synthetic",
        workdir: "/synthetic/workspace",
        env: {},
        usePty: false,
      });
      expect(prepared.argv).toEqual([
        "/bin/bash",
        "-c",
        'eval "unset OPENCLAW_EXEC_SCRIPT;\n$OPENCLAW_EXEC_SCRIPT"',
      ]);
      expect(prepared.env.OPENCLAW_EXEC_SCRIPT).toBe("printf synthetic");
      expect(getMainThreadTaskName()).toBeUndefined();
      expect(monitor.drain().stalls).toContainEqual(
        expect.objectContaining({ task: "exec:spawn-prepare", elapsedMs: 1_200 }),
      );
    } finally {
      monitor.stop();
    }
  },
);
