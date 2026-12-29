import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../test/helpers/temp-dir.js";
import { runCliProcessChild } from "./cli/cli-process-child.test-helpers.js";
import { createBuiltRuntime } from "./commands/doctor-config-preflight.process.test-support.js";
import {
  collectPackageReleases,
  PACKAGE_RELEASE_MIN_AGE_MS,
} from "./infra/package-release-retention.js";
import { createNodeEvalArgs, resolveTestNodeExecPath } from "./test-utils/node-process.js";
import { writeLauncher } from "./update/launcher.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("runs CLI commands before activation and follows the selected release afterward", async () => {
  const root = dirs.make("entry-release-forward-");
  const runtime = createBuiltRuntime(path.join(root, "node_modules"));
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(root, "openclaw.cmd"), "");
  } else {
    fs.symlinkSync(path.join(runtime, "openclaw.mjs"), path.join(root, "openclaw"));
  }
  const prefix = path.join(root, ".openclaw-work", "git-install");
  const launcher = await writeLauncher(prefix);
  const slot = path.join(prefix, "openclaw");
  fs.symlinkSync(runtime, slot, "junction");
  const run = (args = ["--version"], script = "dist/entry.js") =>
    runCliProcessChild({
      nodeExecutable: resolveTestNodeExecPath(),
      nodeArgs: [path.join(runtime, script), ...args],
      nodeArgsPolicy: "caller",
      cwd: runtime,
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        OPENCLAW_RELEASE_LAUNCHER_FORWARDED: undefined,
        PATH: [root, process.env.PATH].join(path.delimiter),
        OPENCLAW_HOME: root,
        OPENCLAW_STATE_DIR: undefined,
        OPENCLAW_CONFIG_PATH: undefined,
      },
      timeoutMs: 15_000,
    });

  const unforwarded = await run();
  expect(unforwarded.code, unforwarded.stderr).toBe(0);
  fs.writeFileSync(path.join(runtime, ".openclaw-launcher"), launcher);
  const before = await run();
  expect(before.code, before.stderr).toBe(0);
  const { version } = JSON.parse(fs.readFileSync(path.join(runtime, "package.json"), "utf8"));
  expect(before.stdout).toContain(`OpenClaw ${version}`);

  const selected = path.join(prefix, "releases", "selected", "openclaw");
  fs.mkdirSync(path.join(selected, "dist"), { recursive: true });
  const entry = path.join(selected, "dist", "entry.js");
  fs.writeFileSync(
    entry,
    'console.log("selected release", ...process.argv.slice(2)); process.exitCode = 17;',
  );
  fs.unlinkSync(slot);
  fs.symlinkSync(selected, slot, "junction");
  const after = await run();
  expect(after.stdout.trim(), after.stderr).toBe("selected release --version");
  expect(after.code).toBe(17);

  const rescue = await run(["--profile", "rescue", "doctor", "--fix"]);
  expect(rescue.code, rescue.stderr).toBe(17);
  fs.unlinkSync(path.join(runtime, ".openclaw-launcher"));
  const work = await run(["--profile", "work", "--version"], "openclaw.mjs");
  expect(work.stdout.trim(), work.stderr).toBe("selected release --profile work --version");
  const restart = await run(["--profile", "work", "gateway", "restart", "--help"]);
  expect(restart.code, restart.stderr).toBe(0);
  fs.renameSync(entry, entry + ".bak");
  const missing = await run(["--profile", "work", "--version"]);
  expect(missing.stdout, missing.stderr).toContain(`OpenClaw ${version}`);
  fs.renameSync(entry + ".bak", entry);
  fs.appendFileSync(launcher, "// local edit");
  const edited = await run(["--profile=work", "--version"]);
  expect(edited.stdout, edited.stderr).toContain(`OpenClaw ${version}`);
});

it("holds the release lease while a process started from a prepared release runs the CLI", async () => {
  const root = dirs.make("entry-release-lease-");
  const prefix = path.join(root, "git-install");
  const release = path.join(prefix, "releases", "r1", "openclaw");
  fs.mkdirSync(path.dirname(release), { recursive: true });
  fs.renameSync(createBuiltRuntime(root), release);
  // runCli lives in dist/cli; copy it so the module resolves inside the release, as installed.
  const cli = path.join(release, "dist", "cli");
  fs.rmSync(cli);
  fs.cpSync(path.resolve("dist", "cli"), cli, { recursive: true });
  fs.symlinkSync(release, path.join(prefix, "openclaw"), "junction");
  const leases = path.join(prefix, "releases", ".leases", "r1");
  const seen = path.join(root, "leases-at-exit");
  const probe = `import fs from "node:fs"; process.on("exit", () => fs.writeFileSync(${JSON.stringify(seen)}, String(fs.existsSync(${JSON.stringify(leases)}) ? fs.readdirSync(${JSON.stringify(leases)}).length : 0)));`;
  const result = await runCliProcessChild({
    nodeExecutable: resolveTestNodeExecPath(),
    nodeArgs: [
      `--import=data:text/javascript,${encodeURIComponent(probe)}`,
      path.join(release, "dist", "index.js"),
      "config",
      "file",
    ],
    nodeArgsPolicy: "caller",
    cwd: release,
    env: {
      ...process.env,
      NODE_OPTIONS: "",
      // The resident launcher forks with IPC, so the Gateway never re-spawns for the compile cache.
      NODE_DISABLE_COMPILE_CACHE: "1",
      OPENCLAW_RELEASE_LAUNCHER_FORWARDED: undefined,
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
    },
    timeoutMs: 15_000,
  });
  expect(result.code, result.stderr).toBe(0);
  expect(fs.readFileSync(seen, "utf8")).toBe("1");
  expect(fs.readdirSync(leases)).toEqual([]);
});

it("keeps the Windows task binding's release across Gateway switches until the launcher exits", async () => {
  const root = fs.realpathSync.native(dirs.make("task-launcher-lease-"));
  const prefix = path.join(root, "git-install");
  const slot = path.join(prefix, "openclaw");
  const original = path.join(prefix, "releases", "original");
  const release = path.join(original, "openclaw");
  fs.mkdirSync(original, { recursive: true });
  fs.renameSync(createBuiltRuntime(root), release);
  const binding = path.join(release, "dist", "process");
  fs.unlinkSync(binding);
  fs.cpSync(path.resolve("dist", "process"), binding, { recursive: true });
  fs.symlinkSync(release, slot, "junction");
  const child = spawn(
    resolveTestNodeExecPath(),
    createNodeEvalArgs(`
    import { bindWindowsTaskLauncher } from "./openclaw/dist/process/supervisor/service-child-windows-task-launcher.js";
    // The launcher continues even if the native lookup finds no CMD parent.
    try { bindWindowsTaskLauncher("cmd"); } catch {}
    process.stdin.resume();
    process.stdout.write("ready");
  `),
    { cwd: prefix, stdio: ["pipe", "pipe", "inherit"], timeout: 30_000 },
  );
  const exited = once(child, "exit");
  const previous = path.join(prefix, "releases", "previous", "openclaw");
  const collect = () =>
    collectPackageReleases({
      prefix,
      slot,
      keep: [previous],
      readOpenRuns: async () => [],
      now: Date.now() + 2 * PACKAGE_RELEASE_MIN_AGE_MS,
    });
  try {
    const [ready] = await Promise.race([once(child.stdout, "data"), exited]);
    expect(String(ready)).toBe("ready");
    const next = path.join(prefix, "releases", "next", "openclaw");
    for (const target of [previous, next]) {
      fs.mkdirSync(target, { recursive: true });
      fs.unlinkSync(slot);
      fs.symlinkSync(target, slot, "junction");
    }
    expect(await collect()).toEqual({ removed: [], warnings: [] });
    expect(fs.existsSync(binding)).toBe(true);
  } finally {
    child.stdin.end();
    await exited;
  }
  expect((await collect()).removed).toEqual([original]);
});
