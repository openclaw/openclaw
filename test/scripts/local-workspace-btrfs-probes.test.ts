import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requirePinnedBun } from "../../scripts/lib/pinned-bun.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const snapshot = resolve("scripts/perf/local-workspace-snapshot-writeback.mjs");
const observer = resolve("scripts/perf/local-workspace-checkpoint-settlement.mjs");
const reaper = resolve("scripts/perf/local-workspace-checkpoint-subreaper.mjs");
const syncfs = resolve("scripts/perf/local-workspace-syncfs.mjs");

function fixture(files = 4, size = 16) {
  const base = dirs.make("checkpoint-probe-");
  const root = join(base, "probe");
  const bun = execFileSync(
    requirePinnedBun(),
    ["--no-install", "-e", "process.stdout.write(process.execPath)"],
    { encoding: "utf8", timeout: 15000 },
  );
  function tool(name: string, source: string) {
    writeFileSync(join(base, name), "#!/bin/sh\nset -eu\n" + source + "\n", { mode: 0o700 });
  }
  tool(
    "btrfs",
    `test "$1" = subvolume
case "$2" in
  create) /bin/mkdir "$3";;
  snapshot)
    /bin/cp -a "$3" "$4"
    if [ -f "$4/d00/f00000" ]; then /bin/cat "$4/d00/f00000" >> "$HOME/mutations"; fi
    ;;
  delete) /bin/rm -rf -- "$3";;
  *) exit 49;;
esac`,
  );
  tool(
    "strace",
    `test "$5" = trace=ioctl,fsync,fdatasync,syncfs
test "$6" = -o
printf 'ioctl\\n' > "$7"
shift 7
"$@"`,
  );
  tool("rm", 'exec /bin/rm "$@"');
  const env = { PATH: base, HOME: base };
  const args = [
    "--no-install",
    snapshot,
    "--root",
    root,
    "--files",
    String(files),
    "--file-bytes",
    String(size),
    "--samples",
    "2",
    "--bytes-per-hour",
    "1800000",
    "--interval",
    "0.005",
  ];
  const run = (...extra: string[]) =>
    spawnSync(bun, [...args, ...extra], { encoding: "utf8", timeout: 15000, env });
  return { root, tool, run, bun, env, args };
}

describe.runIf(process.platform === "linux")("Btrfs diagnostic commands", () => {
  it("runs the two controls, alternating steady pairs and five full-write pairs", () => {
    const { root, run } = fixture();
    const result = run();
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const [header, ...rows] = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(header).toMatchObject({
      files: 4,
      bytes: 64,
      source: join(root, "source"),
      interval: 0.005,
      bytesPerHour: 1800000,
    });
    expect(rows.map((row) => [row.regime, row.sample, row.presync, row.writeBytes])).toEqual([
      ["control", 0, false, 0],
      ["control", 1, false, 0],
      ["steady", 0, false, 2],
      ["steady", 1, true, 2],
      ["steady", 3, true, 2],
      ["steady", 2, false, 2],
      ...[0, 1, 3, 2, 4, 5, 7, 6, 8, 9].map((i) => ["burst", i, i % 2 === 1, 64]),
    ]);
    expect(readdirSync(root)).toHaveLength(16);
    for (const row of rows) {
      expect(row.isolation).toBe("passed");
      expect(row.dirtyBeforeKiB).toEqual({
        Dirty: expect.any(Number),
        Writeback: expect.any(Number),
      });
      expect(row.dirtyAfterKiB).toEqual({
        Dirty: expect.any(Number),
        Writeback: expect.any(Number),
      });
      expect(row.snapshotCpuMs).toBeGreaterThan(0);
      expect(readFileSync(row.trace, "utf8")).toBe("ioctl\n");
    }
  });
  it.each([false, true])(
    "handles SIGINT with a full report pipe (feasibility=%s)",
    async (feasibility) => {
      const { root, env, bun, args } = fixture();
      const pipe = join(env.HOME, "report");
      expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
      if (feasibility) {
        mkdirSync(root);
        args.push("--feasibility");
      }
      const reader = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
      try {
        const block = Buffer.alloc(4096);
        expect(() => {
          for (let i = 0; i < 1024; i++) {
            writeSync(reader, block);
          }
        }).toThrow(expect.objectContaining({ code: "EAGAIN" }));
        const writer = openSync(pipe, constants.O_WRONLY);
        const child = spawn(bun, args, {
          env,
          stdio: ["ignore", writer, "pipe"],
          timeout: 8000,
          killSignal: "SIGKILL",
        });
        closeSync(writer);
        let stderr = "";
        child.stderr!.setEncoding("utf8").on("data", (data) => {
          stderr += data;
        });
        const done = once(child, "close");
        const last = join(root, "source", feasibility ? "d00/f00003" : "file-3.bin");
        try {
          await expect.poll(() => existsSync(last), { timeout: 4000 }).toBe(true);
          expect(child.exitCode).toBeNull();
        } finally {
          child.kill("SIGINT");
          await done;
        }
        expect(child.exitCode, stderr).toBe(130);
        expect(stderr).toContain("FAILED (exit 130)");
        expect(readdirSync(root)).toEqual(feasibility ? ["source"] : []);
        if (feasibility) {
          expect(readFileSync(last, "utf8")).toBe("x".repeat(16));
        }
      } finally {
        closeSync(reader);
      }
    },
    12000,
  );

  it("keeps the source until a tracee with closed pipes exits", async () => {
    const { root, bun, env, args, tool } = fixture();
    const started = join(env.HOME, "tracee");
    tool(
      "strace",
      [
        "shift 7",
        '/bin/sh -c \'trap "" TERM INT; echo "$$" > "$HOME/tracee"; /bin/sleep 4; "$@"\' tracee "$@" </dev/null >/dev/null 2>&1 &',
        "exit 0",
      ].join("\n"),
    );
    const child = spawn(bun, args, { env, timeout: 9000, killSignal: "SIGKILL" });
    const done = once(child, "close");
    let output = "";
    let tracee = "";
    child.stdout.setEncoding("utf8").on("data", (data) => {
      output += data;
    });
    try {
      await expect
        .poll(
          () => {
            if (!existsSync(started)) {
              return false;
            }
            const id = readFileSync(started, "utf8").trim();
            if (!id || !existsSync("/proc/" + id + "/stat")) {
              return false;
            }
            tracee = "/proc/" + id;
            return Number(readFileSync(tracee + "/stat", "utf8").split(" ")[3]);
          },
          { timeout: 3000 },
        )
        .toBe(child.pid);
      expect(existsSync(join(root, "source"))).toBe(true);
    } finally {
      child.kill("SIGTERM");
      await done;
    }
    expect(child.exitCode).toBe(143);
    expect(existsSync(tracee)).toBe(false);
    expect(output).not.toContain('"isolation":"passed"');
    expect(readdirSync(root)).toEqual([]);
  }, 12000);

  it("retains the Linux errno for a failed writeback", () => {
    const result = spawnSync(
      requirePinnedBun(),
      ["--no-install", "-e", "const {syncfs}=await import(process.argv[1]);syncfs(-1);", syncfs],
      { encoding: "utf8", timeout: 10000 },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/syncfs failed: EBADF \(errno 9\) bad file descriptor/i);
  });

  it("removes the source when interrupted during a paced write", async () => {
    const { root, bun, env, args } = fixture();
    const probe = spawn(bun, [...args, "--interval", "20", "--bytes-per-hour", "60"], {
      env,
      timeout: 10000,
    });
    let output = "";
    let stderr = "";
    probe.stderr.setEncoding("utf8").on("data", (data) => {
      stderr += data;
    });
    probe.stdout.setEncoding("utf8").on("data", (data) => {
      output += data;
      if (output.includes('"regime":"steady"')) {
        probe.kill("SIGINT");
      }
    });
    const [code] = await once(probe, "close");
    expect(code, stderr).toBe(130);
    expect(stderr).toContain("FAILED (exit 130)");
    expect(readdirSync(root).filter((file) => !file.endsWith(".strace"))).toEqual([]);
  });
  it.each(["snapshot", "rm"])(
    "interrupts a stalled feasibility %s before cleanup",
    async (stage) => {
      const { root, bun, env, args, tool } = fixture();
      mkdirSync(root);
      const started = join(env.HOME, "stalled");
      const stall = `/bin/sleep 4 </dev/null >/dev/null 2>&1 &
echo "$$ $!" > "$HOME/stalled"
wait`;
      if (stage === "rm") {
        tool("rm", stall);
      } else {
        tool(
          "btrfs",
          `case "$2" in
  create) /bin/mkdir "$3";;
  snapshot) /bin/cp -a "$3" "$4"; ${stall};;
  delete) /bin/rm -rf -- "$3";;
esac`,
        );
      }
      const probe = spawn(bun, [...args, "--feasibility"], {
        env,
        timeout: 9000,
        killSignal: "SIGKILL",
      });
      const done = once(probe, "close");
      let output = "";
      probe.stdout.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
      });
      try {
        await expect
          .poll(() => existsSync(started) && readFileSync(started, "utf8").trim(), {
            timeout: 3000,
          })
          .toMatch(/^\d+ \d+$/u);
      } finally {
        probe.kill("SIGTERM");
        await done;
      }
      expect(probe.exitCode).toBe(143);
      for (const pid of readFileSync(started, "utf8").trim().split(" ")) {
        expect(existsSync("/proc/" + pid)).toBe(false);
      }
      expect(output).not.toContain('"sample":' + (stage === "rm" ? 1 : 0));
      expect(readdirSync(root)).toEqual(["source"]);
    },
    12000,
  );
  it("drains a stalled tracer and removes its capture before exiting", async () => {
    const { root, bun, env, args, tool } = fixture();
    const started = join(env.HOME, "stalled");
    tool("strace", 'shift 7\n"$@"\nprintf ready > "$HOME/stalled"\nexec /bin/sleep 15');
    const probe = spawn(bun, args, { env, timeout: 10000 });
    const finished = once(probe, "close");
    let output = "";
    probe.stdout.setEncoding("utf8").on("data", (data) => {
      output += data;
    });
    try {
      await expect.poll(() => existsSync(started), { timeout: 5000 }).toBe(true);
      expect(existsSync(join(root, "capture-control-0"))).toBe(true);
    } finally {
      probe.kill("SIGTERM");
      await finished;
    }
    expect(probe.exitCode).toBe(143);
    expect(output).not.toContain('"isolation":"passed"');
    expect(readdirSync(root)).toEqual([]);
  });
  it("cleans the source and the new capture if the traced command fails", () => {
    const { run, tool, root } = fixture();
    tool("strace", 'shift 7\n"$@"\nexit 44');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("strace failed (44)");
    expect(readdirSync(root)).toEqual([]);
  });
  it("rejects a capture that shares changes with its source", () => {
    const { run, tool, root } = fixture();
    tool("strace", 'shift 7\n/bin/cp -al "$4" "$5"');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Snapshot did not isolate");
    expect(readdirSync(root)).toEqual([]);
  });
  it("leaves a feasibility source for the guest and refuses to reuse it", () => {
    const { root, run } = fixture();
    mkdirSync(root);
    const first = run("--feasibility");
    expect(first.status, first.stderr).toBe(0);
    const [header, ...records] = first.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(header).toMatchObject({ files: 4, bytes: 64 });
    expect(records).toHaveLength(12);
    for (const [i, row] of records.entries()) {
      expect(row).toMatchObject({
        control: i < 2,
        sample: i,
        remove: i % 2 ? "rm-rf" : "subvolume-delete",
      });
      expect(row.sourceIdentity).toHaveLength(3);
      expect(row.snapshotIdentity).toHaveLength(3);
      expect(row.childCpuMs).toBeGreaterThan(0);
    }
    expect(readdirSync(root)).toEqual(["source"]);
    expect(run("--feasibility").status).toBe(1);
    expect(readFileSync(join(root, "source", "d00", "f00000"), "utf8")).toBe("mutation 11xxxxx");
  });
  it("keeps one-byte feasibility mutations distinct in all captures and in the retained source", () => {
    const { root, run, env } = fixture(1, 1);
    mkdirSync(root);
    const result = run("--feasibility");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.split("\n")[0]!)).toMatchObject({ files: 1, bytes: 1 });
    const mutations = readFileSync(join(env.HOME, "mutations"));
    expect(mutations).toHaveLength(12);
    expect(new Set(mutations).size).toBe(12);
    expect(mutations.includes("x")).toBe(false);
    expect(readFileSync(join(root, "source", "d00", "f00000"))).toEqual(mutations.subarray(-1));
  });
  it("rejects oversized steady writes before creating a fixture", () => {
    const { root, run } = fixture();
    const result = run("--bytes-per-hour", "900000000");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Steady writes exceed the fixture size");
    expect(existsSync(root)).toBe(false);
  });
  it("calls syncfs on an inherited mount descriptor", () => {
    const root = dirs.make("checkpoint-sync-");
    const fd = openSync(root, "r");
    try {
      const result = spawnSync(requirePinnedBun(), ["--no-env-file", "--no-install", syncfs], {
        stdio: ["ignore", "pipe", "pipe", fd],
        encoding: "utf8",
        timeout: 10000,
      });
      expect(result.status, result.stderr).toBe(0);
    } finally {
      closeSync(fd);
    }
  });
  it.runIf(process.getuid?.() !== 0)("keeps the settlement observer privileged", () => {
    const dir = dirs.make("checkpoint-socket-");
    const socket = join(dir, "observer.sock");
    const result = spawnSync("node", [observer, "--root", dir, "--socket", socket], {
      encoding: "utf8",
      timeout: 10000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("as root");
    expect(existsSync(socket)).toBe(false);
  });
  it.each(["SIGTERM", "SIGINT"] as const)("forwards %s after the leader exits", async (signal) => {
    const helper = [
      "const parent=Number(process.argv[1]);",
      "process.on(process.argv[2], () => { console.log('forwarded'); process.exit(0) });",
      "const timer=setInterval(() => { if(process.ppid===parent) { clearInterval(timer); console.log('adopted') } }, 10);",
      "setTimeout(() => process.exit(1), 3000);",
    ].join("\n");
    const leader = [
      "const {spawn}=require('node:child_process');",
      "const child=spawn(process.execPath, ['-e',process.argv[1],String(process.ppid),process.argv[2]], {stdio:'inherit'});",
      "child.unref();process.exitCode=27;",
    ].join("\n");
    const wrapper = spawn("node", [reaper, "node", "-e", leader, helper, signal], {
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 10000,
    });
    let output = "";
    wrapper.stdout.setEncoding("utf8").on("data", (data) => {
      output += data;
      if (output === "adopted\n") {
        wrapper.kill(signal);
      }
    });
    const [status] = await once(wrapper, "close");
    expect(status).toBe(27);
    expect(output).toBe("adopted\nforwarded\n");
  });
  it("returns the command exit status after waiting for an adopted child", () => {
    const dir = dirs.make("checkpoint-reaper-");
    const file = join(dir, "finished");
    const command = '(sleep 0.2; printf done > "$1") & exit 27';
    const result = spawnSync("node", [reaper, "/bin/sh", "-c", command, "probe", file], {
      encoding: "utf8",
      timeout: 10000,
    });
    expect(result.status, result.stderr).toBe(27);
    expect(readFileSync(file, "utf8")).toBe("done");
  });
});
