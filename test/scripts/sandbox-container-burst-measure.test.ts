import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { requirePinnedBun } from "../../scripts/lib/pinned-bun.mts";
import { hasErrnoCode } from "../../src/infra/errno.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const script = path.resolve("scripts/perf/sandbox-container-burst-measure.mjs");
const linuxUser = process.platform === "linux" && process.getuid?.() !== 0;
const bun = linuxUser
  ? execFileSync(
      requirePinnedBun(),
      ["--no-install", "-e", "process.stdout.write(process.execPath)"],
      {
        encoding: "utf8",
      },
    )
  : undefined;

function commandExited(pid: string) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.charAt(stat.lastIndexOf(")") + 2) === "Z";
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ESRCH")) {
      return true;
    }
    throw error;
  }
}

const podman = `#!/bin/sh
set -eu
[ "$1 $2 $3 $4 $5" = "--remote=false --root $ROOT/storage --runroot $ROOT/runroot" ]
shift 5
[ "$1 $2 $3 $4" = "--storage-driver=vfs --events-backend=file --hooks-dir $ROOT/hooks" ]
shift 4
if [ "$1" = --cgroup-manager ]; then [ "$2" = cgroupfs ]; shift 2; fi
verb=$1
shift
printf '%s %s\\n' "$verb" "$*" >> "$ROOT/log"
case "$verb" in
  create)
    case "$*" in
      *session-0:/workspace*) id=1 ;;
      *session-1:/workspace*) id=2 ;;
      *) exit 10 ;;
    esac
    if [ "$FAIL" = interrupt ] && [ "$id" = 2 ]; then
      trap 'exit 130' INT
      : > "$ROOT/waiting"
      n=0
      while [ ! -f "$ROOT/return-id" ]; do
        n=$((n+1))
        [ "$n" -lt 500 ] || exit 33
        /bin/sleep 0.01
      done
    fi
    if [ "$id" = 2 ] && [ "$FAIL" = printed ]; then
      trap ': > "$ROOT/terminated"; exit 143' TERM
      printf '%064d\\n' "$id"
      echo $$ > "$ROOT/waiting"
      while [ ! -f "$ROOT/release" ]; do /bin/sleep 0.02; done
      exit 1
    fi
    if [ "$id" = 1 ] && [ "$FAIL" = shutdown ]; then
      printf '%064d\\n' "$id"
      exit 5
    fi
    if [ "$FAIL" = create ]; then
      if [ "$id" = 1 ]; then exit 5; fi
      /bin/sleep 0.04
    fi
    if [ "$FAIL" = id ] && [ "$id" = 1 ]; then echo "invalid"; else printf '%064d\\n' "$id"; fi ;;
  inspect)
    if [ "$1" = -f ]; then printf '%s false true\\n' "$3"; exit; fi
    if [ "$FAIL" = inspect ]; then echo '[]'; exit; fi
    if [ "$FAIL" = orphan ]; then
      (
        trap ': > "$ROOT/terminated"' TERM
        n=0
        while [ ! -f "$ROOT/release" ]; do
          n=$((n+1))
          [ "$n" -lt 500 ] || exit 35
          if [ -f "$ROOT/removing" ]; then : > "$ROOT/late"; fi
          /bin/sleep 0.02
        done
      ) &
      echo "$!" > "$ROOT/waiting"
      exit 0
    fi
    if [ "$FAIL" = stall ] || [ "$FAIL" = hangup ]; then
      trap ': > "$ROOT/terminated"' TERM
      echo $$ > "$ROOT/waiting"
      n=0
      while [ ! -f "$ROOT/release" ]; do
        n=$((n+1))
        [ "$n" -lt 500 ] || exit 34
        /bin/sleep 0.02
      done
      exit 41
    fi
    sep=
    printf '['
    for id in "$@"; do
      printf '%s{"Id":"%s","State":{"Running":true},"HostConfig":{"ReadonlyRootfs":true}}' "$sep" "$id"
      sep=,
    done
    printf ']\\n' ;;
  exec)
    if [ "$2" = cat ]; then printf 'skill'; else printf 'readonly'; fi ;;
  rm)
    if [ "$FAIL" = orphan ]; then
      : > "$ROOT/removing"
      read -r descendant < "$ROOT/waiting"
      if [ -r "/proc/$descendant/stat" ]; then
        read -r pid command state rest < "/proc/$descendant/stat" || :
        if [ "$state" != Z ]; then : > "$ROOT/late"; fi
      fi
    fi ;;
  start|kill|wait) ;;
  *) exit 20 ;;
esac
`;

const metric = z.number().nonnegative();
const sampleSchema = z.object({
  label: z.string(),
  rows: z.array(z.object({ index: z.int(), readyMs: metric })),
  p50ReadyMs: metric,
  p90ReadyMs: metric,
  p95ReadyMs: metric,
  maxReadyMs: metric,
  wallMs: metric,
  maxNativeConcurrency: z.int(),
  limit: z.int(),
  nativeCpuMs: metric,
  nativeUserCpuMs: metric,
  nativeSystemCpuMs: metric,
  driverCpuMs: metric,
  nativeCumulativeMaxRssKiB: metric,
  nativeCommandCount: z.int(),
  commandTimings: z.array(z.object({ command: z.string(), nativeMs: metric })),
  readOnlySkillsVerified: z.boolean(),
});

function fixture(args: string[], fail = "") {
  const root = realpathSync(dirs.make("sandbox-burst-"));
  for (const name of [
    "storage",
    "runroot",
    "hooks",
    "workspace/session-0",
    "workspace/session-1",
  ]) {
    mkdirSync(path.join(root, name), { recursive: true });
  }
  writeFileSync(path.join(root, "podman"), podman, { mode: 0o700 });
  writeFileSync(
    path.join(root, "systemd-run"),
    `#!/bin/sh
set -eu
[ "$1 $2 $3 $4 $5 $6 $7 $8" = "--user --scope --quiet --collect --expand-environment=no --description=OpenClaw-sandbox-runtime -- podman" ]
shift 7
exec "$@"
`,
    { mode: 0o700 },
  );
  writeFileSync(path.join(root, "SKILL.md"), "skill\n");
  const workspace = path.join(root, "workspace");
  symlinkSync(workspace, path.join(workspace, "current"));
  const input = path.join(workspace, "current") + "/..";
  if (!bun) {
    throw new Error("Bun unavailable");
  }
  return {
    root,
    bun,
    args: [
      "--no-install",
      script,
      input,
      "--sessions",
      "2",
      "--samples",
      "2",
      "--limits",
      "2",
      "1",
      ...args.map((value) => (value === "@root" ? input : value)),
    ],
    env: { PATH: root, HOME: root, ROOT: root, FAIL: fail },
  };
}

function expectPairRemoved(root: string) {
  const lines = readFileSync(path.join(root, "log"), "utf8").trim().split("\n");
  expect(lines.filter((row) => row.startsWith("create "))).toHaveLength(2);
  expect(lines.filter((row) => row.startsWith("rm ")).toSorted()).toEqual(
    [1, 2].map((n) => "rm -f --time 0 " + String(n).padStart(64, "0")),
  );
}

function run(args: string[], fail = "", output?: number) {
  const f = fixture(args, fail);
  const { root } = f;
  const result = spawnSync(f.bun, f.args, {
    env: f.env,
    encoding: "utf8",
    timeout: 15000,
    stdio: ["ignore", output ?? "pipe", "pipe"],
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(fail ? 1 : 0);
  const commands = readFileSync(path.join(root, "log"), "utf8").trim().split("\n");
  return {
    ...result,
    commands,
    removed: commands.filter((line) => line.startsWith("rm ")).toSorted(),
  };
}

describe.runIf(Boolean(bun))("rootless Podman burst", () => {
  it.each(["provision", "start", "inspect-start"])(
    "preserves counterbalanced %s samples and command accounting",
    (mode) => {
      const { stdout, commands, removed } = run([
        "--mode",
        mode,
        ...(mode === "provision"
          ? ["--scope", "--skills-source", "@root"]
          : ["--cgroup-manager", "cgroupfs"]),
      ]);
      const samples = stdout
        .trim()
        .split("\n")
        .map((line) => sampleSchema.parse(JSON.parse(line)));
      expect(samples.map((sample) => sample.label)).toEqual([
        "AA-1",
        "AA-2",
        "pair-1-2",
        "pair-1-1",
        "pair-2-1",
        "pair-2-2",
      ]);
      for (const sample of samples) {
        const ready = sample.rows.map((row) => row.readyMs);
        expect(sample.rows.map((row) => row.index)).toEqual([0, 1]);
        expect(sample.p50ReadyMs).toBe((ready[0]! + ready[1]!) / 2);
        expect(sample.p95ReadyMs).toBe(Math.max(...ready));
        expect(sample.p90ReadyMs).toBe(sample.maxReadyMs);
        expect(sample.wallMs).toBeGreaterThanOrEqual(sample.maxReadyMs);
        expect(sample.maxNativeConcurrency).toBe(sample.limit);
        expect(sample.nativeCpuMs).toBeCloseTo(sample.nativeUserCpuMs + sample.nativeSystemCpuMs);
        expect(sample.nativeCommandCount).toBe(mode === "start" ? 2 : 4);
        expect(sample.commandTimings).toHaveLength(sample.nativeCommandCount);
        expect(sample.readOnlySkillsVerified).toBe(mode === "provision");
      }
      expect(removed).toHaveLength(mode === "provision" ? 12 : 2);
      expect(commands.filter((line) => line.startsWith("wait "))).toHaveLength(
        mode === "provision" ? 0 : 6,
      );
      expect(commands.filter((line) => line.startsWith("exec "))).toHaveLength(
        mode === "provision" ? 24 : 0,
      );
    },
  );

  it.each([
    [
      ["--limits", "1"],
      ["pair-1-1", "pair-2-1"],
    ],
    [["--limits=2"], ["pair-1-2", "pair-2-2"]],
    [
      ["--limits", "1", "2"],
      ["pair-1-1", "pair-1-2", "pair-2-2", "pair-2-1"],
    ],
  ])("uses the last complete limits list %j", (args, expected) => {
    const { stdout } = run(args);
    const labels = stdout
      .trim()
      .split("\n")
      .map((line) => sampleSchema.parse(JSON.parse(line)).label);
    expect(labels).toEqual(["AA-1", "AA-2", ...expected]);
  });

  it.each([
    [["--limits", "--limits", "2"], "Supply at least one --limits value"],
    [["--skills-source", ""], "Invalid --skills-source"],
    [["--skills-source="], "Invalid --skills-source"],
  ] as const)("rejects empty input before calling Podman %j", (args, message) => {
    const f = fixture([...args]);
    const result = spawnSync(f.bun, f.args, { env: f.env, encoding: "utf8", timeout: 15000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(existsSync(path.join(f.root, "log"))).toBe(false);
  });

  it("fails and removes the sample when its output cannot be written", () => {
    const fd = openSync("/dev/full", "w");
    try {
      const { stderr, removed, commands } = run([], "full", fd);
      expect(stderr).toContain("ENOSPC");
      expect(stderr).toContain("FAILED (exit 1)");
      expect(commands.filter((row) => row.startsWith("create "))).toHaveLength(2);
      expect(removed).toHaveLength(2);
    } finally {
      closeSync(fd);
    }
  });

  it.each(["interrupt", "disconnect"])("cleans up a full pipe on %s", async (reason) => {
    const f = fixture(["--samples", "1", "--limits", "2"]);
    const pipe = path.join(f.root, "output");
    expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
    let reader = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
    try {
      const block = Buffer.alloc(4096);
      expect(() => {
        for (let i = 0; i < 1024; i++) {
          writeSync(reader, block);
        }
      }).toThrow(expect.objectContaining({ code: "EAGAIN" }));
      const writer = openSync(pipe, constants.O_WRONLY);
      const child = spawn(f.bun, f.args, {
        env: f.env,
        stdio: ["ignore", writer, "pipe"],
        timeout: 8000,
        killSignal: "SIGKILL",
      });
      closeSync(writer);
      const closed = once(child, "close");
      let stderr = "";
      child.stderr!.on("data", (chunk) => {
        stderr += chunk;
      });
      const log = path.join(f.root, "log");
      try {
        await expect
          .poll(() => existsSync(log) && readFileSync(log, "utf8").includes("inspect "), {
            timeout: 4000,
          })
          .toBe(true);
        expect(child.exitCode).toBeNull();
        if (reason === "interrupt") {
          child.kill("SIGINT");
        } else {
          closeSync(reader);
          reader = -1;
        }
      } finally {
        await closed;
      }
      expect(child.exitCode, stderr).toBe(1);
      expect(stderr).toContain(reason === "interrupt" ? "Received SIGINT" : "EPIPE");
      expect(stderr).toContain("FAILED (exit 1)");
      expectPairRemoved(f.root);
    } finally {
      if (reader >= 0) {
        closeSync(reader);
      }
    }
  });

  it.each(["readable", "blocked-stderr", "hangup"])(
    "exits before a paused terminal resumes with %s diagnostics",
    (diagnostics) => {
      const f = fixture(["--samples", "1", "--limits", "2"], diagnostics);
      const terminal = spawnSync(
        resolveTestNodeExecPath(),
        ["test/scripts/sandbox-container-burst-pty.mjs", f.bun, ...f.args],
        {
          env: f.env,
          encoding: "utf8",
          timeout: 12_000,
        },
      );
      expect(terminal.error).toBeUndefined();
      expect(terminal.status, terminal.stderr).toBe(0);
      expect(JSON.parse(terminal.stdout)).toMatchObject({
        output: "ready",
        exitCode: 1,
        signal: 0,
      });
      if (diagnostics !== "blocked-stderr") {
        expect(readFileSync(path.join(f.root, "err"), "utf8")).toContain(
          diagnostics === "hangup" ? "Received SIGHUP" : "Received SIGINT",
        );
      }
      expectPairRemoved(f.root);
    },
  );

  it.each(["interrupt", "stall", "orphan", "printed"])(
    "drains active commands after a terminal %s",
    async (failure) => {
      const f = fixture(["--mode", "start", "--scope"], failure);
      const child = spawn(f.bun, f.args, {
        env: f.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 8000,
        killSignal: "SIGKILL",
      });
      const closed = once(child, "close");
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      try {
        await expect
          .poll(() => existsSync(path.join(f.root, "waiting")), { timeout: 4000 })
          .toBe(true);
        const pid = child.pid;
        if (!pid || pid < 2 || child.exitCode !== null) {
          throw new Error("Expected a running benchmark");
        }
        const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
        expect(Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2])).toBe(pid);
        process.kill(-pid, "SIGINT");
        if (failure === "interrupt") {
          writeFileSync(path.join(f.root, "return-id"), "");
        } else {
          const command = readFileSync(path.join(f.root, "waiting"), "utf8").trim();
          expect(command).toMatch(/^[1-9][0-9]*$/);
          await expect.poll(() => child.exitCode, { timeout: 5500 }).toBe(1);
          expect(existsSync(path.join(f.root, "terminated"))).toBe(true);
          await expect.poll(() => commandExited(command)).toBe(true);
          expect(existsSync(path.join(f.root, "late"))).toBe(false);
        }
      } finally {
        writeFileSync(path.join(f.root, failure === "interrupt" ? "return-id" : "release"), "");
        await closed;
      }
      expect(child.exitCode, stderr).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain("Received SIGINT");
      expect(stderr).toContain("FAILED (exit 1)");
      expectPairRemoved(f.root);
    },
  );

  it.each(["create", "inspect", "id", "shutdown"])(
    "drains callers and removes only captured IDs after a failed %s",
    (failure) => {
      const { stdout, stderr, removed } = run([], failure);
      expect(stdout).toBe("");
      expect(stderr).toContain("FAILED (exit 1)");
      expect(removed).toEqual(
        (failure === "inspect" || failure === "shutdown" ? [1, 2] : [2]).map(
          (n) => "rm -f --time 0 " + String(n).padStart(64, "0"),
        ),
      );
    },
  );
});
