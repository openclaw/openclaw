import assert from "node:assert/strict";
import { readFileSync, realpathSync, statSync, writeFile } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const supervise = `
read -r self name state parent group session rest </proc/self/stat || exit 125
[ "$self" = "$$" ] && [ "$group" = "$$" ] && [ "$session" = "$$" ] || exit 125
trap 'trap "" TERM; kill -TERM 0; /bin/sleep 0.5; kill -KILL 0' TERM
"$@" </dev/null &
command=$!
exec 1>&- 2>&-
wait "$command"
status=$?
read -r release || :
exit "$status"
`;

function parseOptions(args) {
  let limits = [20, 4, 8];
  const options = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      options.push(...args.slice(index));
      break;
    }
    if (arg === "--limits") {
      limits = [];
      while (/^\d+$/.test(args[index + 1])) {
        limits.push(positive(args[++index]));
      }
      assert(limits.length, "Supply at least one --limits value");
    } else if (arg.startsWith("--limits=")) {
      limits = [positive(arg.slice("--limits=".length))];
    } else {
      options.push(arg);
    }
  }
  const { values, positionals } = parseArgs({
    args: options,
    allowPositionals: true,
    options: {
      mode: { type: "string", default: "provision" },
      image: { type: "string", default: "docker.io/library/busybox:1.37.0" },
      sessions: { type: "string", default: "20" },
      samples: { type: "string", default: "5" },
      scope: { type: "boolean", default: false },
      "cgroup-manager": { type: "string" },
      "skills-source": { type: "string" },
      "interrupt-grace-ms": { type: "string", default: "1000" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "bun scripts/perf/sandbox-container-burst-measure.mjs ROOT [--mode provision|start|inspect-start] [--scope] [--sessions 20] [--samples 5] [--limits 20 4 8] [--image IMAGE] [--cgroup-manager systemd|cgroupfs] [--skills-source DIR] [--interrupt-grace-ms 1000]\nUse a prepared task-private rootless Podman fixture. See sandbox-container-burst-measure.md.",
    );
    process.exit(0);
  }
  assert.equal(positionals.length, 1, "Supply the private fixture root");
  assert(["start", "inspect-start", "provision"].includes(values.mode), "Invalid --mode");
  const manager = values["cgroup-manager"];
  assert(
    manager === undefined || ["systemd", "cgroupfs"].includes(manager),
    "Invalid --cgroup-manager",
  );
  function positive(value) {
    const n = Number(value);
    assert(/^\d+$/.test(value) && Number.isSafeInteger(n) && n > 0, "Expected a positive integer");
    return n;
  }
  assert(values.image && !values.image.startsWith("-"), "Invalid --image");
  const interruptGrace = positive(values["interrupt-grace-ms"]);
  assert(5 * interruptGrace + 1000 <= 2147483647, "Invalid --interrupt-grace-ms");
  const source = values["skills-source"];
  assert(source !== "", "Invalid --skills-source");
  return {
    root: realpathSync(positionals[0]),
    mode: values.mode,
    image: values.image,
    sessions: positive(values.sessions),
    samples: positive(values.samples),
    limits,
    scope: values.scope,
    interruptGrace,
    manager,
    skills: source === undefined ? undefined : realpathSync(source),
  };
}

async function measure() {
  const { root, mode, image, sessions, samples, limits, scope, manager, skills, interruptGrace } =
    parseOptions(process.argv.slice(2));
  assert(process.platform === "linux" && process.getuid() !== 0, "Run as a rootless Linux user");
  assert(process.versions.bun, "Run with Bun for per-command resource usage");
  const engine = [
    ...(scope
      ? [
          "systemd-run",
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          "--expand-environment=no",
          "--description=OpenClaw-sandbox-runtime",
          "--",
        ]
      : []),
    "podman",
    "--remote=false",
    "--root",
    path.join(root, "storage"),
    "--runroot",
    path.join(root, "runroot"),
    "--storage-driver=vfs",
    "--events-backend=file",
    "--hooks-dir",
    path.join(root, "hooks"),
    ...(manager ? ["--cgroup-manager", manager] : []),
  ];
  const skillFile = skills && path.join(skills, "SKILL.md");
  const skillBytes = skillFile && readFileSync(skillFile, "utf8");
  const workspaces = Array.from({ length: sessions }, (_, i) =>
    path.join(root, "workspace", `session-${i}`),
  );
  for (const dir of ["storage", "runroot", "hooks"]
    .map((name) => path.join(root, name))
    .concat(workspaces)) {
    assert(
      realpathSync(dir) === dir && statSync(dir).isDirectory(),
      `Expected a private directory at ${dir}`,
    );
  }

  function createArgs(workspace) {
    return [
      "create",
      "--init",
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--userns=keep-id",
      "--volume",
      `${workspace}:/workspace`,
      "--workdir=/workspace",
      ...(skills ? ["--volume", `${skills}:/skills:ro`] : []),
      image,
      "sleep",
      "infinity",
    ];
  }

  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => stop.abort(new Error(`Received ${signal}`)));
  }

  async function writeSample(line) {
    stop.signal.throwIfAborted();
    await new Promise((resolve) => {
      const done = () => resolve();
      stop.signal.addEventListener("abort", done, { once: true });
      writeFile(1, line, (error) => {
        stop.signal.removeEventListener("abort", done);
        if (error) {
          stop.abort(error);
        }
        done();
      });
    });
    stop.signal.throwIfAborted();
  }

  const captured = new Set();
  const containerId = /^[a-f0-9]{64}$/;
  async function drain(child, verb) {
    const cleanup = verb === "rm";
    let printed = "";
    async function readCreatedId() {
      for await (const chunk of child.stdout) {
        printed += Buffer.from(chunk).toString("latin1");
      }
      return printed;
    }
    const deadline = Promise.withResolvers();
    const timers = [];
    function interrupt() {
      const grace = cleanup ? 5 * interruptGrace : interruptGrace;
      timers.push(
        setTimeout(() => {
          try {
            child.kill("SIGTERM");
          } catch (error) {
            deadline.reject(error);
          }
        }, grace),
        setTimeout(
          () => deadline.reject(new Error("Podman did not drain after interruption")),
          grace + 1000,
        ),
      );
    }
    if (stop.signal.aborted) {
      interrupt();
    } else {
      stop.signal.addEventListener("abort", interrupt, { once: true });
    }
    try {
      const stdoutText = verb === "create" ? readCreatedId() : child.stdout.text();
      const output = Promise.all([stdoutText, child.stderr.text()]).finally(() =>
        child.stdin.end(),
      );
      const [status, [stdout, stderr]] = await Promise.race([
        Promise.all([child.exited, output]),
        deadline.promise,
      ]);
      if (verb === "create" && status === 0) {
        assert.match(stdout.trim(), containerId);
      }
      return [status, stdout, stderr];
    } finally {
      stop.signal.removeEventListener("abort", interrupt);
      for (const timer of timers) {
        clearTimeout(timer);
      }
      const id = printed.trim();
      if (containerId.test(id)) {
        assert(!captured.has(id), "Reused container ID");
        captured.add(id);
      }
    }
  }

  let maxRssKiB = 0;
  async function run(argv, cpu) {
    const cleanup = argv[0] === "rm";
    if (!cleanup) {
      stop.signal.throwIfAborted();
    }
    const child = Bun.spawn(["/bin/sh", "-c", supervise, "sandbox-burst", ...engine, ...argv], {
      detached: true,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, stdout, stderr] = await drain(child, argv[0]);
    if (status !== 0) {
      if (!cleanup) {
        stop.signal.throwIfAborted();
      }
      throw new Error(`${argv[0]} failed (${status}): ${stderr.trim()}`);
    }
    const usage = child.resourceUsage();
    maxRssKiB = Math.max(maxRssKiB, usage.maxRSS / 1024);
    if (cpu) {
      cpu.user += Number(usage.cpuTime.user);
      cpu.system += Number(usage.cpuTime.system);
    }
    return stdout.trim();
  }

  async function verify(ids) {
    assert.equal(ids.length, sessions);
    const inspected = JSON.parse(await run(["inspect", ...ids]));
    assert.deepEqual(inspected.map((item) => item.Id).toSorted(), ids.toSorted());
    assert(
      inspected.every(
        (item) => item.State.Running === true && item.HostConfig.ReadonlyRootfs === true,
      ),
    );
    if (skillFile) {
      for (const id of ids) {
        stop.signal.throwIfAborted();
        assert.equal(await run(["exec", id, "cat", "/skills/SKILL.md"]), skillBytes.trim());
        assert.equal(
          await run([
            "exec",
            id,
            "sh",
            "-c",
            "if printf forbidden >>/skills/SKILL.md 2>/dev/null; then exit 1; fi; printf readonly",
          ]),
          "readonly",
        );
      }
      assert.equal(readFileSync(skillFile, "utf8"), skillBytes);
    }
  }

  async function removeCaptured() {
    const errors = [];
    for (const id of captured) {
      captured.delete(id);
      try {
        await run(["rm", "-f", id]);
      } catch (error) {
        errors.push(`${id}: ${error.message}`);
      }
    }
    if (errors.length) {
      throw new Error("Container cleanup failed for " + errors.join(", "));
    }
  }

  const retained = [];
  async function sample(label, limit) {
    const cpu = { user: 0, system: 0 };
    const commandTimings = [];
    const queue = [];
    let active = 0;
    let peak = 0;

    async function runQueued(argv) {
      if (active === limit) {
        await new Promise((resolve) => {
          queue.push(resolve);
        });
      } else {
        active++;
        peak = Math.max(peak, active);
      }
      const entered = performance.now();
      try {
        stop.signal.throwIfAborted();
        return await run(argv, cpu);
      } catch (error) {
        stop.abort(error);
        throw error;
      } finally {
        commandTimings.push({ command: argv[0], nativeMs: performance.now() - entered });
        const next = queue.shift();
        if (next) {
          next();
        } else {
          active--;
        }
      }
    }

    const own = process.cpuUsage();
    const start = performance.now();
    const callers = workspaces.map(async (workspace, index) => {
      const enter = performance.now();
      const id = retained[index] ?? (await runQueued(createArgs(workspace)));
      const created = performance.now();
      if (mode === "inspect-start") {
        const observed = await runQueued([
          "inspect",
          "-f",
          "{{.Id}} {{.State.Running}} {{.HostConfig.ReadonlyRootfs}}",
          id,
        ]);
        assert.equal(observed, `${id} false true`);
      }
      const inspected = performance.now();
      await runQueued(["start", id]);
      const end = performance.now();
      return {
        index,
        readyMs: end - start,
        createWithQueueMs: created - enter,
        inspectWithQueueMs: inspected - created,
        startWithQueueMs: end - inspected,
      };
    });
    const results = await Promise.allSettled(callers);
    const wallMs = performance.now() - start;
    const driver = process.cpuUsage(own);
    const rows = results.map((result) => {
      if (result.status === "rejected") {
        throw result.reason;
      }
      return result.value;
    });
    stop.signal.throwIfAborted();
    const nativeCumulativeMaxRssKiB = maxRssKiB;
    const ids = [...captured];
    await verify(ids);
    const ready = rows.map((row) => row.readyMs).toSorted((a, b) => a - b);
    const middle = (ready.length - 1) / 2;
    await writeSample(
      JSON.stringify({
        label,
        mode,
        scoped: scope,
        limit,
        readOnlySkillsVerified: Boolean(skills),
        maxNativeConcurrency: peak,
        nativeCommandCount: commandTimings.length,
        wallMs,
        p50ReadyMs: (ready[Math.floor(middle)] + ready[Math.ceil(middle)]) / 2,
        p90ReadyMs: ready[Math.ceil(ready.length * 0.9) - 1],
        p95ReadyMs: ready[Math.ceil(ready.length * 0.95) - 1],
        maxReadyMs: ready.at(-1),
        nativeUserCpuMs: cpu.user / 1000,
        nativeSystemCpuMs: cpu.system / 1000,
        nativeCpuMs: (cpu.user + cpu.system) / 1000,
        driverCpuMs: (driver.user + driver.system) / 1000,
        nativeCumulativeMaxRssKiB,
        rows,
        commandTimings,
      }) + "\n",
    );
    if (retained.length) {
      await run(["kill", ...retained]);
      await run(["wait", ...retained]);
    } else {
      await removeCaptured();
    }
  }

  try {
    if (mode !== "provision") {
      for (const workspace of workspaces) {
        stop.signal.throwIfAborted();
        retained.push(await run(createArgs(workspace)));
      }
    }
    await sample("AA-1", sessions);
    await sample("AA-2", sessions);
    for (let pair = 0; pair < samples; pair++) {
      for (const limit of pair % 2 === 0 ? limits : limits.toReversed()) {
        await sample(`pair-${pair + 1}-${limit}`, limit);
      }
    }
  } finally {
    await removeCaptured();
  }
  stop.signal.throwIfAborted();
}
try {
  await measure();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const exit = () => process.exit(1);
  setTimeout(exit, 500);
  writeFile(
    2,
    `[sandbox-container-burst-measure] ${message}\n[sandbox-container-burst-measure] FAILED (exit 1)\n`,
    exit,
  );
}
