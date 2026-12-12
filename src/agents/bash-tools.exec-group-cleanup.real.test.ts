import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { waitForDead } from "../../test/helpers/process-wait.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  captureExecRequestOwners,
  readExecRequestOwners,
  withExecRequestOwners,
  withExecRequestTurn,
} from "../infra/exec-request-context.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { getSpawnBroker } from "../process/spawn-broker/context.js";
import {
  bindInheritedNativeProcessOwner,
  getInheritedNativeProcessOwner,
} from "../process/supervisor/inherited-process-lineage.js";
import { createProcessSupervisor } from "../process/supervisor/supervisor.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { withEnvAsync } from "../test-utils/env.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { createWorkerPlacementTools } from "../worker/worker-placement-tools.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { adoptExecSurvivors } from "./bash-process-adopted.js";
import {
  captureExecRequestCancellation,
  registerOneShotExecScopeCleanup,
  stopSessionExecProcesses,
} from "./bash-process-control.js";
import { getSession, listRunningSessions } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { createProcessTool } from "./bash-tools.process.js";

const nativeIdentity = vi.hoisted(
  (): { observe?: () => void; reject?: (pid: number) => void } => ({}),
);
vi.mock("@openclaw/proc-safe/identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openclaw/proc-safe/identity")>();
  return {
    ...actual,
    readProcessIdentity: (...args: Parameters<typeof actual.readProcessIdentity>) => {
      nativeIdentity.observe?.();
      nativeIdentity.reject?.(args[0]);
      return actual.readProcessIdentity(...args);
    },
  };
});

vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => supervisor,
}));
let supervisor: ReturnType<typeof createProcessSupervisor>;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const started: number[] = [];
beforeEach(() => {
  supervisor = createProcessSupervisor();
});
afterEach(async () => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  await supervisor.shutdown();
  resetProcessRegistryForTests();
  vi.restoreAllMocks();
});

/** Fail only fresh identity inspection after the real adopted birth has been captured. */
function observeIdentityFailure() {
  let unavailablePid: number | undefined;
  const failed = vi.fn(() => {
    throw Object.assign(new Error("synthetic identity read failure"), { code: "EIO" });
  });
  nativeIdentity.reject = (pid) => {
    if (pid === unavailablePid) {
      failed();
    }
  };
  const readFile = fs.readFile.bind(fs);
  const reads = vi
    .spyOn(fs, "readFile")
    .mockImplementation(async (...args: Parameters<typeof readFile>) => {
      if (unavailablePid !== undefined && args[0] === `/proc/${unavailablePid}/stat`) {
        failed();
      }
      return await readFile(...args);
    });
  return {
    failed,
    async fail(pid: number) {
      if (process.platform === "linux") {
        await expect(readFile(`/proc/${pid}/stat`, "utf8")).resolves.toEqual(expect.any(String));
      }
      unavailablePid = pid;
    },
    recover() {
      unavailablePid = undefined;
    },
    [Symbol.dispose]() {
      delete nativeIdentity.reject;
      reads.mockRestore();
    },
  };
}

const MAX_SERVICES_PER_SESSION = 16;
const byNumber = (left: number | undefined, right: number | undefined) =>
  (left ?? 0) - (right ?? 0);
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const node = quote(process.execPath);
const sleeper = `${node} -e 'setTimeout(() => {}, 60000)'`;

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return true;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  return check();
}

function testEnv(cwd: string, serviceMarker?: string) {
  return {
    OPENCLAW_SERVICE_MARKER: serviceMarker,
    OPENCLAW_STATE_DIR: path.join(cwd, "state"),
    OPENCLAW_HOME: cwd,
    OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
    SHELL: "/bin/sh",
  };
}

function firstPid(text: string): number {
  const pid = Number(/PID=(\d+)/.exec(text)?.[1]);
  expect(pid).toBeGreaterThan(1);
  started.push(pid);
  return pid;
}

function aggregated(details: { status: string; aggregated?: string }): string {
  return details.aggregated ?? "";
}

/** OpenClaw's notes about a finished command, kept apart from the command's output. */
function warningText(details: { status: string; warningText?: string }): string {
  return details.warningText ?? "";
}

function hostExec(cwd: string, scopeKey: string, allowBackground = false) {
  return createExecTool({
    host: "gateway",
    mode: "full",
    ask: "off",
    allowBackground,
    notifyOnExit: false,
    scopeKey,
    cwd,
  });
}

function runningIn(scopeKey: string) {
  return listRunningSessions().filter((session) => session.scopeKey === scopeKey);
}

it.skipIf(process.platform === "win32")(
  "tracks 20 completed commands past the service cap and retains their owners until cleanup",
  async () => {
    const cwd = tempDirs.make("exec-group-cleanup-");
    const scopeKey = "agent:main:exec-group-cleanup";
    const fixture = path.join(cwd, "command.cjs");
    await fs.writeFile(
      fixture,
      `const { spawn, execFileSync } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], {
  stdio: ["ignore", "ignore", "ignore", 3],
});
child.unref();
child.once("spawn", () => {
  const grandparent = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(process.ppid)], { encoding: "utf8" }).trim());
  process.stdout.write(JSON.stringify([child.pid, process.ppid, grandparent]) + "\\n");
});
`,
    );
    const helpers: number[] = [];
    const adopted: number[] = [];
    await withEnvAsync(testEnv(cwd, "exec-group-cleanup-test"), async () => {
      const exec = hostExec(cwd, scopeKey);
      await expect(exec.execute("invalid", { command: "printf bad\0command" })).rejects.toThrow(
        /NUL bytes|null bytes/,
      );
      const corrected = await exec.execute("corrected", {
        command: "printf '<%s>\\n' '' '\\0'\ncat <<'EOF'\nheredoc\\0\nEOF",
      });
      expect(corrected.details).toMatchObject({
        status: "completed",
        exitCode: 0,
        aggregated: "<>\n<\\0>\nheredoc\\0\n",
      });
      for (let call = 0; call < 20; call += 1) {
        const result = await exec.execute(`exec-${call}`, {
          command: `exec ${node} ${quote(fixture)}`,
        });
        expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
        // The output is exactly what the command wrote, so a program can parse it whole.
        const [survivor, ...group]: number[] = JSON.parse(aggregated(result.details));
        expect(
          [survivor, ...group].every((pid) => Number.isSafeInteger(pid) && (pid ?? 0) > 1),
        ).toBe(true);
        started.push(survivor!);
        // Every survivor is reported and tracked; capacity never stops one.
        expect(warningText(result.details)).toMatch(new RegExp(`pid ${survivor} .*as session `));
        expect(JSON.stringify(result.content)).toContain(`pid ${survivor} `);
        adopted.push(survivor!);
        // The direct native owner has a shared caller, not an owned relay above it.
        const hosts = new Set([process.pid, getSpawnBroker()?.pid]);
        helpers.push(...group.filter((pid) => !hosts.has(pid)));
      }
      expect(helpers.every((pid) => isPidAlive(pid))).toBe(true);
      expect(adopted.filter((pid) => !isPidAlive(pid))).toEqual([]);
      // Adopted survivors are ordinary background sessions of this session.
      expect(
        runningIn(scopeKey)
          .map((session) => session.pid)
          .toSorted(byNumber),
      ).toEqual(adopted.toSorted(byNumber));
      const processTool = createProcessTool({ scopeKey });
      const listed = await processTool.execute("list", { action: "list" });
      expect(listed.details).toMatchObject({
        sessions: expect.arrayContaining(adopted.map((pid) => expect.objectContaining({ pid }))),
      });
      // process kill stops one by identity.
      const target = runningIn(scopeKey).find((session) => session.pid === adopted[0])!;
      await processTool.execute("kill", { action: "kill", sessionId: target.id });
      expect(await waitFor(() => !isPidAlive(adopted[0]!) && target.exited)).toBe(true);
      expect(target.exitReason).toBe("manual-cancel");
      // A process that exits on its own drops out within one reap interval.
      process.kill(adopted[1]!, "SIGKILL");
      expect(await waitFor(() => runningIn(scopeKey).length === adopted.length - 2, 7_000)).toBe(
        true,
      );
      // Gateway stop ends what is left.
      await supervisor.shutdown();
      expect(await waitFor(() => adopted.every((pid) => !isPidAlive(pid)))).toBe(true);
      expect(await waitFor(() => helpers.every((pid) => !isPidAlive(pid)))).toBe(true);
    });
  },
  120_000,
);

it.skipIf(process.platform === "win32")(
  "keeps shell-backgrounded, nohup and double-forked processes after a completed call but stops them on timeout",
  async () => {
    const cwd = tempDirs.make("exec-detached-styles-");
    const scopeKey = "agent:main:exec-detached-styles";
    const daemon = await writeDaemon(cwd);
    await withEnvAsync(testEnv(cwd, "exec-detached-styles-test"), async () => {
      const exec = hostExec(cwd, scopeKey);
      const survivors: number[] = [];
      for (const command of [
        `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
        `nohup ${sleeper} >/dev/null 2>&1 & echo PID=$!`,
        `${sleeper} & echo PID=$!`,
        // The root prints what its descendant recorded; later descendant output is discarded.
        `${node} ${quote(daemon)} daemon.pid && cat daemon.pid`,
      ]) {
        const result = await exec.execute("style", { command, timeoutSeconds: 30 });
        expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
        survivors.push(firstPid(aggregated(result.details)));
      }
      await exec.execute("next", { command: "true" });
      expect(survivors.filter((pid) => !isPidAlive(pid))).toEqual([]);

      // Timeout is still foreground cleanup: everything the command started stops.
      const timedOut = await exec.execute("timeout", {
        command: `${sleeper} >/dev/null 2>&1 & echo PID=$!; exec ${sleeper}`,
        timeoutSeconds: 1,
      });
      expect(timedOut.details).toMatchObject({ status: "failed" });
      const killed = firstPid(aggregated(timedOut.details));
      expect(await waitFor(() => !isPidAlive(killed))).toBe(true);
      expect(survivors.filter((pid) => !isPidAlive(pid))).toEqual([]);
      // Session reset or delete stops what the session's commands left running.
      // macOS has no subreaper, so a daemon that left the group is not seen or tracked there.
      await stopSessionExecProcesses([scopeKey], () => {});
      const tracked = process.platform === "linux" ? survivors : survivors.slice(0, 3);
      expect(await waitFor(() => tracked.every((pid) => !isPidAlive(pid)))).toBe(true);
    });
  },
);

async function writeDaemon(cwd: string): Promise<string> {
  const daemon = path.join(cwd, "daemon.cjs");
  // Classic daemon: an intermediate starts a new session and exits, so the
  // service is re-parented away from the command (to the Linux subreaper or init).
  await fs.writeFile(
    daemon,
    `const { spawn } = require("node:child_process");
if (process.argv[2] === "middle") {
  const service = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
  service.unref();
  require("node:fs").writeFileSync(process.argv[3], "PID=" + service.pid + "\\n");
  process.exit(0);
}
const middle = spawn(process.execPath, [__filename, "middle", process.argv[2]], { detached: true, stdio: "ignore" });
middle.on("exit", () => process.exit(0));
`,
  );
  return daemon;
}

it.skipIf(process.platform !== "linux")(
  "a timeout still stops setsid and double-forked children on Linux",
  async () => {
    const cwd = tempDirs.make("exec-timeout-escapees-");
    const daemon = await writeDaemon(cwd);
    await withEnvAsync(testEnv(cwd, "exec-timeout-escapees-test"), async () => {
      const exec = hostExec(cwd, "agent:main:exec-timeout-escapees");
      const result = await exec.execute("timeout", {
        command: `setsid ${sleeper} >/dev/null 2>&1 < /dev/null & echo PID=$!; ${node} ${quote(daemon)} daemon.pid && cat daemon.pid; exec ${sleeper}`,
        timeoutSeconds: 2,
      });
      expect(result.details).toMatchObject({ status: "failed" });
      const pids = [...aggregated(result.details).matchAll(/PID=(\d+)/g)].map((match) =>
        Number(match[1]),
      );
      expect(pids).toHaveLength(2);
      started.push(...pids);
      expect(await waitFor(() => pids.every((pid) => !isPidAlive(pid)))).toBe(true);
    });
  },
);

it.skipIf(process.platform === "win32")(
  "one-shot run cleanup hands off services, prints them, and stops in-flight commands",
  async () => {
    const cwd = tempDirs.make("exec-one-shot-");
    const scopeKey = "agent:main:exec-one-shot";
    const cleanups: Array<(reason: string) => Promise<void>> = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await withEnvAsync(testEnv(cwd), async () => {
      using identity = observeIdentityFailure();
      registerOneShotExecScopeCleanup(
        { oneShotCliRun: true, registerRunCleanup: (cleanup) => cleanups.push(cleanup) },
        scopeKey,
      );
      const exec = hostExec(cwd, scopeKey, true);
      const outputPid = async (details: unknown) => {
        const { sessionId } = details as { sessionId: string };
        await waitFor(() => /PID=\d+/.test(getSession(sessionId)?.aggregated ?? ""));
        return firstPid(getSession(sessionId)?.aggregated ?? "");
      };
      const service = await exec.execute("service", {
        command: `echo PID=$$; exec ${sleeper}`,
        background: true,
      });
      // A deliberate service has no default timeout.
      expect(JSON.stringify(service.content)).not.toContain("Automatic stop");
      const leftRunning = await exec.execute("left-running", {
        command: `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
      });
      const leftRunningPid = firstPid(aggregated(leftRunning.details));
      const inFlight = await exec.execute("in-flight", {
        command: `echo PID=$$; exec ${sleeper}`,
        yieldMs: 10,
      });
      expect(service.details).toMatchObject({ status: "running" });
      expect(inFlight.details).toMatchObject({ status: "running" });
      const servicePid = await outputPid(service.details);
      const inFlightPid = await outputPid(inFlight.details);
      expect(cleanups).toHaveLength(1);
      await identity.fail(leftRunningPid);
      await cleanups[0]!("run-end");
      identity.recover();
      expect(await waitFor(() => !isPidAlive(inFlightPid))).toBe(true);
      const printed = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(printed).toContain(`pid ${servicePid}`);
      expect(printed).toContain(`pid ${leftRunningPid}`);
      expect(printed).not.toContain(`pid ${inFlightPid}`);
      // The one-shot exit hands everything off: even the host stop leaves them running.
      await supervisor.shutdown();
      expect(isPidAlive(servicePid)).toBe(true);
      expect(isPidAlive(leftRunningPid)).toBe(true);
    });
  },
);

it.skipIf(process.platform === "win32")(
  "handed-off services that log per request still answer 20 requests 10 s after the run ends",
  async () => {
    const cwd = tempDirs.make("exec-one-shot-stdio-");
    const scopeKey = "agent:main:exec-one-shot-stdio";
    const server = path.join(cwd, "server.cjs");
    await fs.writeFile(
      server,
      `const http = require("node:http");
const s = http.createServer((req, res) => { console.log("request " + req.url); console.error("served " + req.url); res.end("ok"); });
s.listen(0, "127.0.0.1", () => {
  if (process.argv[2]) require("node:fs").writeFileSync(process.argv[2], "PORT=" + s.address().port + "\\n");
  console.log("PORT=" + s.address().port);
});
`,
    );
    const cleanups: Array<(reason: string) => Promise<void>> = [];
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await withEnvAsync(testEnv(cwd), async () => {
      registerOneShotExecScopeCleanup(
        { oneShotCliRun: true, registerRunCleanup: (cleanup) => cleanups.push(cleanup) },
        scopeKey,
      );
      const exec = hostExec(cwd, scopeKey, true);
      const service = await exec.execute("service", {
        command: `exec ${node} ${quote(server)}`,
        background: true,
      });
      const { sessionId } = service.details as { sessionId: string };
      await waitFor(() => /PORT=\d+/.test(getSession(sessionId)?.aggregated ?? ""));
      const servicePort = Number(/PORT=(\d+)/.exec(getSession(sessionId)!.aggregated)![1]);
      // Plain `&` keeps the command's own stdout and stderr pipes.
      const plain = await exec.execute("plain", {
        command: `${node} ${quote(server)} plain.port & while [ ! -s plain.port ]; do sleep 0.1; done; cat plain.port`,
      });
      const plainPort = Number(/PORT=(\d+)/.exec(aggregated(plain.details))![1]);
      started.push(...listRunningSessions().flatMap((session) => session.pid ?? []));
      await cleanups[0]!("run-end");
      await new Promise((resolve) => {
        setTimeout(resolve, 10_000);
      });
      for (const port of [servicePort, plainPort]) {
        for (let request = 0; request < 20; request += 1) {
          const response = await fetch(`http://127.0.0.1:${port}/${request}`);
          expect(response.status).toBe(200);
        }
      }
    });
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "tracks every survivor of one command past the cap without blocking a declared service",
  async () => {
    const cwd = tempDirs.make("exec-cap-");
    const scopeKey = "agent:main:exec-cap";
    let reap: (() => unknown) | undefined;
    let drivingReaper = false;
    const ownerReads: Promise<unknown>[] = [];
    let completedReads = 0;
    const readFile = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementation((...args: Parameters<typeof readFile>) => {
      const owned = (new Error().stack ?? "").includes("supervisor/released-processes");
      const pending = readFile(...args);
      if (owned) {
        ownerReads.push(pending);
        const complete = () => {
          completedReads++;
        };
        void pending.then(complete, complete);
      }
      return pending;
    });
    const drainReaper = async () => {
      await vi.waitFor(async () => {
        const reads = [...ownerReads];
        await Promise.allSettled(reads);
        await setImmediate();
        expect(ownerReads).toHaveLength(reads.length);
      });
    };
    const interval = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation((callback, delay, ...args) => {
      if ((new Error().stack ?? "").includes("supervisor/released-processes")) {
        reap = () => callback(...args);
        return interval(() => {
          if (!drivingReaper) {
            return callback(...args);
          }
        }, delay);
      }
      return interval(callback, delay, ...args);
    });
    await withEnvAsync(testEnv(cwd, "exec-cap-test"), async () => {
      const exec = hostExec(cwd, scopeKey, true);
      const fill = await exec.execute("fill", {
        command: `for i in $(seq 20); do ${sleeper} >/dev/null 2>&1 & echo PID=$!; done`,
      });
      const pids = [...aggregated(fill.details).matchAll(/PID=(\d+)/g)].map((match) =>
        Number(match[1]),
      );
      const output = warningText(fill.details);
      started.push(...pids);
      expect(pids).toHaveLength(20);
      const tracked = runningIn(scopeKey).map((session) => session.pid!);
      expect(tracked.toSorted(byNumber)).toEqual(pids.toSorted(byNumber));
      expect(reap).toBeTypeOf("function");
      // Twelve real owner callbacks represent one minute at the five-second interval.
      // Pause only this timer's automatic delivery; the OS and process identities stay real.
      drivingReaper = true;
      reap!();
      await drainReaper();
      let syncCalls = 0;
      let nativeIdentityCalls = 0;
      nativeIdentity.observe = () => {
        if ((new Error().stack ?? "").includes("supervisor/released-processes")) {
          nativeIdentityCalls++;
        }
      };
      try {
        using filesystem = observeMainThreadFs();
        for (let tick = 0; tick < 12; tick++) {
          const nativeBefore = nativeIdentityCalls;
          const asyncBefore = completedReads;
          reap!();
          await drainReaper();
          const linux = process.platform === "linux" || process.platform === "android";
          expect(
            nativeIdentityCalls - nativeBefore === tracked.length * (linux ? 1 : 2) ||
              completedReads - asyncBefore === tracked.length * 2,
          ).toBe(true);
        }
        syncCalls = filesystem
          .stacks()
          .filter(({ stack }) => stack.includes("supervisor/released-processes"))
          .reduce((total, { calls }) => total + calls, 0);
      } finally {
        delete nativeIdentity.observe;
        drivingReaper = false;
      }
      expect({
        syncCalls,
        nativeIdentityCalls:
          process.platform === "linux" || process.platform === "android" ? nativeIdentityCalls : 0,
      }).toEqual({ syncCalls: 0, nativeIdentityCalls: 0 });
      expect(output).not.toMatch(/Stopped/);
      for (const pid of pids) {
        expect(output).toContain(`pid ${pid}`);
      }
      // Survivors are tracked, not counted: a declared service still starts at once.
      const declared = await exec.execute("declared", {
        command: `echo PID=$$; exec ${sleeper}`,
        background: true,
      });
      expect(declared.details).toMatchObject({ status: "running" });
      const extra = await exec.execute("extra", {
        command: `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
      });
      const extraPid = firstPid(aggregated(extra.details));
      expect(warningText(extra.details)).toMatch(new RegExp(`pid ${extraPid} .*as session `));
      expect(isPidAlive(extraPid)).toBe(true);
      expect(tracked.filter((pid) => !isPidAlive(pid))).toEqual([]);
      // Ordinary foreground work still runs.
      const result = await exec.execute("foreground", { command: "echo ok" });
      expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
    });
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "reserves capacity across concurrent background starts",
  async () => {
    const cwd = tempDirs.make("exec-reserve-");
    const scopeKey = "agent:main:exec-reserve";
    await withEnvAsync(testEnv(cwd, "exec-reserve-test"), async () => {
      const exec = hostExec(cwd, scopeKey, true);
      for (let index = 1; index < MAX_SERVICES_PER_SESSION; index += 1) {
        await exec.execute(`fill-${index}`, { command: `exec ${sleeper}`, background: true });
      }
      // Survivors never count toward the limit of declared services.
      await exec.execute("survivor", { command: `${sleeper} >/dev/null 2>&1 & echo PID=$!` });
      started.push(...runningIn(scopeKey).flatMap((session) => session.pid ?? []));
      expect(runningIn(scopeKey)).toHaveLength(MAX_SERVICES_PER_SESSION);
      const starts = await Promise.allSettled(
        ["a", "b"].map((id) =>
          exec.execute(`start-${id}`, {
            command: `echo PID=$$; exec ${sleeper}`,
            background: true,
          }),
        ),
      );
      expect(starts.filter((start) => start.status === "fulfilled")).toHaveLength(1);
      expect(starts.filter((start) => start.status === "rejected")).toHaveLength(1);
      started.push(...runningIn(scopeKey).flatMap((session) => session.pid ?? []));
      expect(runningIn(scopeKey)).toHaveLength(MAX_SERVICES_PER_SESSION + 1);
      await expect(
        exec.execute("over-cap", { command: sleeper, background: true }),
      ).rejects.toThrow(/16 of 16 allowed services.*process list.*process kill/s);
    });
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "never stops or counts helpers a command leaves, and tracks a loop that keeps running",
  async () => {
    const cwd = tempDirs.make("exec-helpers-");
    const scopeKey = "agent:main:exec-helpers";
    await withEnvAsync(testEnv(cwd, "exec-helpers-test"), async () => {
      const exec = hostExec(cwd, scopeKey, true);
      for (let call = 0; call < 3; call += 1) {
        const result = await exec.execute(`helpers-${call}`, {
          command: "for i in $(seq 17); do sleep 0.5 & done; echo ok",
        });
        expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
        expect(JSON.stringify(result)).not.toMatch(/Stopped|could not confirm/i);
      }
      // Helpers that are still exiting never block a declared service.
      const declared = await exec.execute("declared", {
        command: `echo PID=$$; exec ${sleeper}`,
        background: true,
      });
      expect(declared.details).toMatchObject({ status: "running" });
      started.push(...runningIn(scopeKey).flatMap((session) => session.pid ?? []));
      // Helpers end on their own and their sessions drop out within one reap interval.
      expect(await waitFor(() => runningIn(scopeKey).length === 1, 8_000)).toBe(true);
      const loop = await exec.execute("loop", {
        command: "while :; do sleep 0.05; done >/dev/null 2>&1 & echo PID=$!",
      });
      const loopPid = firstPid(aggregated(loop.details));
      expect(runningIn(scopeKey).map((session) => session.pid)).toContain(loopPid);
    });
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "tracks a survivor's descendants in a new session, so stopping the session ends both",
  async () => {
    const cwd = tempDirs.make("exec-closure-");
    const scopeKey = "agent:main:exec-closure";
    const parent = path.join(cwd, "parent.cjs");
    // A shell-backgrounded parent starts a child in a new session and waits for it.
    await fs.writeFile(
      parent,
      `const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
require("node:fs").writeFileSync(process.argv[2], "PID=" + process.pid + " PID=" + child.pid + "\\n");
setTimeout(() => {}, 60000);
`,
    );
    await withEnvAsync(testEnv(cwd, "exec-closure-test"), async () => {
      const exec = hostExec(cwd, scopeKey);
      const result = await exec.execute("closure", {
        command: `${node} ${quote(parent)} pids >/dev/null 2>&1 & while [ ! -s pids ]; do sleep 0.1; done; cat pids`,
      });
      const pids = [...aggregated(result.details).matchAll(/PID=(\d+)/g)].map((m) => Number(m[1]));
      started.push(...pids);
      expect(pids).toHaveLength(2);
      expect(
        runningIn(scopeKey)
          .map((session) => session.pid)
          .toSorted(byNumber),
      ).toEqual(pids.toSorted(byNumber));
      await stopSessionExecProcesses([scopeKey], () => {});
      expect(await waitFor(() => pids.every((pid) => !isPidAlive(pid)))).toBe(true);
    });
  },
);

it.skipIf(process.platform !== "linux")(
  "tracks the child of a setsid shell the subreaper adopted",
  async () => {
    const cwd = tempDirs.make("exec-setsid-closure-");
    const scopeKey = "agent:main:exec-setsid-closure";
    await withEnvAsync(testEnv(cwd, "exec-setsid-closure-test"), async () => {
      const exec = hostExec(cwd, scopeKey);
      const result = await exec.execute("setsid", {
        command: `setsid sh -c '${sleeper.replaceAll("'", "'\\''")} & echo PID=$! > child.pid; wait' >/dev/null 2>&1 < /dev/null & while [ ! -s child.pid ]; do sleep 0.1; done; cat child.pid`,
      });
      const childPid = firstPid(aggregated(result.details));
      const tracked = runningIn(scopeKey).map((session) => session.pid);
      expect(tracked).toContain(childPid);
      const kill = vi.spyOn(process, "kill");
      await stopSessionExecProcesses([scopeKey], () => {});
      expect(await waitFor(() => !isPidAlive(childPid))).toBe(true);
      expect(await waitFor(() => runningIn(scopeKey).length === 0)).toBe(true);
      expect(
        kill.mock.calls.filter(
          ([pid, signal]) => tracked.includes(pid) && signal !== 0 && signal !== undefined,
        ),
      ).toEqual([]);
    });
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["signal-denied", "identity-unavailable", "retained-owner-unavailable"])(
  "keeps an adopted process tracked when explicit single-process kill is unconfirmed (%s)",
  async (failure) => {
    const cwd = tempDirs.make("exec-unconfirmed-");
    const scopeKey = "agent:main:exec-unconfirmed";
    await withExecRequestTurn({ identity: { runId: scopeKey, sessionId: scopeKey } }, async () => {
      await withEnvAsync(testEnv(cwd, "exec-unconfirmed-test"), async () => {
        const exec = createExecTool({
          host: "gateway",
          mode: "full",
          ask: "off",
          notifyOnExit: false,
          scopeKey,
          cwd,
          runId: scopeKey,
          sessionId: scopeKey,
        });
        using identity = observeIdentityFailure();
        let pid: number;
        if (failure === "retained-owner-unavailable") {
          const result = await exec.execute("survivor", {
            command: `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
          });
          pid = firstPid(aggregated(result.details));
        } else {
          const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
            stdio: "ignore",
          });
          pid = firstPid(`PID=${child.pid}`);
          const parent = withExecRequestOwners(
            createProcessSessionFixture({ id: "released", cwd }),
            captureExecRequestOwners({ runId: scopeKey, sessionId: scopeKey }),
          );
          parent.scopeKey = scopeKey;
          adoptExecSurvivors(parent, [{ pid }]);
        }
        const session = runningIn(scopeKey).find((candidate) => candidate.pid === pid)!;
        expect(session).toBeDefined();
        expect(readExecRequestOwners(session)?.length).toBe(1);
        const processTool = createProcessTool({ scopeKey });
        const ownerStop = session.requestCleanup
          ? vi.spyOn(session.requestCleanup, "stopTarget").mockResolvedValue({
              status: "uncertain",
              reason: "synthetic original-owner observation unavailable",
            })
          : undefined;
        if (failure === "identity-unavailable") {
          await identity.fail(pid);
          // Let the actual periodic reaper inspect the unavailable identity before Stop.
          await vi.waitFor(() => expect(identity.failed).toHaveBeenCalled(), { timeout: 6_000 });
          await setImmediate();
          expect(
            (await processTool.execute("observe", { action: "poll", sessionId: session.id }))
              .details,
          ).toMatchObject({ status: "running" });
        }
        const realKill = process.kill.bind(process);
        // Signals to this process are denied, as for a process that changed user.
        const denied = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
          if (
            failure === "signal-denied" &&
            target === pid &&
            signal !== 0 &&
            signal !== undefined
          ) {
            throw Object.assign(new Error("denied"), { code: "EPERM" });
          }
          return realKill(target, signal);
        });
        await processTool.execute("kill", { action: "kill", sessionId: session.id });
        await expect(session.adopted!.stop()).resolves.toMatchObject({ status: "uncertain" });
        expect(isPidAlive(pid)).toBe(true);
        expect(session.exited).toBe(false);
        expect(session.cleanupUncertain).toBe(true);
        expect(
          (await processTool.execute("confirm", { action: "poll", sessionId: session.id })).details,
        ).toMatchObject({ status: "running" });
        expect(session.aggregated).toContain(`could not confirm that pid ${pid} stopped`);
        expect(runningIn(scopeKey).map((candidate) => candidate.pid)).toContain(pid);
        if (failure === "identity-unavailable") {
          expect(
            denied.mock.calls.filter(([target, signal]) => target === pid && signal !== 0),
          ).toEqual([]);
        }
        // Once inspection and signals work again, retry stops it and settles the record.
        identity.recover();
        denied.mockRestore();
        ownerStop?.mockRestore();
        await processTool.execute("retry", { action: "kill", sessionId: session.id });
        await expect(session.adopted!.stop()).resolves.toEqual({ status: "stopped" });
        expect(await waitFor(() => !isPidAlive(pid) && session.exited)).toBe(true);
        const stop = captureExecRequestCancellation({ runId: scopeKey });
        stop.cancel();
        await expect(stop.settle()).resolves.toBeUndefined();
      });
    });
  },
  30_000,
);

it.skipIf(process.platform !== "linux")(
  "completes host exec above the former per-command quarter while shared capacity is unused",
  async () => {
    vi.spyOn(os, "totalmem").mockReturnValue(1024 ** 3);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(1024 ** 3);
    vi.spyOn(process.memoryUsage, "rss").mockReturnValue(0);
    const cwd = tempDirs.make("exec-shared-memory-");
    const fixture = path.join(cwd, "command.cjs");
    await fs.writeFile(
      fixture,
      `const allocation = Buffer.alloc(320 * 1024 ** 2, 1);
setTimeout(() => process.stdout.write(allocation[0] === 1 ? "memory-fit" : "corrupt"), 1500);
`,
    );
    await withEnvAsync(testEnv(cwd), async () => {
      const exec = createExecTool({
        host: "gateway",
        mode: "full",
        ask: "off",
        allowBackground: false,
        notifyOnExit: false,
        cwd,
      });
      const result = await exec.execute("memory", {
        command: `exec ${node} ${quote(fixture)}`,
        timeoutSeconds: 10,
      });
      expect(result.details).toMatchObject({
        status: "completed",
        exitCode: 0,
        aggregated: "memory-fit",
      });
    });
  },
);

it.skipIf(process.platform !== "linux")(
  "honors admitted Sandbox memory authority through worker exec while ignoring tool overrides",
  async () => {
    const cwd = tempDirs.make("worker-exec-memory-");
    vi.stubGlobal("WORKER_DEPLOY_BUILD", true);
    // A 1-byte host budget: a quarter of 4 bytes of RAM, half of what the Gateway leaves.
    vi.spyOn(os, "totalmem").mockReturnValue(4);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
    vi.spyOn(process.memoryUsage, "rss").mockReturnValue(2);
    try {
      await withEnvAsync(testEnv(cwd), async () => {
        for (const memoryBoundary of ["sandbox", undefined] as const) {
          const exec = createWorkerPlacementTools({
            policy: {
              workspaceOnly: true,
              readOnly: false,
              applyPatchEnabled: false,
              applyPatchWorkspaceOnly: true,
              imageSanitization: {},
            },
            cwd,
            containmentRoot: cwd,
            permissionMode: "full",
            execAuthority: { host: "gateway", security: "full", ask: "off", memoryBoundary },
            agentId: "main",
            sessionKey: "worker:memory-proof",
            sessionId: "memory-proof",
            runId: "memory-proof",
            github: {
              credentialScrubEnv: {},
              localIdentityEnv: {},
              excludedStoreNames: [],
              managedLocalIdentity: true,
            },
          }).find((tool) => tool.name === "exec")!;
          const result = await exec.execute("memory-proof", {
            command: "printf worker-before; sleep 2; printf worker-after",
            awaitResults: true,
            memoryBoundary: "sandbox",
            env: { WORKER_DEPLOY_BUILD: "true" },
          });
          if (memoryBoundary === "sandbox") {
            expect(result.details).toMatchObject({
              status: "completed",
              exitCode: 0,
              aggregated: "worker-beforeworker-after",
            });
          } else {
            expect(result.details).toMatchObject({ status: "failed" });
            expect(result.details).toMatchObject({
              aggregated: expect.stringContaining("shared host exec memory budget"),
            });
            expect(result.details).toMatchObject({
              aggregated: expect.not.stringContaining("worker-after"),
            });
          }
        }
      });
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps command text out of the shell's argv, so process matching cannot find the command itself",
  async () => {
    const cwd = tempDirs.make("exec-self-match-");
    const command = [
      "pgrep -f selfmatch7c1e >/dev/null && echo pgrep=found || echo pgrep=clear",
      "echo ps=$(sh -c 'ps -A -ww -o args=; :' selfmatch7c1e | grep -c '[s]elfmatch7c1e')",
      "echo inherited=$(sh -c 'echo ${OPENCLAW_EXEC_SCRIPT-unset}')",
      "exit 3",
    ].join("\n");
    for (const [shell, pty] of [
      ["/bin/sh", false],
      ["/bin/bash", true],
    ] as const) {
      await withEnvAsync({ ...testEnv(cwd), SHELL: shell }, async () => {
        const result = await hostExec(cwd, "agent:main:exec-self-match").execute("self-match", {
          command,
          pty,
        });
        expect(result.details).toMatchObject({ status: "completed", exitCode: 3 });
        expect(aggregated(result.details).replaceAll("\r", "")).toContain(
          "pgrep=clear\nps=1\ninherited=unset\n",
        );
      });
    }
  },
  30_000,
);

it.skipIf(process.platform === "win32")(
  "request Stop ends a child after its launcher exits during the turn",
  async () => {
    const cwd = tempDirs.make("exec-stop-child-");
    const identity = { sessionKey: "agent:main:stop-child" };
    await withEnvAsync(testEnv(cwd, "stop-child"), () =>
      withExecRequestTurn({ identity }, async () => {
        const result = await hostExec(cwd, identity.sessionKey).execute("launch", {
          command: `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
        });
        const pid = firstPid(aggregated(result.details));
        expect(isPidAlive(pid)).toBe(true);
        const stop = captureExecRequestCancellation(identity);
        expect(stop.cancel()).toBe(true);
        await stop.settle();
        expect(isPidAlive(pid)).toBe(false);
      }),
    );
  },
);

it.skipIf(process.platform !== "linux")(
  "ordinary Stop joins late retained adoption and can retry each failed child after the turn ends",
  async ({ signal }) => {
    const cwd = tempDirs.make("exec-stop-retry-");
    const identity = { sessionKey: "agent:main:stop-retry" };
    const blockedFile = path.join(cwd, "blocked.json");
    const attemptsFile = path.join(cwd, "attempts.jsonl");
    const nativeOwner = path.join(cwd, "native-owner.mjs");
    const originalOwner = getInheritedNativeProcessOwner();
    const ownerUrl =
      originalOwner ?? resolveRuntimeProcessEntrypointUrl("serviceChildGroupAnchor").href;
    await fs.writeFile(blockedFile, "[]");
    await fs.writeFile(attemptsFile, "");
    await fs.writeFile(
      nativeOwner,
      `import { appendFileSync, readFileSync } from "node:fs";
const blockedFile = ${JSON.stringify(blockedFile)};
const attemptsFile = ${JSON.stringify(attemptsFile)};
const kill = process.kill.bind(process);
process.kill = (pid, signal) => {
  if (signal === "SIGTERM" || signal === "SIGKILL") {
    const denied = JSON.parse(readFileSync(blockedFile, "utf8")).includes(pid);
    appendFileSync(attemptsFile, JSON.stringify({ owner: process.pid, pid, signal, denied }) + "\\n");
    if (denied) throw Object.assign(new Error("denied"), { code: "EPERM" });
  }
  return kill(pid, signal);
};
await import(${JSON.stringify(ownerUrl)});`,
    );
    const restoreOwner = bindInheritedNativeProcessOwner(pathToFileURL(nativeOwner).href);
    try {
      await withEnvAsync(testEnv(cwd, "stop-retry"), async () => {
        const unrelatedIdentity = { sessionKey: "agent:main:stop-retry-unrelated" };
        let unrelatedStop: ReturnType<typeof captureExecRequestCancellation> | undefined;
        const unrelatedResult = await withExecRequestTurn(
          { identity: unrelatedIdentity },
          async () => {
            const launched = await hostExec(cwd, unrelatedIdentity.sessionKey).execute(
              "unrelated",
              {
                command: `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
              },
            );
            unrelatedStop = captureExecRequestCancellation(unrelatedIdentity);
            return launched;
          },
        );
        const unrelated = firstPid(aggregated(unrelatedResult.details));
        const blocked = new Set<number>();
        const publishBlocked = () => fs.writeFile(blockedFile, JSON.stringify([...blocked]));
        const spawnRun = supervisor.spawn.bind(supervisor);
        const retry = async (first: boolean) => {
          const stop = captureExecRequestCancellation(identity);
          expect(stop.cancel()).toBe(first);
          await stop.settle();
        };
        const unconfirmed = /cleanup could not be confirmed/;
        let settlement: Promise<void> | undefined;
        using spawnSpy = vi.spyOn(supervisor, "spawn");
        spawnSpy.mockImplementationOnce(async (input) => {
          const run = await spawnRun(input);
          const wait = run.waitForSurvivors!;
          run.waitForSurvivors = async () => {
            const result = await wait();
            if (result?.length) {
              for (const child of result) {
                blocked.add(child.pid);
                started.push(child.pid);
              }
              await publishBlocked();
              settlement = expect(retry(true)).rejects.toThrow(unconfirmed);
            }
            return result;
          };
          return run;
        });
        await withExecRequestTurn({ identity }, async () => {
          const launch = `${sleeper} >/dev/null 2>&1 &`;
          await hostExec(cwd, identity.sessionKey).execute("launch", {
            command: `${launch} ${launch}`,
          });
          expect(blocked.size).toBe(2);
          await settlement;
        });
        const [first, second] = [...blocked];
        blocked.delete(first!);
        await publishBlocked();
        await expect(retry(false)).rejects.toThrow(unconfirmed);
        await waitForDead(first!, signal);
        expect(isPidAlive(first!)).toBe(false);
        expect(isPidAlive(second!)).toBe(true);
        blocked.clear();
        await publishBlocked();
        await retry(false);
        await waitForDead(second!, signal);
        expect(isPidAlive(second!)).toBe(false);
        await retry(false);
        expect(isPidAlive(unrelated)).toBe(true);
        const attempts = (await fs.readFile(attemptsFile, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { owner: number; pid: number; denied: boolean });
        expect(attempts.every((attempt) => attempt.owner !== process.pid)).toBe(true);
        for (const pid of [first, second]) {
          expect(attempts.some((attempt) => attempt.pid === pid && attempt.denied)).toBe(true);
          expect(attempts.filter((attempt) => attempt.pid === pid && !attempt.denied)).toHaveLength(
            1,
          );
        }
        expect(attempts.some((attempt) => attempt.pid === unrelated)).toBe(false);
        expect(unrelatedStop!.cancel()).toBe(true);
        await unrelatedStop!.settle();
        expect(isPidAlive(unrelated)).toBe(false);
      });
    } finally {
      await fs.writeFile(blockedFile, "[]");
      restoreOwner();
      if (originalOwner) {
        bindInheritedNativeProcessOwner(originalOwner);
      }
    }
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "ordinary Stop joins late non-retained adoption and can retry each failed child after the turn ends",
  async () => {
    const cwd = tempDirs.make("exec-stop-retry-");
    const identity = { sessionKey: "agent:main:stop-retry" };
    await withEnvAsync(testEnv(cwd, "stop-retry"), async () => {
      const blocked = new Set<number>();
      const kill = process.kill.bind(process);
      using killSpy = vi.spyOn(process, "kill");
      killSpy.mockImplementation((pid, signal) => {
        if (blocked.has(pid) && signal !== 0) {
          throw Object.assign(new Error("denied"), { code: "EPERM" });
        }
        return kill(pid, signal);
      });
      const spawnRun = supervisor.spawn.bind(supervisor);
      const retry = async (first: boolean) => {
        const stop = captureExecRequestCancellation(identity);
        expect(stop.cancel()).toBe(first);
        await stop.settle();
      };
      const unconfirmed = /cleanup could not be confirmed/;
      let settlement: Promise<void> | undefined;
      using spawnSpy = vi.spyOn(supervisor, "spawn");
      spawnSpy.mockImplementationOnce(async (input) => {
        const run = await spawnRun(
          input.mode === "child" ? { ...input, retainOwnerOnRootExit: undefined } : input,
        );
        const wait = run.waitForExtinction!;
        run.waitForExtinction = async () => {
          const result = await wait();
          if (result?.status === "released") {
            for (const child of result.survivors) {
              blocked.add(child.pid);
              started.push(child.pid);
            }
            settlement = expect(retry(true)).rejects.toThrow(unconfirmed);
          }
          return result;
        };
        return run;
      });
      await withExecRequestTurn({ identity }, async () => {
        const launch = `${sleeper} >/dev/null 2>&1 &`;
        await hostExec(cwd, identity.sessionKey).execute("launch", {
          command: `${launch} ${launch}`,
        });
        expect(blocked.size).toBe(2);
        await settlement;
      });
      const [first, second] = [...blocked];
      blocked.delete(first!);
      await expect(retry(false)).rejects.toThrow(unconfirmed);
      expect(isPidAlive(first!)).toBe(false);
      expect(isPidAlive(second!)).toBe(true);
      blocked.clear();
      await retry(false);
      expect(isPidAlive(second!)).toBe(false);
      await retry(false);
    });
  },
);

it.skipIf(process.platform === "win32").each(["request Stop", "access loss"])(
  "%s stops only the selected adopted survivor",
  async (cause) => {
    const cwd = tempDirs.make("exec-access-loss-survivor-");
    const scopeKey = "agent:main:access-loss-survivor";
    await withEnvAsync(testEnv(cwd, "access-loss-survivor"), async () => {
      let selectedStop: ReturnType<typeof captureExecRequestCancellation> | undefined;
      const launch = async (profileId: string) => {
        const turnResult = await withExecRequestTurn(
          {
            identity: {
              runId: profileId,
              sessionKey: scopeKey,
              sessionId: "physical-survivor",
              agentId: "main",
              initiatingPersonalOperator: createTestOperatorAuthority({ profileId, scopes: [] }),
            },
          },
          async () => {
            const result = await createExecTool({
              host: "gateway",
              mode: "full",
              ask: "off",
              notifyOnExit: false,
              scopeKey,
              cwd,
              runId: profileId,
              sessionId: "physical-survivor",
            }).execute(profileId, {
              command: `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
            });
            if (profileId === "selected") {
              selectedStop = captureExecRequestCancellation({ runId: profileId });
            }
            return result;
          },
        );
        return firstPid(aggregated(turnResult.details));
      };
      const selected = await launch("selected");
      const unrelated = await launch("unrelated");
      const idleStop = captureExecRequestCancellation({ sessionKey: scopeKey });
      expect(idleStop.cancel()).toBe(false);
      await idleStop.settle();
      expect(isPidAlive(selected)).toBe(true);
      expect(isPidAlive(unrelated)).toBe(true);
      expect(captureExecRequestCancellation({ runId: "selected" }).cancel()).toBe(false);
      const stopped =
        cause === "request Stop"
          ? selectedStop!
          : captureExecRequestCancellation(
              {},
              (identity) => identity.initiatingPersonalOperator?.profileId === "selected",
              { includeIndependentServices: true },
            );
      expect(stopped.cancel()).toBe(true);
      await stopped.settle();
      expect(await waitFor(() => !isPidAlive(selected))).toBe(true);
      expect(isPidAlive(unrelated)).toBe(true);
    });
  },
  120_000,
);

it
  .skipIf(process.platform === "win32")
  .each(["tracked-pair", "adopted-after-grace", "fork-during-grace", "parent-retired"] as const)(
  "request Stop uses one retained owner for %s",
  async (mode) => {
    const cwd = tempDirs.make("exec-retained-group-");
    const scopeKey = "agent:main:retained-group";
    const fixture = path.join(cwd, "survivor.cjs");
    const pidsFile = path.join(cwd, "pids.json");
    const termsFile = path.join(cwd, "terms");
    await fs.writeFile(
      fixture,
      `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const pids = ${JSON.stringify(pidsFile)};
const terms = ${JSON.stringify(termsFile)};
const mode = ${JSON.stringify(mode)};
const term = () => fs.appendFileSync(terms, process.pid + "\\n");
if (process.argv[2] === "child") {
  process.on("SIGTERM", term);
  fs.writeFileSync(pids, JSON.stringify({ parent: Number(process.argv[3]), child: process.pid }));
  process.send("ready");
  process.disconnect();
} else {
  const spawnChild = () => {
    const child = spawn(process.execPath, [__filename, "child", String(process.pid)], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    child.unref();
    return child;
  };
  process.on("SIGTERM", () => {
    term();
    if (mode === "tracked-pair") {
      process.exit(0);
    } else if (mode !== "adopted-after-grace") {
      spawnChild().once("message", () => process.exit(0));
    }
  });
  if (mode === "tracked-pair" || mode === "adopted-after-grace") {
    spawnChild();
  } else {
    fs.writeFileSync(pids, JSON.stringify({ parent: process.pid }));
  }
}
setInterval(() => {}, 1000);
`,
    );
    await withEnvAsync(testEnv(cwd, "retained-group"), async () => {
      let cancellation: ReturnType<typeof captureExecRequestCancellation> | undefined;
      const turnResult = await withExecRequestTurn(
        { identity: { runId: "retained", sessionId: "physical", sessionKey: scopeKey } },
        async () => {
          const result = await createExecTool({
            host: "gateway",
            mode: "full",
            ask: "off",
            notifyOnExit: false,
            scopeKey,
            cwd,
            runId: "retained",
            sessionId: "physical",
          }).execute("retained", {
            command: `${node} ${quote(fixture)} >/dev/null 2>&1 & while [ ! -s ${quote(pidsFile)} ]; do sleep 0.05; done; cat ${quote(pidsFile)}`,
          });
          cancellation = captureExecRequestCancellation({ runId: "retained" });
          return result;
        },
      );
      expect(turnResult.details).toMatchObject({ status: "completed", exitCode: 0 });
      const initial = JSON.parse(aggregated(turnResult.details)) as {
        parent: number;
        child?: number;
      };
      started.push(initial.parent, ...(initial.child ? [initial.child] : []));
      expect(
        runningIn(scopeKey)
          .map((session) => session.pid)
          .toSorted(byNumber),
      ).toEqual(Object.values(initial).toSorted(byNumber));
      if (mode === "parent-retired") {
        const parent = runningIn(scopeKey).find((session) => session.pid === initial.parent)!;
        await createProcessTool({ scopeKey }).execute("kill-parent", {
          action: "kill",
          sessionId: parent.id,
        });
        await expect(parent.adopted!.stop()).resolves.toEqual({ status: "stopped" });
        await vi.waitFor(async () => {
          const descendant = JSON.parse(await fs.readFile(pidsFile, "utf8")) as { child?: number };
          expect(descendant.child).toBeGreaterThan(1);
          expect(isPidAlive(descendant.child!)).toBe(true);
        });
        expect(runningIn(scopeKey)).toEqual([]);
      }
      const kill = vi.spyOn(process, "kill");
      expect(cancellation!.cancel()).toBe(true);
      await cancellation!.settle();
      const final = JSON.parse(await fs.readFile(pidsFile, "utf8")) as {
        parent: number;
        child: number;
      };
      started.push(final.child);
      expect(final.child).toBeGreaterThan(1);
      expect(await waitFor(() => !isPidAlive(final.parent) && !isPidAlive(final.child))).toBe(true);
      const terms = (await fs.readFile(termsFile, "utf8"))
        .trim()
        .split("\n")
        .map(Number)
        .toSorted(byNumber);
      expect(terms.filter((pid) => pid === final.parent)).toEqual([final.parent]);
      const childTerms = terms.filter((pid) => pid === final.child);
      if (mode === "fork-during-grace") {
        expect(childTerms.length).toBeLessThanOrEqual(1);
      } else if (mode === "adopted-after-grace" && process.platform === "linux") {
        expect(childTerms).toEqual([]);
      } else {
        expect(childTerms).toEqual([final.child]);
      }
      expect(terms.filter((pid) => pid !== final.parent && pid !== final.child)).toEqual([]);
      expect(
        kill.mock.calls.filter(
          ([pid, signal]) =>
            Object.values(final).includes(pid) && signal !== 0 && signal !== undefined,
        ),
      ).toEqual([]);
    });
  },
  60_000,
);
