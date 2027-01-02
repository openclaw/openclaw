import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { writeGitReleaseLauncher } from "../infra/git-release-launcher.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { isManagedReleaseLauncher, writeLauncher, TRIAL_BUDGET_MS } from "./launcher.js";
import type { Trial } from "./store.js";

async function switchLink(target: string, prefix: string) {
  const slot = path.join(prefix, "openclaw");
  await fs.rm(slot, { force: true });
  await fs.symlink(path.resolve(prefix, target), slot, "junction");
}
async function readTrial(prefix: string): Promise<Trial> {
  return JSON.parse(await fs.readFile(path.join(prefix, "releases", ".trial"), "utf8")) as Trial;
}
async function writeTrial(trial: Trial, prefix: string) {
  await fs.writeFile(path.join(prefix, "releases", ".trial"), JSON.stringify(trial));
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

async function fixture(
  newSource: string,
  oldSource = "console.log('OLD'); ready();",
  stop = "process.exit(23)",
) {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-launcher-"));
  cleanups.push(() => fs.rm(state, { recursive: true, force: true }));
  const prefix = path.join(state, "git-install");
  const common = `
    if (process.env.OPENCLAW_RELEASE_LAUNCHER_FORWARDED !== '1') throw new Error('release forwarding loop guard missing');
    process.on('message', message => { if (message.type === 'openclaw.stop') { console.log('STOP'); ${stop}; } });
    const ready = () => process.send({type:'openclaw.ready',buildId:'new-build'});
    process.on('message', message => { if (message.type === 'openclaw.trial') console.log('READY ' + JSON.stringify(message.trial)); });
  `;
  for (const [id, source] of [
    ["old", oldSource],
    ["new", newSource],
  ]) {
    const root = path.join(prefix, "releases", id!, "openclaw");
    await fs.mkdir(path.join(root, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ type: "module", version: "1.0.0" }),
    );
    await fs.writeFile(path.join(root, "dist", "index.js"), common + source);
    await fs.writeFile(
      path.join(root, "dist", "entry.js"),
      "if (process.env.OPENCLAW_RELEASE_LAUNCHER_FORWARDED !== '1') throw new Error('release forwarding loop guard missing'); console.log('ENTRY ' + JSON.stringify(process.argv.slice(2)))",
    );
  }
  await switchLink("releases/old/openclaw", prefix);
  const launcher = await writeLauncher(prefix);
  const clock = path.join(state, "clock.mjs");
  await fs.writeFile(
    clock,
    `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    if (process.argv[1] === ${JSON.stringify(launcher)}) {
      let child;
      const fork = childProcess.fork;
      childProcess.fork = (...args) => {
        if (args[2]?.windowsHide) console.log("NO NEW CONSOLE");
        child = fork(...args);
        child.on("message", message => {
          if (message.type === "openclaw.trial") {
            setImmediate(() => console.log("MIGRATION SETTLED"));
          }
        });
        return child;
      };
      syncBuiltinESMExports();
      let now = Date.now();
      Date.now = () => now;
      const timers = new Map();
      const schedule = globalThis.setTimeout;
      const cancel = globalThis.clearTimeout;
      globalThis.setTimeout = (callback, delay, ...args) => {
        if (delay < 1) return schedule(callback, delay, ...args);
        const timer = schedule(() => {}, 2147483647);
        timers.set(timer, { at: now + delay, run: () => callback(...args) });
        console.log("TIMER " + delay);
        return timer;
      };
      globalThis.clearTimeout = (timer) => { timers.delete(timer); cancel(timer); };
      let input = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", chunk => {
        input += chunk;
        while (input.includes("\\n")) {
          const end = input.indexOf("\\n");
          const command = JSON.parse(input.slice(0, end));
          input = input.slice(end + 1);
          if (command.advance) {
            const until = now + command.advance;
            for (const [timer, task] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
              if (task.at > until) break;
              now = task.at;
              clearTimeout(timer);
              task.run();
            }
            now = until;
          }
          if (command.send && child.connected) child.send(command.send, () => {});
          console.log("CLOCK " + command.label);
        }
      });
    }
    `,
  );
  return { state, prefix, launcher, clock };
}

function start(
  launcher: string,
  args = ["gateway", "run"],
  clock?: string,
  env?: NodeJS.ProcessEnv,
  executable = process.execPath,
) {
  const child = spawn(
    executable,
    [...(clock ? ["--import", pathToFileURL(clock).href] : []), launcher, ...args],
    {
      stdio: "pipe",
      env: { ...process.env, ...env, NODE_OPTIONS: "" },
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = once(child, "exit");
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  });
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

async function output(child: ChildProcessWithoutNullStreams, text: string, current: () => string) {
  if (current().includes(text)) {
    return;
  }
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const onData = () => {
    if (current().includes(text)) {
      resolve();
    }
  };
  const onExit = () => reject(new Error(`Launcher exited before ${text}: ${current()}`));
  child.stdout.on("data", onData);
  child.once("exit", onExit);
  try {
    await promise;
  } finally {
    child.stdout.off("data", onData);
    child.off("exit", onExit);
  }
}

async function pending(prefix: string) {
  const trial: Trial = {
    v: 2,
    phase: "pending",
    createdAt: 0,
    attempts: 0,
    runId: "test-run",
    target: "releases/new/openclaw",
    previous: "releases/old/openclaw",
    version: "2.0.0",
    buildId: "new-build",
  };
  await writeTrial(trial, prefix);
  return trial;
}

async function writeManifest(
  prefix: string,
  files: readonly { live: string; preimage: string | null }[],
) {
  const file = path.join(prefix, "releases", "new", ".restore");
  await fs.writeFile(file, JSON.stringify({ v: 1, runId: "test-run", files }));
  return file;
}

describe("resident update launcher", () => {
  it("runs a selected CLI entry that is already awaiting the launcher", async () => {
    const { prefix, launcher } = await fixture("ready();");
    const entry = path.join(prefix, "releases", "old", "openclaw", "dist", "entry.js");
    await fs.writeFile(
      entry,
      `
        if (process.env.OPENCLAW_RELEASE_LAUNCHER_FORWARDED !== '1') {
          await import(${JSON.stringify(pathToFileURL(launcher).href)});
        } else {
          console.log(JSON.stringify(process.argv.slice(2)));
        }
      `,
    );
    const run = start(
      entry,
      ["update", "status"],
      undefined,
      { OPENCLAW_RELEASE_LAUNCHER_FORWARDED: "" },
      resolveTestNodeExecPath(),
    );
    expect(await once(run.child, "close"), run.stderr()).toEqual([0, null]);
    expect(run.stdout()).toBe('["update","status"]\n');
  });

  it.runIf(process.platform === "linux").each([
    { name: "limits memory arenas for a systemd service", arenas: "2" },
    { name: "keeps the service value for memory arenas", value: "4", arenas: "4" },
    {
      name: "leaves memory arenas alone when a terminal names the unit",
      invocation: undefined,
      arenas: "undefined",
    },
    {
      name: "leaves memory arenas alone on macOS",
      platform: "darwin",
      arenas: "undefined",
    },
    {
      name: "leaves memory arenas alone on Windows",
      platform: "win32",
      arenas: "undefined",
    },
  ])("$name", async ({ arenas, value, platform = "linux", ...service }) => {
    const { state, launcher } = await fixture(
      "",
      "console.log(`ARENAS ${process.env.MALLOC_ARENA_MAX}`); ready();",
    );
    const host = path.join(state, "platform.mjs");
    await fs.writeFile(
      host,
      `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`,
    );
    const running = start(launcher, undefined, host, {
      OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway",
      INVOCATION_ID: "invocation" in service ? service.invocation : "service-start",
      MALLOC_ARENA_MAX: value,
    });
    await output(running.child, `ARENAS ${arenas}\n`, running.stdout);
  });

  it("commits a pending trial only after the new child announces ready", async () => {
    const { prefix, launcher } = await fixture("ready();");
    await pending(prefix);
    const run = start(launcher, [
      "--profile",
      "test",
      "gateway",
      "--port",
      "1234",
      "run",
      "--task-supervisor",
      "--task-supervisor-child=65536",
    ]);
    await output(run.child, "READY", run.stdout);
    expect(await readTrial(prefix)).toMatchObject({
      phase: "committed",
      attempts: 1,
      outcome: { status: "succeeded", buildId: "new-build" },
    });
    expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(
      path.join(prefix, "releases/new/openclaw"),
    );
  });

  it("measures Gateway downtime from the old child's exit to the new child's ready", async () => {
    const { prefix, launcher } = await fixture(
      "setTimeout(ready, 200);",
      "console.log('OLD'); process.stdin.once('data', () => process.exit(0));",
    );
    const run = start(launcher);
    await output(run.child, "OLD", run.stdout);
    await pending(prefix);
    run.child.stdin.write("restart\n");
    await output(run.child, '"phase":"committed"', run.stdout);
    const { outcome } = await readTrial(prefix);
    expect(outcome).toMatchObject({ status: "succeeded", downtimeMs: expect.any(Number) });
    expect(outcome?.downtimeMs).toBeGreaterThanOrEqual(150);
    expect(outcome?.downtimeMs).toBeLessThan(60_000);
  });

  it("keeps no-manifest legacy image, addition, and orphan-companion recovery", async () => {
    const { state, prefix, launcher } = await fixture(
      `
        import fs from 'node:fs';
        const trial = JSON.parse(fs.readFileSync(new URL('../../../.trial', import.meta.url), 'utf8'));
        if (trial.attempts === 1) console.error('[gateway] startup phase: cli.bootstrap.admission.plugin-config starting total=20ms');
        console.error('candidate exploded'); process.exit(1);
      `,
    );
    const database = path.join(state, "state.sqlite");
    const added = path.join(state, "added.sqlite");
    await fs.writeFile(database, "new state");
    await fs.writeFile(database + ".pre-new-build", "old state");
    await fs.writeFile(database + "-wal", "orphan WAL");
    await fs.writeFile(added, "added");
    await fs.writeFile(
      path.join(state, ".upgraded-new-build.json"),
      JSON.stringify({ ops: [{ kind: "add", live: added }] }),
    );
    await pending(prefix);
    const run = start(launcher);
    await output(run.child, "OLD", run.stdout);
    expect(await fs.readFile(database, "utf8")).toBe("old state");
    await expect(fs.stat(database + "-wal")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(added)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(
      path.join(prefix, "releases/old/openclaw"),
    );
    expect(await readTrial(prefix)).toMatchObject({
      phase: "rolled-back",
      attempts: 2,
      outcome: {
        status: "rolled-back",
        reason: expect.stringMatching(
          /^new build failed to start; attempt 1, last startup phase: cli\.bootstrap\.admission\.plugin-config .*exit 1\); attempt 2, last startup phase: unknown .*exit 1\)$/,
        ),
        stderrTail: expect.stringContaining("candidate exploded"),
      },
    });
  });

  it("restores only the target manifest, including external files, without consuming global add receipts", async () => {
    const { state, prefix, launcher } = await fixture("process.exit(78);");
    const external = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-external-restore-"));
    cleanups.push(() => fs.rm(external, { recursive: true, force: true }));
    const database = path.join(state, "state.sqlite");
    const outside = path.join(external, "store.sqlite");
    const added = path.join(state, "boot-created.sqlite");
    const later = path.join(state, "runtime-created.sqlite");
    for (const [file, value] of [
      [database, "candidate"],
      [database + ".pre-new-build", "original"],
      [database + "-wal", "candidate WAL"],
      [outside, "external candidate"],
      [outside + ".original", "external original"],
      [added, "boot created"],
      [later, "later user data"],
    ]) {
      await fs.writeFile(file!, value!);
    }
    const stale = path.join(state, ".upgraded-new-build.json");
    const receipt = JSON.stringify({ ops: [{ kind: "add", live: later }] });
    await fs.writeFile(stale, receipt);
    await writeManifest(prefix, [
      { live: database, preimage: database + ".pre-new-build" },
      { live: outside, preimage: outside + ".original" },
      { live: database + "-wal", preimage: null },
      { live: added, preimage: null },
    ]);
    await pending(prefix);

    const run = start(launcher);
    await output(run.child, "OLD", run.stdout);

    expect(await fs.readFile(later, "utf8")).toBe("later user data");
    expect(await fs.readFile(stale, "utf8")).toBe(receipt);
    expect(await fs.readFile(database, "utf8")).toBe("original");
    expect(await fs.readFile(outside, "utf8")).toBe("external original");
    await expect(fs.stat(added)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(database + "-wal")).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readTrial(prefix)).phase).toBe("rolled-back");
  });

  it("keeps stale same-build receipts outside the current legacy trial window", async () => {
    const { state, prefix, launcher } = await fixture("process.exit(78);");
    const later = path.join(state, "runtime-created.sqlite");
    await fs.writeFile(later, "later user data");
    const applied = path.join(state, ".upgraded-new-build.json");
    await fs.writeFile(applied, JSON.stringify({ ops: [{ kind: "add", live: later }] }));
    const work = path.join(state, ".upgrade-new-build-old");
    await fs.mkdir(work);
    const plan = path.join(work, "plan.json");
    await fs.writeFile(
      plan,
      JSON.stringify({ ops: [{ kind: "add", live: later, next: path.join(work, "consumed") }] }),
    );
    const createdAt =
      Math.max((await fs.stat(applied)).ctimeMs, (await fs.stat(work)).ctimeMs) + 2000;
    const trial = await pending(prefix);
    await switchLink(trial.target, prefix);
    await writeTrial({ ...trial, phase: "trial", attempts: 2, createdAt }, prefix);

    const run = start(launcher);
    await output(run.child, "OLD", run.stdout);

    expect(await fs.readFile(later, "utf8")).toBe("later user data");
    expect(await fs.stat(applied)).toBeDefined();
    expect(await fs.stat(plan)).toBeDefined();
  });

  it("replays a manifest restore after an image rename was already completed", async () => {
    const { state, prefix, launcher } = await fixture("process.exit(78);");
    const first = path.join(state, "first");
    const second = path.join(state, "second");
    const added = path.join(state, "addition");
    await fs.writeFile(first, "first original");
    await fs.writeFile(second, "second candidate");
    await fs.writeFile(second + ".original", "second original");
    await fs.writeFile(added, "candidate addition");
    await writeManifest(prefix, [
      { live: first, preimage: first + ".already-consumed" },
      { live: second, preimage: second + ".original" },
      { live: added, preimage: null },
    ]);
    const trial = await pending(prefix);
    await switchLink(trial.target, prefix);
    await writeTrial(
      {
        ...trial,
        phase: "restoring",
        outcome: { status: "rolled-back", reason: "candidate failed", at: Date.now() },
      },
      prefix,
    );
    const run = start(launcher);
    await output(run.child, "OLD", run.stdout);
    expect(await fs.readFile(first, "utf8")).toBe("first original");
    expect(await fs.readFile(second, "utf8")).toBe("second original");
    await expect(fs.stat(added)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readTrial(prefix)).phase).toBe("rolled-back");
  });

  it.each(["json", "version", "missing-image"] as const)(
    "fails visibly on a %s manifest instead of starting an unverified fallback",
    async (mode) => {
      const { state, prefix, launcher } = await fixture(
        "process.exit(78);",
        "console.log('OLD'); process.exit(78);",
      );
      const live = path.join(state, "live");
      await fs.writeFile(live, "unchanged");
      const file = await writeManifest(prefix, [{ live, preimage: live + ".missing" }]);
      if (mode !== "missing-image") {
        await fs.writeFile(
          file,
          mode === "json" ? "{" : JSON.stringify({ v: 2, runId: "test-run", files: [] }),
        );
      }
      await pending(prefix);
      const run = start(launcher);
      const closed = once(run.child, "close");
      expect((await closed)[0]).toBe(1);
      expect(run.stderr()).toContain("Invalid update restore manifest");
      expect(run.stdout()).not.toContain("OLD");
      expect(await fs.readFile(live, "utf8")).toBe("unchanged");
      expect((await readTrial(prefix)).phase).toBe("trial");
    },
  );

  it("restarts a serving release exiting 78 after 1, 2 and 5 seconds", async () => {
    const { prefix, launcher, clock } = await fixture("console.log('START'); process.exit(78);");
    await switchLink("releases/new/openclaw", prefix);
    const run = start(launcher, undefined, clock);
    let starts = 1;
    for (const delay of [1000, 2000, 5000]) {
      await output(run.child, `TIMER ${delay}\n`, run.stdout);
      run.child.stdin.write(
        JSON.stringify({ advance: delay - 1, label: `before-${delay}` }) + "\n",
      );
      await output(run.child, `CLOCK before-${delay}`, run.stdout);
      expect(run.stdout().match(/START/g)).toHaveLength(starts);
      run.child.stdin.write(JSON.stringify({ advance: 1, label: `after-${delay}` }) + "\n");
      const nextDelay = delay === 1000 ? 2000 : delay === 2000 ? 5000 : 10000;
      await output(run.child, `TIMER ${nextDelay}\n`, run.stdout);
      expect(run.stdout().match(/START/g)).toHaveLength(++starts);
    }
    expect(run.stdout().match(/NO NEW CONSOLE/g) ?? []).toHaveLength(starts);
  });

  it("rolls back a trial whose new build refuses the configuration with exit 78", async () => {
    const { prefix, launcher } = await fixture(
      "console.error('[gateway] startup phase: cli.bootstrap.admission.live-owner starting total=10ms'); console.error('x'.repeat(9000)); process.exitCode = 78; process.disconnect();",
    );
    await pending(prefix);
    const run = start(launcher);
    await output(run.child, "OLD", run.stdout);
    expect(await readTrial(prefix)).toMatchObject({
      phase: "rolled-back",
      outcome: {
        status: "rolled-back",
        reason: expect.stringMatching(
          /^new build refused the configuration \(exit 78\); attempt 1, last startup phase: cli\.bootstrap\.admission\.live-owner \(PID \d+, \d+ ms, exit 78\)$/,
        ),
        stderrTail: expect.not.stringContaining("admission.live-owner"),
      },
    });
    expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(
      path.join(prefix, "releases/old/openclaw"),
    );
    run.child.kill("SIGTERM");
    await run.exited;
  });

  it("restarts an unrequested zero exit immediately and forwards stop with the child's code", async () => {
    const { prefix, launcher } = await fixture(`
      import fs from 'node:fs';
      const count = new URL('../count', import.meta.url);
      if (!fs.existsSync(count)) { fs.writeFileSync(count, 'once'); process.exit(0); }
      console.log('SECOND');
    `);
    await switchLink("releases/new/openclaw", prefix);
    const run = start(launcher);
    await output(run.child, "SECOND", run.stdout);
    run.child.kill("SIGTERM");
    expect((await run.exited)[0]).toBe(23);
    expect(run.stdout()).toContain("STOP");
  });

  it.skipIf(process.platform === "win32")(
    "passes a dev reset only to the first Gateway start, including after a launcher reload",
    async () => {
      const { prefix, launcher } = await fixture(`
        import fs from 'node:fs';
        const count = new URL('../count', import.meta.url);
        console.log('ARGV ' + JSON.stringify(process.argv.slice(2)));
        if (fs.existsSync(count)) console.log('SECOND');
        else {
          fs.writeFileSync(count, 'once');
          const file = new URL('../../../../openclaw-launcher.mjs', import.meta.url);
          fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('\\n', "\\nconsole.log('LAUNCHER ' + JSON.stringify(process.argv.slice(3)));\\n"));
          process.exit(0);
        }
      `);
      await switchLink("releases/new/openclaw", prefix);
      const argv = ["--dev", "gateway", "--reset", "--raw-stream-path", "--reset", "--reset"];
      const run = start(launcher, argv);
      await output(run.child, "SECOND", run.stdout);
      expect(run.stdout().match(/^(?:ARGV|LAUNCHER) .*$/gm)).toEqual([
        `ARGV ${JSON.stringify(argv)}`,
        'LAUNCHER ["--dev","gateway","--raw-stream-path","--reset"]',
        'ARGV ["--dev","gateway","--raw-stream-path","--reset"]',
      ]);
    },
  );

  it("drops a dev reset that an older launcher passes to its reloaded replacement", async () => {
    const { launcher } = await fixture(
      "",
      "console.log('ARGV ' + JSON.stringify(process.argv.slice(2)));",
    );
    const run = start(launcher, ["--launcher-exited-ago=1", "--dev", "gateway", "--reset"]);
    await output(run.child, "ARGV", run.stdout);
    expect(run.stdout()).toContain('ARGV ["--dev","gateway"]\n');
  });

  it.skipIf(process.platform === "win32")("stops its Gateway on SIGQUIT", async () => {
    const { launcher } = await fixture("");
    const run = start(launcher);
    await output(run.child, "READY", run.stdout);
    run.child.kill("SIGQUIT");
    expect(await run.exited).toEqual([23, null]);
    expect(run.stdout()).toContain("STOP");
  });

  it.skipIf(process.platform === "win32")(
    "restarts through the service's Node link after its old target is removed",
    async () => {
      const { state, launcher } = await fixture(
        "",
        "console.log('OLD'); process.stdin.once('data', () => process.exit(0));",
      );
      const removed = path.join(state, "old-node");
      const node = path.join(state, "node");
      await fs.copyFile(process.execPath, removed);
      await fs.symlink(removed, node);
      const run = start(launcher, undefined, undefined, undefined, node);
      await output(run.child, "OLD", run.stdout);
      await fs.rm(node);
      await fs.symlink(process.execPath, node);
      await fs.rm(removed);
      run.child.stdin.write("restart\n");
      await output(run.child, "OLD\nOLD", run.stdout);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps retrying when the Gateway cannot spawn because its Node.js was removed",
    async () => {
      const { state, launcher } = await fixture(
        "",
        "console.log('OLD'); process.stdin.once('data', () => process.exit(0));",
      );
      const removed = path.join(state, "old-node");
      const node = path.join(state, "node");
      await fs.copyFile(process.execPath, removed);
      await fs.symlink(removed, node);
      const run = start(launcher, undefined, undefined, undefined, node);
      await output(run.child, "OLD", run.stdout);
      await fs.rm(removed);
      run.child.stdin.write("restart\n");
      await vi.waitFor(() => expect(run.stderr()).toContain("Gateway child failed"), {
        timeout: 10_000,
      });
      await fs.copyFile(process.execPath, removed);
      await output(run.child, "OLD\nOLD", run.stdout);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rolls back a trial whose new build cannot spawn because its Node.js was removed",
    async () => {
      const { state, prefix, launcher } = await fixture(
        "console.log('NEW');",
        "console.log('OLD'); process.stdin.once('data', () => process.exit(0));",
      );
      const removed = path.join(state, "old-node");
      const node = path.join(state, "node");
      await fs.copyFile(process.execPath, removed);
      await fs.symlink(removed, node);
      const run = start(launcher, undefined, undefined, undefined, node);
      await output(run.child, "OLD", run.stdout);
      await fs.rm(removed);
      await pending(prefix);
      run.child.stdin.write("restart\n");
      await vi.waitFor(
        async () => {
          const trial = await readTrial(prefix);
          expect(trial).toMatchObject({
            phase: "rolled-back",
            outcome: {
              reason: expect.stringMatching(
                /new build failed to start; attempt 1,.*spawn failed.*attempt 2,.*spawn failed.*restore a supported Node\.js installation/,
              ),
            },
          });
        },
        { timeout: 10_000 },
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "reloads a rewritten launcher in the same process and keeps the trial's downtime",
    async () => {
      const { prefix, launcher } = await fixture(
        "console.log('ARGV ' + JSON.stringify(process.argv.slice(2))); setTimeout(ready, 200);",
        `
        import fs from 'node:fs';
        console.log('OLD');
        process.stdin.once('data', () => {
          const file = new URL('../../../../openclaw-launcher.mjs', import.meta.url);
          fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('\\n', "\\nconsole.log('RELOADED ' + process.pid); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);\\n"));
          process.exit(1); // 1 s crash backoff before the reload: counted only if the exit age survives execve.
        });
      `,
      );
      const run = start(launcher);
      await output(run.child, "OLD", run.stdout);
      await pending(prefix);
      run.child.stdin.write("restart\n");
      await output(run.child, '"phase":"committed"', run.stdout);
      expect(run.stdout()).toContain(`RELOADED ${run.child.pid}`);
      expect(run.stdout()).toContain('ARGV ["gateway","run"]');
      const { outcome } = await readTrial(prefix);
      expect(outcome?.downtimeMs).toBeGreaterThanOrEqual(1450);
      expect(outcome?.downtimeMs).toBeLessThan(60_000);
    },
  );

  it.skipIf(process.platform === "win32")(
    "lets a stopping Gateway finish cleanup within the service stop deadline",
    async () => {
      const { launcher, clock } = await fixture(
        "",
        undefined,
        "process.once('message', () => { console.log('CLEANUP COMPLETE'); process.exit(0); })",
      );
      const run = start(launcher, undefined, clock);
      await output(run.child, "READY", run.stdout);
      run.child.kill("SIGTERM");
      await output(run.child, "STOP", run.stdout);
      run.child.stdin.write(
        JSON.stringify({ advance: 20_000, send: { type: "fixture.cleanup" }, label: "cleanup" }) +
          "\n",
      );
      expect(await run.exited).toEqual([0, null]);
      expect(run.stdout()).toContain("CLEANUP COMPLETE");
      expect(run.stdout()).toContain(`TIMER ${GATEWAY_SERVICE_STOP_TIMEOUT_MS}`);
    },
  );

  it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGUSR2", "SIGKILL"])(
    "preserves the child's %s during a requested stop",
    async (signal) => {
      const { launcher } = await fixture("", undefined, `process.kill(process.pid, '${signal}')`);
      const run = start(launcher);
      await output(run.child, "READY", run.stdout);
      run.child.kill("SIGTERM");
      expect(await run.exited).toEqual([null, signal]);
    },
  );

  it("stops a live child whose combined trial budget expired and rolls back", async () => {
    const { prefix, launcher } = await fixture("console.log('HANGING');");
    const trial = await pending(prefix);
    await switchLink(trial.target, prefix);
    await writeTrial(
      { ...trial, phase: "trial", createdAt: Date.now() - TRIAL_BUDGET_MS + 1500 },
      prefix,
    );
    const run = start(launcher);
    await output(run.child, "HANGING", run.stdout);
    await output(run.child, "OLD", run.stdout);
    expect(run.stdout()).toContain("STOP");
    expect(await readTrial(prefix)).toMatchObject({
      phase: "rolled-back",
      outcome: {
        reason: expect.stringContaining(
          `new build did not become ready in ${TRIAL_BUDGET_MS / 60000} min; attempt 1, last startup phase: unknown`,
        ),
      },
    });
  });

  it("names the stopped candidate's open phase and readiness in the deadline rollback", async () => {
    const { prefix, launcher, clock } = await fixture(
      `
      process.send({ type: 'openclaw.trial', phase: 'trial' });
      console.log('MIGRATED');
    `,
      undefined,
      "console.error('[gateway] startup phase: sessions.materialize starting total=73747.7ms; stopped before ready; failing: startup-sidecars; open phases: gateway.request-runtime > sessions.materialize'); process.exit(0)",
    );
    await pending(prefix);
    const run = start(launcher, undefined, clock);
    await output(run.child, "MIGRATION SETTLED", run.stdout);
    run.child.stdin.write(JSON.stringify({ advance: 600_001, label: "deadline" }) + "\n");
    await output(run.child, "OLD", run.stdout);
    const trial = await readTrial(prefix);
    expect(trial?.outcome?.reason).toMatch(
      /^The new version did not finish starting within 10 minutes; attempt 1, last startup phase: sessions\.materialize \(failing: startup-sidecars\) \(PID \d+, \d+ ms, exit 0\)$/,
    );
    expect(trial?.outcome?.stderrTail).toContain(
      "open phases: gateway.request-runtime > sessions.materialize",
    );
    expect(run.stderr()).toContain(
      "last startup phase: sessions.materialize (failing: startup-sidecars)",
    );
  });

  it("restores the old release ten minutes after migration settles, not twenty", async () => {
    const { prefix, launcher, clock } = await fixture(`
      process.send({ type: 'openclaw.trial', phase: 'trial' });
      console.log('MIGRATED');
    `);
    await pending(prefix);
    const run = start(launcher, undefined, clock);
    await output(run.child, "MIGRATION SETTLED", run.stdout);
    run.child.stdin.write(JSON.stringify({ advance: 600_001, label: "deadline" }) + "\n");
    await output(run.child, "OLD", run.stdout);
    expect(await readTrial(prefix)).toMatchObject({
      phase: "rolled-back",
      outcome: {
        reason: expect.stringContaining(
          "The new version did not finish starting within 10 minutes; attempt 1, last startup phase: unknown",
        ),
      },
    });
  });

  it("allows migration to exceed ten minutes before committing a healthy candidate", async () => {
    const { prefix, launcher, clock } = await fixture(`
      process.on('message', message => {
        if (message.type === 'fixture.ready') {
          process.send({ type: 'openclaw.trial', phase: 'trial' });
          ready();
        }
      });
      console.log('MIGRATING');
    `);
    await pending(prefix);
    const run = start(launcher, undefined, clock);
    await output(run.child, "MIGRATING", run.stdout);
    run.child.stdin.write(JSON.stringify({ advance: 660_000, label: "slow-migration" }) + "\n");
    await output(run.child, "CLOCK slow-migration", run.stdout);
    expect(await readTrial(prefix)).toMatchObject({ phase: "trial", attempts: 1 });
    run.child.stdin.write(
      JSON.stringify({ send: { type: "fixture.ready" }, label: "ready" }) + "\n",
    );
    await output(run.child, "READY", run.stdout);
    expect(await readTrial(prefix)).toMatchObject({
      phase: "committed",
      outcome: { status: "succeeded", buildId: "new-build" },
    });
  });

  it("leaves a container Gateway invocation to the CLI without starting a host trial", async () => {
    const { prefix, launcher } = await fixture("ready();");
    const trial = await pending(prefix);
    const args = ["--container", "remote", "gateway", "run"];
    const run = start(launcher, args);
    await once(run.child.stdout, "data");
    expect(await readTrial(prefix)).toEqual(trial);
    expect(run.stdout()).toContain("ENTRY " + JSON.stringify(args));
    expect((await run.exited)[0]).toBe(0);
  });

  it.each(["profile", "home"])(
    "leaves a pending trial for another %s untouched",
    async (selector) => {
      const { state, prefix, launcher } = await fixture("ready();");
      const trial = {
        ...(await pending(prefix)),
        config: path.join(state, ".openclaw", "openclaw.json"),
      };
      await writeTrial(trial, prefix);
      const args =
        selector === "profile" ? ["--profile", "other", "gateway", "run"] : ["gateway", "run"];
      const run = start(launcher, args, undefined, {
        OPENCLAW_HOME: selector === "home" ? path.join(state, "other") : state,
        OPENCLAW_PROFILE: "default",
        OPENCLAW_STATE_DIR: "",
        OPENCLAW_CONFIG_PATH: "",
      });
      await output(run.child, "READY", run.stdout);
      expect(run.stdout()).toContain("READY null");
      expect(run.stdout()).toContain("OLD");
      expect(await readTrial(prefix)).toEqual(trial);
    },
  );

  it("does not count attempts, commit, or roll back when another Gateway uses the trial slot", async () => {
    const { state, prefix, launcher, clock } = await fixture(`
      process.on("message", message => {
        if (message.type === "openclaw.trial") {
          console.error("other Gateway stderr");
          process.exit(78);
        }
      });
      ready();
    `);
    const trial = {
      ...(await pending(prefix)),
      phase: "trial" as const,
      createdAt: Date.now(),
      attempts: 1,
      config: path.join(state, "owner.json"),
    };
    await writeTrial(trial, prefix);
    await switchLink(trial.target, prefix);
    const run = start(launcher, undefined, clock, {
      OPENCLAW_STATE_DIR: path.join(state, "other"),
      OPENCLAW_CONFIG_PATH: "",
    });
    await output(run.child, "READY", run.stdout);
    expect(run.stdout()).toContain("READY null");
    await output(run.child, "TIMER 1000", run.stdout);
    await expect.poll(run.stderr).toContain("other Gateway stderr");
    expect(await readTrial(prefix)).toEqual(trial);
    expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(path.join(prefix, trial.target));
  });

  it.each([
    ["the matching config path", "other", "~/owner.json", ""],
    ["this install's state directory through an alias", "alias", "", ""],
    ["default selection only", "", "", ""],
    ["a state directory whose dotenv selects the config", "other", "", "OPENCLAW_CONFIG_PATH="],
  ])(
    "commits a trial for a Gateway selected by %s",
    async (_name, stateDir, configPath, dotenv) => {
      const { state, prefix, launcher } = await fixture("ready();");
      await fs.symlink(state, path.join(state, "alias"));
      const trial = { ...(await pending(prefix)), config: path.join(state, "owner.json") };
      await writeTrial(trial, prefix);
      if (dotenv) {
        await fs.mkdir(path.join(state, stateDir));
        await fs.writeFile(path.join(state, stateDir, ".env"), dotenv + trial.config + "\n");
      }
      const run = start(launcher, undefined, undefined, {
        HOME: state,
        OPENCLAW_HOME: "",
        OPENCLAW_PROFILE: "",
        OPENCLAW_STATE_DIR: stateDir && path.join(state, stateDir),
        OPENCLAW_CONFIG_PATH: configPath,
      });
      await output(run.child, "READY", run.stdout);
      expect(await readTrial(prefix)).toMatchObject({
        phase: "committed",
        attempts: 1,
        outcome: { status: "succeeded" },
      });
    },
  );

  it("ignores commented selectors in another profile's dotenv", async () => {
    const { state, prefix, launcher } = await fixture("ready();");
    const trial = { ...(await pending(prefix)), config: path.join(state, "owner.json") };
    await writeTrial(trial, prefix);
    const rescue = path.join(state, "rescue");
    await fs.mkdir(rescue);
    await fs.writeFile(
      path.join(rescue, ".env"),
      "# OPENCLAW_STATE_DIR=~/.openclaw\n# OPENCLAW_HOME=~\nLOG_LEVEL=info # OPENCLAW_CONFIG_PATH=/primary/openclaw.json\nNODE_ENV=production# OPENCLAW_HOME=/primary\n",
    );
    const run = start(launcher, undefined, undefined, {
      HOME: state,
      OPENCLAW_HOME: "",
      OPENCLAW_PROFILE: "",
      OPENCLAW_STATE_DIR: rescue,
      OPENCLAW_CONFIG_PATH: "",
    });
    await output(run.child, "READY", run.stdout);
    run.child.kill();
    await run.exited;
    expect(await readTrial(prefix)).toEqual(trial);
  });

  it("only lets the owning profile commit a pending trial with $include", async () => {
    const { state, prefix, launcher } = await fixture("ready();");
    const trial = {
      ...(await pending(prefix)),
      config: path.join(state, "primary", "openclaw.json"),
    };
    await writeTrial(trial, prefix);
    for (const profile of ["rescue", "primary"]) {
      const dir = path.join(state, profile);
      const config = path.join(dir, "openclaw.json");
      await fs.mkdir(dir);
      await fs.writeFile(config, JSON.stringify({ $include: "settings.json" }));
      await fs.writeFile(path.join(dir, "settings.json"), '{"gateway":{"mode":"local"}}');
      const run = start(launcher, undefined, undefined, {
        OPENCLAW_HOME: state,
        OPENCLAW_STATE_DIR: dir,
        OPENCLAW_CONFIG_PATH: config,
      });
      await output(run.child, "READY", run.stdout);
      run.child.kill();
      await run.exited;
      if (profile === "rescue") {
        expect(await readTrial(prefix)).toEqual(trial);
        expect(run.stdout()).toContain("OLD");
      }
    }
    expect(await readTrial(prefix)).toMatchObject({ phase: "committed", attempts: 1 });
  });

  it("finishes a missing-link interruption and leaves non-Gateway commands outside the trial", async () => {
    const { prefix, launcher } = await fixture("ready();");
    await pending(prefix);
    await fs.rename(
      path.join(prefix, "openclaw"),
      path.join(prefix, ".openclaw.release-link-interrupted"),
    );
    const run = start(launcher, ["gateway", "status"]);
    expect((await run.exited)[0]).toBe(0);
    expect(run.stdout()).toContain('ENTRY ["gateway","status"]');
    expect(await readTrial(prefix)).toMatchObject({ phase: "pending", attempts: 0 });
    expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(
      path.join(prefix, "releases/old/openclaw"),
    );
  });
});

it("recognizes any release's unedited launcher and keeps an edited one custom", async () => {
  const { prefix, launcher } = await fixture("ready();");
  const env = { ...process.env, OPENCLAW_STATE_DIR: path.dirname(prefix) };
  const digestLine = /^\/\/ OpenClaw launcher digest: .*\n/m;
  const unsigned = (await fs.readFile(launcher, "utf8")).replace(digestLine, "");
  const sign = (body: string) =>
    body.replace(
      "\n",
      `\n// OpenClaw launcher digest: ${createHash("sha256").update(body).digest("hex")}\n`,
    );
  // Another release's launcher, unknown to this build.
  await fs.writeFile(launcher, sign(`${unsigned}// another release\n`));
  expect(await isManagedReleaseLauncher(launcher, env)).toBe(true);
  // A hand edit keeps the header and the digest line but no longer matches it.
  await fs.writeFile(launcher, `${sign(unsigned)}// local edit\n`);
  expect(await isManagedReleaseLauncher(launcher, env)).toBe(false);
});

it("refreshes old format-4 content once without downgrading a newer launcher", async () => {
  const { prefix, launcher } = await fixture("ready();");
  expect(await writeLauncher(path.relative(process.cwd(), prefix))).toBe(launcher);
  await fs.writeFile(launcher, "// OpenClaw launcher format: 4\n// old launcher content\n");
  await writeLauncher(prefix);
  const refreshed = await fs.readFile(launcher, "utf8");
  expect(refreshed).toContain("// OpenClaw launcher format: 4\n");
  expect(refreshed).not.toContain("// old launcher content");
  const installed = await fs.stat(launcher);
  await writeLauncher(prefix);
  expect((await fs.stat(launcher)).ino).toBe(installed.ino);
  for (const format of [5, Number.MAX_SAFE_INTEGER]) {
    const content = `// OpenClaw launcher format: ${format}\n`;
    await fs.writeFile(launcher, content);
    await writeLauncher(prefix);
    await writeGitReleaseLauncher(prefix);
    expect(await fs.readFile(launcher, "utf8")).toBe(content);
  }
});

it.each([
  ["starts the release when no other account can write to it", 0, "releases/new/openclaw", true],
  [
    "leaves the release alone when another account can write to it",
    1,
    "releases/new/openclaw",
    false,
  ],
  ["refuses a folder outside releases", 0, "elsewhere/openclaw", false],
  ["refuses a missing release", 0, "releases/missing/openclaw", false],
  ["refuses a second link inside the path", 0, "releases/linked/openclaw", false],
  ["refuses a deeper folder", 0, "releases/new/openclaw/dist/openclaw", false],
] as const)("when Windows refuses the release link: %s", async (_name, status, target, starts) => {
  const { state, prefix, launcher } = await fixture("ready();");
  const slot = path.join(prefix, "openclaw");
  for (const folder of ["elsewhere/openclaw/dist", "releases/new/openclaw/dist/openclaw/dist"]) {
    await fs.mkdir(path.join(prefix, folder), { recursive: true });
  }
  await fs.symlink(
    path.join(prefix, "releases", "new"),
    path.join(prefix, "releases", "linked"),
    "junction",
  );
  await fs.rm(slot);
  await fs.symlink(path.join(prefix, target), slot, "junction");
  const refuse = path.join(state, "refuse.mjs");
  await fs.writeFile(
    refuse,
    `import fs from "node:fs"; import childProcess from "node:child_process"; import { syncBuiltinESMExports } from "node:module";
      const lstat = fs.lstatSync;
      fs.lstatSync = (file, ...rest) => {
        if (file === ${JSON.stringify(path.join(slot, "dist"))}) throw Object.assign(new Error("refused"), { code: "UNKNOWN", errno: -4094 });
        return lstat(file, ...rest);
      };
      process.on("exit", () => console.log("ROOT " + process.argv[1]));
      childProcess.spawnSync = (_shell, args) => { console.log("CHECKED " + Buffer.from(args.at(-1).split("'")[1], "base64")); return { status: ${status} }; };
      syncBuiltinESMExports();`,
  );
  const run = start(launcher, ["--version"], refuse);
  await run.exited;
  const printed = run.stdout();
  const selected = path.join(prefix, target);
  expect(printed.includes("CHECKED")).toBe(target === "releases/new/openclaw");
  if (target === "releases/new/openclaw") {
    expect(printed).toContain(
      "CHECKED " +
        [
          prefix,
          path.dirname(path.dirname(selected)),
          path.dirname(selected),
          selected,
          path.join(selected, "dist"),
        ].join("|"),
    );
  }
  expect(printed.includes("ROOT " + path.join(selected, "dist", "entry.js"))).toBe(starts);
  for (const command of ["update", "--update"]) {
    const update = start(launcher, [command, "--yes"], refuse);
    await expect(update.exited).resolves.toEqual(expect.arrayContaining([1]));
    expect(update.stdout()).not.toContain("CHECKED");
    expect(update.stderr()).toContain("Windows could not open the link needed for this update.");
  }
});
