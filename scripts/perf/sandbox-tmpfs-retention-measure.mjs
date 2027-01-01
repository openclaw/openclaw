import assert from "node:assert/strict";
import { createHash, randomFillSync } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createPodmanMeasurement, measurementFailed } from "./sandbox-podman-measure.mjs";

const read = (file) => readFileSync(file, "utf8");
const json = (file) => JSON.parse(read(file));
const hash = (bytes) => createHash("sha256").update(bytes).digest();
const chunk = Buffer.allocUnsafe(256 * 1024);
function digest(file) {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) {
        return hash.digest("hex");
      }
      hash.update(chunk.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
}
const inode = (file) => statSync(file, { bigint: true }).ino;
const dependencyFile = (workspace) => join(workspace, "node_modules/fixture-dependency/data-0");
const stringify = (value, space) =>
  JSON.stringify(value, (_, v) => (typeof v === "bigint" ? JSON.rawJSON(v.toString()) : v), space) +
  "\n";
const capacities = {
  "/tmp": 1024 ** 3,
  "/var/tmp": 256 * 1024 ** 2,
  "/tmp/openclaw-deps": 4 * 1024 ** 3,
  "/run": 256 * 1024 ** 2,
};
const groups = { AA: ["A0", "A1"], AB: ["A0", "B"] };

function options() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      root: { type: "string" },
      before: { type: "string" },
      after: { type: "string" },
      image: { type: "string" },
      source: { type: "string" },
      pairs: { type: "string", default: "5" },
      persistent: { type: "boolean", default: false },
      "interrupt-grace-ms": { type: "string", default: "1000" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "bun scripts/perf/sandbox-tmpfs-retention-measure.mjs --root NEW_DIR --before A.json --after B.json --image IMAGE [--pairs 5] [--source SOURCE] [--persistent] [--interrupt-grace-ms 1000]\nUse trusted Podman policy captures on an isolated rootless Linux host. See sandbox-tmpfs-retention-measure.md.",
    );
    process.exit(0);
  }
  for (const key of ["root", "before", "after", "image"]) {
    assert(values[key] && !values[key].startsWith("-"), "Expected --" + key);
  }
  const pairs = Number(values.pairs);
  assert(
    Number.isSafeInteger(pairs) && pairs >= 5 && /^\+?\d+$/.test(values.pairs),
    "--pairs must be an integer of at least five",
  );
  return {
    ...values,
    pairs,
    root: resolve(values.root),
    interruptGrace: Number(values["interrupt-grace-ms"]),
  };
}

function readCapture(file) {
  const input = json(file);
  const { argv, env, extraCreateArgs } = input;
  for (const args of [argv, extraCreateArgs]) {
    assert(
      Array.isArray(args) && args.every((value) => typeof value === "string"),
      "Expected string arguments in " + file,
    );
  }
  const index = argv.indexOf("--name");
  assert(
    argv[0] === "create" && index > 0 && argv[index + 1] && index === argv.lastIndexOf("--name"),
    "Expected one named Podman create in " + file,
  );
  assert(
    typeof env?.PNPM_CONFIG_STORE_DIR === "string" && env.PNPM_CONFIG_STORE_DIR,
    "Missing PNPM_CONFIG_STORE_DIR",
  );
  return input;
}

async function generate(root, source, tools) {
  mkdirSync(source);
  const payload = join(source, "payload");
  mkdirSync(payload);
  const block = Buffer.allocUnsafe(17742);
  for (let i = 0; i < 62000; i++) {
    if (i % 256 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      tools.stop.signal.throwIfAborted();
    }
    block.fill(hash(String(i)));
    writeFileSync(join(payload, String(i).padStart(5, "0")), block);
  }
  const pkg = join(root, "package");
  mkdirSync(pkg);
  writeFileSync(join(pkg, "package.json"), '{"name":"fixture-dependency","version":"1.0.0"}');
  const dependency = Buffer.allocUnsafe(16 * 1024 * 1024);
  for (let i = 0; i < 8; i++) {
    writeFileSync(join(pkg, "data-" + i), randomFillSync(dependency));
  }
  await tools.host(
    "tar",
    "-I",
    "gzip -1",
    "-cf",
    join(source, "dependency.tgz"),
    "-C",
    root,
    "package",
  );
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({
      name: "tmpfs-retention-fixture",
      private: true,
      dependencies: { "fixture-dependency": "file:dependency.tgz" },
      scripts: { prepare: "node -e \"require('fs').appendFileSync('setup-runs', 'setup\\n')\"" },
    }),
  );
}

function pressure() {
  return Object.fromEntries(
    ["cpu", "io", "memory"].map((name) => {
      const file = "/proc/pressure/" + name;
      return [name, existsSync(file) ? read(file) : null];
    }),
  );
}

function guestCpu(directory) {
  const usage = /^usage_usec (\d+)$/mu.exec(read(join(directory, "cpu.stat")));
  assert(usage, "Missing cgroup v2 usage_usec");
  return Number(usage[1]) / 1000;
}

function summarize(rows, phases) {
  return Object.fromEntries(
    phases.map((phase) => [
      phase,
      Object.fromEntries(
        Object.keys(rows[0][phase]).map((metric) => {
          const values = rows.map((row) => row[phase][metric]).toSorted((a, b) => a - b);
          const center = (values.length - 1) / 2;
          return [
            metric,
            {
              median: (values[Math.floor(center)] + values[Math.ceil(center)]) / 2,
              p95: values[Math.ceil(0.95 * values.length) - 1],
            },
          ];
        }),
      ),
    ]),
  );
}

async function main() {
  const {
    root,
    image,
    before: baseline,
    after: candidate,
    persistent,
    pairs,
    source: prior,
    interruptGrace,
  } = options();
  assert(process.platform === "linux" && process.getuid() !== 0, "Use rootless Podman on Linux");
  assert(process.versions.bun, "Run with Bun for per-command resource usage");
  const captures = { A: readCapture(baseline), B: readCapture(candidate) };
  const tools = createPodmanMeasurement(undefined, interruptGrace);
  const cpu = { user: 0, system: 0 };
  const engine = (...argv) => tools.run(argv, cpu);
  const save = (name, value) => writeFileSync(join(root, name + ".json"), stringify(value, 2));
  const source = prior ? realpathSync(prior) : join(root, "source");
  mkdirSync(root, { mode: 0o700 });
  assert.equal((await tools.host("findmnt", "-n", "-o", "FSTYPE", "-T", root)).trim(), "btrfs");
  if (!prior) {
    await generate(root, source, tools);
  }
  save("identity", {
    kernel: (await tools.host("uname", "-a")).trim(),
    podman: (await engine("version", "--format", "{{.Client.Version}}")).trim(),
    filesystem: "btrfs",
    uid: process.getuid(),
    files: 62000,
    payloadBytes: 1100004000,
    dependencyPayloadBytes: 128 * 1024 * 1024,
    dependencyArchiveSha256: digest(join(source, "dependency.tgz")),
    captures,
    imageId: (await engine("image", "inspect", "--format", "{{.Id}}", image)).trim(),
    allocation: "Native allocation unmeasured; df occupancy is not allocation volume",
    agentDatabase: "Not read by this experiment; no padding unrelated database",
  });

  async function measured(operation) {
    const startCpu = cpu.user + cpu.system;
    const start = performance.now();
    const value = await operation();
    return [
      value,
      { wallMs: performance.now() - start, cliCpuMs: (cpu.user + cpu.system - startCpu) / 1000 },
    ];
  }
  const inspect = async (container, format) =>
    (await engine("inspect", "--format", "{{" + format + "}}", container)).trim();
  async function groupPath(container) {
    const pid = await inspect(container, ".State.Pid");
    assert.match(pid, /^[1-9]\d*$/);
    const group = /^0::(\/.*)$/mu.exec(read("/proc/" + pid + "/cgroup"));
    assert(group, "Expected cgroup v2");
    return join("/sys/fs/cgroup", resolve(group[1]));
  }
  async function mounts(container) {
    const raw = await engine(
      "exec",
      container,
      "df",
      "-B1",
      "--output=target,size,used",
      ...Object.keys(capacities),
    );
    const result = Object.fromEntries(
      raw
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => {
          const [name, size, used] = line.trim().split(/\s+/);
          assert(/^\d+$/.test(size) && /^\d+$/.test(used), "Unexpected df output");
          return [name, { capacityBytes: Number(size), usedBytes: Number(used) }];
        }),
    );
    assert.deepEqual(Object.keys(result).toSorted(), Object.keys(capacities).toSorted());
    return result;
  }
  const install = (container, env, warm) =>
    engine(
      "exec",
      container,
      "pnpm",
      "install",
      "--offline",
      warm ? "--frozen-lockfile" : "--no-frozen-lockfile",
      "--config.optimistic-repeat-install=false",
      "--store-dir",
      env.PNPM_CONFIG_STORE_DIR,
    );
  async function timedInstall(container, env, group, warm) {
    const start = guestCpu(group);
    const [output, elapsed] = await measured(() => install(container, env, warm));
    elapsed.guestCpuMs = guestCpu(group) - start;
    assert(elapsed.guestCpuMs >= 0, "Guest CPU counter reset during installation");
    return [output, elapsed];
  }

  async function prepare(slot, arm) {
    const workspace = join(root, slot);
    await tools.host("cp", "-a", "--reflink=always", source, workspace);
    const capture = captures[arm];
    const args = [...capture.argv];
    const prefix = persistent ? "tmpfs-persistent-" : "openclaw-tmpfs-proof-";
    args[args.indexOf("--name") + 1] = prefix + process.pid + "-" + slot.toLowerCase();
    const env = { ...capture.env, CI: "1" };
    const container = (
      await engine(
        ...args,
        ...capture.extraCreateArgs,
        "--user",
        process.getuid() + ":" + process.getgid(),
        "--workdir",
        "/workspace",
        "-v",
        workspace + ":/workspace:rw",
        ...Object.entries(env).flatMap(([k, v]) => ["-e", k + "=" + v]),
        image,
        "sleep",
        "infinity",
      )
    ).trim();
    await engine("start", container);
    const group = persistent ? undefined : await groupPath(container);
    const before = await mounts(container);
    const [initialOutput, setup] = persistent
      ? [await install(container, env, false)]
      : await timedInstall(container, env, group, false);
    if (persistent) {
      await engine(
        "exec",
        container,
        "cp",
        "-a",
        "/tmp/openclaw-deps/.",
        "/workspace/store-snapshot",
      );
    }
    const installed = await mounts(container);
    if (arm === "B") {
      for (const [target, bytes] of Object.entries(capacities)) {
        assert.equal(before[target].capacityBytes, bytes, target);
        assert.equal(installed[target].capacityBytes, bytes, target);
      }
    }
    const dependency = dependencyFile(workspace);
    assert.equal(read(join(workspace, "setup-runs")), "setup\n");
    const common = {
      container,
      workspace,
      arm,
      env,
      before,
      installed,
      inode: inode(dependency),
      digest: digest(dependency),
    };
    if (persistent) {
      return {
        ...common,
        modules: read(join(workspace, "node_modules/.modules.yaml")),
        labels: JSON.parse(await inspect(container, "json .Config.Labels")),
        initialOutput,
      };
    }
    return { ...common, group, setup, initialOutput };
  }

  async function cycle(fixture, paused) {
    const { container, workspace, before, env } = fixture;
    if (paused) {
      await engine("pause", container);
    }
    const [, stop] = await measured(async () => {
      const state = JSON.parse(await inspect(container, "json .State"));
      assert.equal(state.Paused, paused, "Unexpected pre-stop pause state");
      assert.equal(state.Status, paused ? "paused" : "running", "Unexpected pre-stop status");
      if (state.Paused) {
        await engine("unpause", container);
      }
      await engine("stop", "--time", "0", container);
    });
    let stoppedCgroupGone;
    if (!persistent) {
      assert.equal(await inspect(container, ".State.Running"), "false");
      stoppedCgroupGone = !existsSync(fixture.group);
      if (!stoppedCgroupGone) {
        assert.equal(read(join(fixture.group, "memory.current")).trim(), "0");
      }
    }
    const [, restart] = await measured(() => engine("start", container));
    const resumed = await mounts(container);
    assert.deepEqual(resumed, before);
    assert.equal(resumed["/tmp/openclaw-deps"].usedBytes, 0);
    const checkDependency = () => {
      const file = dependencyFile(workspace);
      assert.equal(inode(file), fixture.inode);
      assert.equal(digest(file), fixture.digest);
    };
    if (!persistent) {
      checkDependency();
      assert.equal(read(join(workspace, "setup-runs")), "setup\n");
    }
    const [warmOutput, warm] = await timedInstall(container, env, await groupPath(container), true);
    assert.doesNotMatch(warmOutput, /recreating/i);
    checkDependency();
    if (persistent) {
      assert.equal(read(join(workspace, "node_modules/.modules.yaml")), fixture.modules);
      assert.equal(await inspect(container, ".Id"), container);
      assert.deepEqual(JSON.parse(await inspect(container, "json .Config.Labels")), fixture.labels);
    } else {
      assert.equal(read(join(workspace, "setup-runs")), "setup\nsetup\n");
    }
    return { stop, restart, warm, warmOutput, resumed, stoppedCgroupGone };
  }

  const rows = [];
  const summary = {};
  if (persistent) {
    const fixtures = {};
    try {
      for (const [slot, arm] of [
        ["A0", "A"],
        ["A1", "A"],
        ["B", "B"],
      ]) {
        fixtures[slot] = await prepare(slot, arm);
      }
      for (let pair = 1; pair <= pairs; pair++) {
        const order = (values) => (pair % 2 ? values : values.toReversed());
        for (const [group, slots] of order(Object.entries(groups))) {
          for (const [position, slot] of order(slots).entries()) {
            const fixture = fixtures[slot];
            const { container, arm, inode } = fixture;
            await engine(
              "exec",
              container,
              "cp",
              "-R",
              "/workspace/store-snapshot/.",
              "/tmp/openclaw-deps",
            );
            const occupied = await mounts(container);
            assert.deepEqual(occupied, fixture.installed);
            const pressureBefore = pressure();
            const { stop, restart, warm, warmOutput } = await cycle(fixture, false);
            const row = {
              pair,
              group,
              position,
              slot,
              arm,
              container,
              inode,
              occupied,
              stop,
              restart,
              warm,
              warmOutput,
              hostLoad: loadavg(),
              pressureBefore,
              pressureAfter: pressure(),
            };
            rows.push(row);
            appendFileSync(join(root, "samples.jsonl"), stringify(row));
            await tools.writeSample(stringify({ pair, group, slot, stop, warm }));
          }
        }
      }
      for (const [group, slots] of Object.entries(groups)) {
        summary[group] = Object.fromEntries(
          slots.map((slot) => [
            slot,
            summarize(
              rows.filter((row) => row.group === group && row.slot === slot),
              ["stop", "restart", "warm"],
            ),
          ]),
        );
      }
      save("fixtures", fixtures);
    } finally {
      await tools.removeCaptured();
    }
  } else {
    async function fresh(label, arm) {
      const wasPaused = label === "AA2";
      const workspace = join(root, label);
      assert(!existsSync(workspace), "Expected a new sample workspace");
      try {
        const fixture = await prepare(label, arm);
        const { stop, restart, warm, warmOutput, resumed, stoppedCgroupGone } = await cycle(
          fixture,
          wasPaused,
        );
        const sample = {
          label,
          arm,
          before: fixture.before,
          after: fixture.installed,
          resumed,
          setup: fixture.setup,
          stop,
          restart,
          warm,
          stoppedCgroupGone,
          wasPaused,
          dependencyPreserved: true,
          hostLoad: loadavg(),
        };
        rows.push({ ...sample, installOutput: fixture.initialOutput, warmOutput });
        save("results", rows);
        await tools.writeSample(stringify(sample));
      } finally {
        await tools.removeCaptured();
        rmSync(workspace, { recursive: true, force: true });
      }
    }
    await fresh("AA1", "A");
    await fresh("AA2", "A");
    for (let pair = 1; pair <= pairs; pair++) {
      for (const arm of pair % 2 ? "AB" : "BA") {
        await fresh(arm + pair, arm);
      }
    }
    for (const arm of "AB") {
      summary[arm] = summarize(
        rows.filter((row) => row.arm === arm && !row.label.startsWith("AA")),
        ["setup", "stop", "restart", "warm"],
      );
    }
  }
  tools.stop.signal.throwIfAborted();
  save("summary", summary);
  if (!persistent) {
    await tools.writeSample(stringify(summary, 2));
  }
}
try {
  await main();
} catch (error) {
  measurementFailed("sandbox-tmpfs-retention-measure", error);
}
