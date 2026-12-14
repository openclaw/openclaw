import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { inspectOtherOpenClawProcesses } from "./openclaw-process-census.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const orphans = new Set<number>();
afterEach(async () => {
  await Promise.all([...orphans].map(killTree));
  orphans.clear();
});

async function killTree(root: number) {
  const tree = [root];
  for (const pid of tree) {
    tree.push(...childPids(pid));
  }
  for (const pid of tree) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await waitFor(() => tree.every((pid) => !readCommand(pid)));
}

const translated = process.arch === "x64" && os.cpus()[0]?.model.includes("Apple");
const native = process.platform === "darwin" && !translated;

async function startOrphan(
  cwd: string,
  command: string,
  script: string,
  ...args: string[]
): Promise<number> {
  const launcher = spawnSync(
    "/bin/sh",
    ["-c", '/bin/sh -c "$0" "$@" </dev/null >/dev/null 2>&1 & echo $!', script, ...args],
    { cwd, encoding: "utf8" },
  );
  const pid = Number(launcher.stdout.trim());
  expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
  orphans.add(pid);
  await waitFor(() => readCommand(pid) === command);
  return pid;
}

async function waitFor(ready: () => boolean) {
  for (let attempt = 0; attempt < 250 && !ready(); attempt++) {
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  expect(ready()).toBe(true);
}

function readCommand(pid: number): string {
  const result = spawnSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return result.stdout.trim();
}

function hasChild(pid: number): boolean {
  return childPids(pid).length > 0;
}

it.runIf(native)("finds a real non-Node process holding retained handoff paths", async () => {
  const retained = fs.realpathSync(dirs.make("handoff-census-"));
  const holder = await startOrphan(retained, "/bin/sleep 60", "exec /bin/sleep 60");
  const holding = inspectOtherOpenClawProcesses({
    runId: "census-native-run",
    artifactPaths: [retained],
  });
  expect(holding.error).toBeUndefined();
  expect(holding.matchingPids).toContain(holder);
  const unrelated = inspectOtherOpenClawProcesses({
    runId: "census-native-unrelated",
    artifactPaths: [`${retained}-unrelated`],
  });
  expect(unrelated.error).toBeUndefined();
  expect(unrelated.matchingPids).not.toContain(holder);
});

it.runIf(native)("does not report the inspector's own child processes", async () => {
  const retained = fs.realpathSync(dirs.make("handoff-census-self-"));
  const child = spawn("/bin/sh", ["-c", "/bin/sleep 60; :"], { cwd: retained, stdio: "ignore" });
  const closed = once(child, "close");
  try {
    await once(child, "spawn");
    const orphan = await startOrphan(retained, "/bin/sleep 60", "exec /bin/sleep 60");
    await waitFor(() => hasChild(child.pid!));
    const grandchildren = childPids(child.pid!);
    expect(grandchildren).toHaveLength(1);
    const observed = inspectOtherOpenClawProcesses({
      runId: "census-native-self",
      artifactPaths: [retained],
    });
    expect(observed.error).toBeUndefined();
    expect(observed.matchingPids).toContain(orphan);
    expect(observed.matchingPids).not.toContain(child.pid);
    expect(observed.matchingPids).not.toContain(grandchildren[0]);
    expect(observed.unverifiedPids).not.toContain(child.pid);
  } finally {
    await killTree(child.pid!);
    await closed;
  }
});

it.runIf(native)(
  "reports only shared-root holders that may have started before the family deadline",
  async () => {
    const root = fs.realpathSync(dirs.make("handoff-census-root-"));
    const runId = "census-native-deadline-run";
    const deadline = Date.now() - 60_000;
    const runHolder = await startOrphan(
      root,
      `/bin/sh -c /bin/sleep 60; : ${runId}`,
      "/bin/sleep 60; :",
      runId,
    );
    const rootHolder = await startOrphan(root, "/bin/sleep 60", "exec /bin/sleep 60");
    await waitFor(() => hasChild(runHolder));
    const references = { runId, artifactPaths: [root], sharedRoots: [root] };

    const settled = inspectOtherOpenClawProcesses({ ...references, familyDeadline: deadline });
    expect(settled.error).toBeUndefined();
    expect(settled.matchingPids).toContain(runHolder);
    expect(settled.matchingPids).not.toContain(rootHolder);

    const recent = inspectOtherOpenClawProcesses({
      ...references,
      familyDeadline: Date.now() + 60_000,
    });
    expect(recent.matchingPids).toEqual(expect.arrayContaining([runHolder, rootHolder]));
    expect(inspectOtherOpenClawProcesses(references).matchingPids).toContain(rootHolder);
  },
);

it.runIf(native)(
  "releases a retained runtime only from processes that can never be its updater",
  async () => {
    const root = fs.realpathSync(dirs.make("census-non-updater-"));
    const runtime = path.join(root, "openclaw-update-runtime-Native");
    const pkg = path.join(root, "openclaw");
    fs.mkdirSync(runtime);
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "openclaw" }));
    const titled = (title: string) =>
      `process.title = ${JSON.stringify(title)}; setInterval(() => {}, 1e9)`;
    fs.writeFileSync(
      path.join(pkg, "openclaw.mjs"),
      `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(titled("openclaw"))}], { stdio: "ignore" });
setInterval(() => {}, 1e9);`,
    );
    const idle = ["-e", "setInterval(() => {}, 1e9)"];
    const helper = path.join(root, "helper");
    const app = path.join(root, "OpenClaw.app/Contents/MacOS/OpenClaw");
    fs.mkdirSync(path.dirname(app), { recursive: true });
    fs.symlinkSync(process.execPath, helper);
    fs.symlinkSync(process.execPath, app);
    const start = async (
      command: string,
      args: string[],
      ready: string,
      options: { cwd: string; env?: NodeJS.ProcessEnv; argv0?: string },
    ) => {
      const pid = spawn(command, args, { ...options, stdio: "ignore" }).pid!;
      orphans.add(pid);
      await waitFor(() => readCommand(pid) === ready);
      return pid;
    };
    const launchedChild = async (launcher: number) => {
      await waitFor(() => childPids(launcher).some((pid) => readCommand(pid) === "openclaw"));
      return childPids(launcher)[0]!;
    };

    const nodeLauncherArgs = [path.join(pkg, "openclaw.mjs"), "node", "run"];
    const nodeLauncher = await start(
      process.execPath,
      nodeLauncherArgs,
      [process.execPath, ...nodeLauncherArgs].join(" "),
      { cwd: root },
    );
    const released = new Set([
      nodeLauncher,
      await launchedChild(nodeLauncher),
      await start(helper, idle, [helper, ...idle].join(" "), {
        cwd: root,
        env: { ...process.env, OPENCLAW_SERVICE_MARKER: "openclaw" },
      }),
      await start(app, idle, [app, ...idle].join(" "), { cwd: "/" }),
      await start(
        process.execPath,
        ["-e", titled("openclaw-node-worker")],
        "openclaw-node-worker",
        { cwd: root },
      ),
    ]);
    const shell = await start(
      "/bin/sh",
      ["-c", `"$0" -e '${titled("openclaw")}'; :`, process.execPath],
      `/bin/sh -c "$0" -e '${titled("openclaw")}'; : ${process.execPath}`,
      { cwd: root },
    );
    const retained = [
      await start(process.execPath, ["-e", titled("openclaw")], "openclaw", { cwd: runtime }),
      await launchedChild(shell),
      await start(process.execPath, idle, [app, ...idle].join(" "), { cwd: "/", argv0: app }),
    ];

    const result = inspectOtherOpenClawProcesses(runtime);
    expect(result).not.toHaveProperty("error");
    const pids = "pids" in result ? result.pids : [];
    expect(pids).toEqual(expect.arrayContaining(retained));
    expect(pids.filter((pid) => released.has(pid))).toEqual([]);
  },
);

function childPids(pid: number): number[] {
  const result = spawnSync("/usr/bin/pgrep", ["-P", String(pid)], { encoding: "utf8" });
  return result.stdout.split(/\s+/u).filter(Boolean).map(Number);
}
