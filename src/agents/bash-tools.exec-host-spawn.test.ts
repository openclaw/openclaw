import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { sanitizeHostExecEnv } from "../infra/host-env-security.js";
import { createMainThreadStallMonitor, getMainThreadTaskName } from "../infra/main-thread-stall.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import { bindHostExecShell, prepareHostExecSpawn } from "./bash-tools.exec-host-spawn.js";

vi.mock("./shell-utils.js", async (original) => ({
  ...(await original<typeof import("./shell-utils.js")>()),
  getShellConfig: async () => ({ shell: "/bin/bash", args: ["-c"] }),
}));
vi.mock("./shell-snapshot.js", async (original) => ({
  ...(await original<typeof import("./shell-snapshot.js")>()),
  maybeWrapCommandWithShellSnapshot: vi.fn(),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreMocksAndEnvs);

it.skipIf(process.platform === "win32")(
  "keeps naturally present priority paths available during startup capture",
  async () => {
    const { maybeWrapCommandWithShellSnapshot } = await import("./shell-snapshot.js");
    const actual =
      await vi.importActual<typeof import("./shell-snapshot.js")>("./shell-snapshot.js");
    vi.mocked(maybeWrapCommandWithShellSnapshot).mockImplementation(
      actual.maybeWrapCommandWithShellSnapshot,
    );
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
    const login = path.join(home, "login");
    fs.mkdirSync(login);
    fs.symlinkSync("/bin/bash", path.join(login, "bash"));
    vi.stubEnv("SHELL", "bash");
    const request = {
      command: "snapshot_hook_ready",
      workdir: home,
      env: {
        ...sanitizeHostExecEnv({ baseEnv: process.env }),
        PATH: login + path.delimiter + process.env.PATH,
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
    const result = spawnSync(prepared.argv[0]!, prepared.argv.slice(1), {
      cwd: prepared.cwd,
      env: prepared.env,
      encoding: "utf8",
    });
    expect({ status: result.status, output: result.stdout }).toEqual({
      status: 0,
      output: "ready",
    });
  },
);

it.skipIf(Boolean(process.versions.bun))(
  "attributes a blocked snapshot preparation continuation and restores the caller's context",
  async () => {
    const { maybeWrapCommandWithShellSnapshot } = await import("./shell-snapshot.js");
    let now = 0;
    const monitor = createMainThreadStallMonitor(() => now);
    monitor.setEventLoopSampling(true);
    vi.mocked(maybeWrapCommandWithShellSnapshot).mockImplementation(async ({ command }) => {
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
